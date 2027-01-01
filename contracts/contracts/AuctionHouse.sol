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

    error InvalidNFTAddress();
    error InvalidAuctionPrice();
    error InvalidAuctionDuration();
    error EmptyMetadataCID();
    error NotTokenOwner();
    error NFTNotApproved();
    error NFTNotEscrowed();

    /**
     * @notice Create an auction and transfer AssetNFT into contract escrow.
     * @dev Only the current owner can list a token; escrow prevents a second listing.
     *      A failed transfer or failed custody check reverts the entire creation.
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
        if (nftAddress.code.length == 0) revert InvalidNFTAddress();
        if (startingPrice == 0 || minDeposit == 0) revert InvalidAuctionPrice();
        if (commitDuration == 0 || revealDuration == 0) revert InvalidAuctionDuration();
        if (!_hasNonWhitespace(bytes(metadataCID))) revert EmptyMetadataCID();

        IERC721 nft = IERC721(nftAddress);
        if (nft.ownerOf(tokenId) != msg.sender) revert NotTokenOwner();
        if (
            nft.getApproved(tokenId) != address(this) &&
            !nft.isApprovedForAll(msg.sender, address(this))
        ) revert NFTNotApproved();

        uint256 commitDeadline = block.timestamp + commitDuration;
        uint256 revealDeadline = commitDeadline + revealDuration;

        // transferFrom deliberately avoids a receiver callback on the escrow.
        // A standard ERC-721 cannot be re-listed by its former owner once held here.
        nft.transferFrom(msg.sender, address(this), tokenId);
        if (nft.ownerOf(tokenId) != address(this)) revert NFTNotEscrowed();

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
        // New records have a zero highest bid/bidder and ACTIVE (enum value zero).
        a.status = AuctionStatus.ACTIVE;

        emit AuctionCreated(
            auctionId,
            msg.sender,
            nftAddress,
            tokenId,
            startingPrice,
            commitDeadline,
            revealDeadline,
            metadataCID
        );
    }

    function _hasNonWhitespace(bytes calldata value) private pure returns (bool) {
        for (uint256 i; i < value.length; ++i) {
            bytes1 b = value[i];
            // ASCII space and horizontal/vertical tab, LF, FF, CR.
            if (b != 0x20 && (b < 0x09 || b > 0x0d)) return true;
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
     */
    function commitBid(uint256 auctionId, bytes32 commitment) external payable {
        // Pending: Enforce Phase.COMMIT, msg.value >= minDeposit, single commit per bidder
        revert("Not implemented yet");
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
