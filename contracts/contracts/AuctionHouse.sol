// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title AuctionHouse
 * @notice TrustBid Decentralized Auction Protocol with Commit-Reveal Bidding,
 *         ETH Escrow & Staking, Automatic Settlement, and Pull-Payment Refunds.
 *  */
contract AuctionHouse is ReentrancyGuard {
    enum AuctionStatus {
        ACTIVE,
        SETTLED,
        CANCELLED,
        DISPUTED
    }

    enum Phase {
        COMMIT,
        REVEAL,
        ENDED,
        SETTLED
    }

    struct Auction {
        uint256 auctionId;
        address seller;
        address nftAddress;
        uint256 tokenId;
        string metadataCID;
        uint256 startingPrice;
        uint256 minDeposit;
        uint256 commitDeadline;
        uint256 revealDeadline;
        address highestBidder;
        uint256 highestBid;
        AuctionStatus status;
    }

    struct BidCommitment {
        bytes32 commitment;
        uint256 deposit;
        bool revealed;
        uint256 revealedBid;
    }

    uint256 public nextAuctionId;
    mapping(uint256 => Auction) public auctions;
    mapping(uint256 => mapping(address => BidCommitment)) public commitments;
    mapping(uint256 => mapping(address => uint256)) public pendingReturns;

    event AuctionCreated(
        uint256 indexed auctionId,
        address indexed seller,
        address indexed nftAddress,
        uint256 tokenId,
        uint256 startingPrice,
        uint256 commitDeadline,
        uint256 revealDeadline,
        string metadataCID
    );
    event BidCommitted(uint256 indexed auctionId, address indexed bidder, bytes32 commitment, uint256 deposit);
    event BidRevealed(uint256 indexed auctionId, address indexed bidder, uint256 bidAmount);
    event WinnerSelected(uint256 indexed auctionId, address indexed winner, uint256 winningBid);
    event PaymentReleased(uint256 indexed auctionId, address indexed seller, uint256 amount);
    event AssetTransferred(uint256 indexed auctionId, address indexed from, address indexed to, uint256 tokenId);
    event DepositRefunded(uint256 indexed auctionId, address indexed bidder, uint256 amount);
    event DepositSlashed(uint256 indexed auctionId, address indexed bidder, uint256 amount);

    error InvalidNFTContract();
    error InvalidStartingPrice();
    error InvalidMinDeposit();
    error InvalidCommitDuration();
    error InvalidRevealDuration();
    error EmptyMetadataCID();
    error NotNFTOwner();
    error NFTNotApproved();
    error NFTEscrowFailed();
    error CommitPhaseClosed();
    error AuctionNotActive();
    error EmptyCommitment();
    error DepositTooLow();
    error AlreadyCommitted();

    /**
     * @notice Create an auction and transfer AssetNFT into contract escrow.
     */
    function createAuction(
        address nftAddress,
        uint256 tokenId,
        uint256 startingPrice,
        uint256 minDeposit,
        uint256 commitDuration,
        uint256 revealDuration,
        string calldata metadataCID
    ) external nonReentrant returns (uint256 auctionId) {
        if (nftAddress == address(0) || nftAddress.code.length == 0) revert InvalidNFTContract();
        if (startingPrice == 0) revert InvalidStartingPrice();
        if (minDeposit == 0) revert InvalidMinDeposit();
        if (commitDuration == 0) revert InvalidCommitDuration();
        if (revealDuration == 0) revert InvalidRevealDuration();
        if (!_hasNonWhitespace(bytes(metadataCID))) revert EmptyMetadataCID();

        // Checked arithmetic rejects deadlines that cannot fit in uint256.
        uint256 commitDeadline = block.timestamp + commitDuration;
        uint256 revealDeadline = commitDeadline + revealDuration;

        IERC721 nft = IERC721(nftAddress);
        // An already escrowed NFT is owned by this contract, not the seller.
        if (nft.ownerOf(tokenId) != msg.sender) revert NotNFTOwner();
        if (
            nft.getApproved(tokenId) != address(this) &&
            !nft.isApprovedForAll(msg.sender, address(this))
        ) revert NFTNotApproved();

        // Only record the auction after custody has actually changed.
        nft.transferFrom(msg.sender, address(this), tokenId);
        if (nft.ownerOf(tokenId) != address(this)) revert NFTEscrowFailed();

        auctionId = nextAuctionId++;
        Auction storage a = auctions[auctionId];
        a.auctionId = auctionId;
        a.seller = msg.sender;
        a.nftAddress = nftAddress;
        a.tokenId = tokenId;
        a.metadataCID = metadataCID;
        a.startingPrice = startingPrice;
        a.minDeposit = minDeposit;
        a.commitDeadline = commitDeadline;
        a.revealDeadline = revealDeadline;
        // Fresh IDs have zero highestBidder/highestBid and ACTIVE (enum value 0).
        emit AuctionCreated(
            auctionId, msg.sender, nftAddress, tokenId,
            startingPrice, commitDeadline, revealDeadline, metadataCID
        );
    }

    /// @dev Reject empty strings and strings containing only ASCII whitespace.
    function _hasNonWhitespace(bytes calldata data) private pure returns (bool) {
        for (uint256 i = 0; i < data.length; ) {
            bytes1 b = data[i];
            if (b != 0x20 && (b < 0x09 || b > 0x0D)) return true;
            unchecked { ++i; }
        }
        return false;
    }

    /**
     * @notice Return current auction phase (COMMIT, REVEAL, ENDED, SETTLED).
     */
    function getPhase(uint256 auctionId) public view returns (Phase) {
        Auction storage a = auctions[auctionId];
        require(a.seller != address(0), "Auction does not exist");
        if (a.status == AuctionStatus.SETTLED) return Phase.SETTLED;
        if (block.timestamp < a.commitDeadline) return Phase.COMMIT;
        if (block.timestamp < a.revealDeadline) return Phase.REVEAL;
        return Phase.ENDED;
    }

    /**
     * @notice Return total auctions created.
     */
    function getAuctionCount() external view returns (uint256) {
        return nextAuctionId;
    }

    /**
     * @notice Submit hidden bid commitment keccak256(bidAmount, secret, msg.sender) with deposit.
     * @dev One commitment per bidder per auction, during the COMMIT phase of an ACTIVE auction.
     *      The hash is not checked here; that happens at reveal. The ETH stays in this contract.
     * @param auctionId Zero-based auction ID.
     * @param commitment Non-zero hash of the sealed bid.
     */
    function commitBid(uint256 auctionId, bytes32 commitment) external payable {
        // getPhase also rejects auctions that do not exist.
        if (getPhase(auctionId) != Phase.COMMIT) revert CommitPhaseClosed();
        Auction storage a = auctions[auctionId];
        if (a.status != AuctionStatus.ACTIVE) revert AuctionNotActive();
        if (commitment == bytes32(0)) revert EmptyCommitment();
        // minDeposit is never zero, so this also rejects a commitment without ETH.
        if (msg.value < a.minDeposit) revert DepositTooLow();

        BidCommitment storage bid = commitments[auctionId][msg.sender];
        if (bid.commitment != bytes32(0)) revert AlreadyCommitted();

        // revealed and revealedBid keep their zero defaults.
        bid.commitment = commitment;
        bid.deposit = msg.value;

        emit BidCommitted(auctionId, msg.sender, commitment, msg.value);
    }

    /**
     * @notice Reveal bidAmount & secret; verify hash and escrowed ETH.
     */
    function revealBid(uint256 auctionId, uint256 bidAmount, string calldata secret) external payable {
        // Pending: Enforce Phase.REVEAL, verify hash, update highestBidder & pendingReturns
        revert("Not implemented yet");
    }

    /**
     * @notice Slash deposit of an unrevealed bidder after Phase.ENDED.
     */
    function slashUnrevealed(uint256 auctionId, address bidder) external nonReentrant {
        // Pending: Require Phase.ENDED, !c.revealed, c.deposit > 0, forfeit deposit, emit DepositSlashed
        revert("Not implemented yet");
    }

    /**
     * @notice Settle winner payout + NFT transfer (or return NFT on zero valid bids).
     */
    function settleAuction(uint256 auctionId) external nonReentrant {
        // Pending: Enforce Phase.ENDED, CEI pattern, transfer NFT & ETH
        revert("Not implemented yet");
    }

    /**
     * @notice Pull-payment refund withdrawal for non-winning bidders.
     */
    function withdrawRefund(uint256 auctionId) external nonReentrant {
        // Pending: Zero pendingReturns[auctionId][msg.sender] before ETH transfer
        revert("Not implemented yet");
    }
}
