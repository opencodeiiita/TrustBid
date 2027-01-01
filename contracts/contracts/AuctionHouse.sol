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
    ) external nonReentrant returns (uint256) {
        require(nftAddress != address(0), "Invalid NFT address");
        require(nftAddress.code.length > 0, "NFT address has no code");
        require(startingPrice > 0, "Starting price must be greater than zero");
        require(minDeposit > 0, "Minimum deposit must be greater than zero");
        require(commitDuration > 0, "Commit duration must be greater than zero");
        require(revealDuration > 0, "Reveal duration must be greater than zero");
        require(_hasNonWhitespace(bytes(metadataCID)), "Metadata CID is required");

        IERC721 nft = IERC721(nftAddress);

        // The seller must own the token. Once listed, the token is held by this contract,
        // so a token that is already in escrow can never be listed a second time.
        require(nft.ownerOf(tokenId) == msg.sender, "Caller is not the token owner");
        require(
            nft.getApproved(tokenId) == address(this) || nft.isApprovedForAll(msg.sender, address(this)),
            "AuctionHouse is not approved to transfer the token"
        );

        uint256 auctionId = nextAuctionId;
        nextAuctionId = auctionId + 1;

        uint256 commitDeadline = block.timestamp + commitDuration;
        uint256 revealDeadline = commitDeadline + revealDuration;

        auctions[auctionId] = Auction({
            auctionId: auctionId,
            seller: msg.sender,
            nftAddress: nftAddress,
            tokenId: tokenId,
            metadataCID: metadataCID,
            startingPrice: startingPrice,
            minDeposit: minDeposit,
            commitDeadline: commitDeadline,
            revealDeadline: revealDeadline,
            highestBidder: address(0),
            highestBid: 0,
            status: AuctionStatus.ACTIVE
        });

        nft.transferFrom(msg.sender, address(this), tokenId);
        // A token contract that silently ignores transferFrom must not leave a listed auction.
        require(nft.ownerOf(tokenId) == address(this), "NFT escrow transfer failed");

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

        return auctionId;
    }

    /**
     * @dev True when the string holds at least one non-whitespace byte.
     */
    function _hasNonWhitespace(bytes memory data) private pure returns (bool) {
        for (uint256 i = 0; i < data.length; i++) {
            bytes1 char = data[i];
            if (char != 0x20 && char != 0x09 && char != 0x0a && char != 0x0d) {
                return true;
            }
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
