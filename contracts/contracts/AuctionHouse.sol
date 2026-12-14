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
        SETTLED,
        CANCELLED,
        DISPUTED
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
        require(startingPrice > 0, "Starting price must be > 0");
        require(minDeposit > 0, "Min deposit must be > 0");
        require(commitDuration > 0 && revealDuration > 0, "Durations must be > 0");
        require(bytes(metadataCID).length > 0, "Empty metadataCID");

        uint256 auctionId = ++nextAuctionId;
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

        IERC721(nftAddress).transferFrom(msg.sender, address(this), tokenId);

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
     * @notice Return current auction phase (COMMIT, REVEAL, ENDED, SETTLED, CANCELLED, DISPUTED).
     */
    function getPhase(uint256 auctionId) public view returns (Phase) {
        Auction storage a = auctions[auctionId];
        require(a.seller != address(0), "Auction does not exist");
        if (a.status == AuctionStatus.SETTLED) return Phase.SETTLED;
        if (a.status == AuctionStatus.CANCELLED) return Phase.CANCELLED;
        if (a.status == AuctionStatus.DISPUTED) return Phase.DISPUTED;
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
        Auction storage a = auctions[auctionId];
        require(a.seller != address(0), "Auction does not exist");
        require(getPhase(auctionId) == Phase.COMMIT, "Not in commit phase");
        require(msg.sender != a.seller, "Seller cannot bid");
        require(commitment != bytes32(0), "Invalid commitment");
        require(msg.value >= a.minDeposit, "Deposit below minimum");

        BidCommitment storage c = commitments[auctionId][msg.sender];
        require(c.commitment == bytes32(0), "Already committed");

        c.commitment = commitment;
        c.deposit = msg.value;

        emit BidCommitted(auctionId, msg.sender, commitment, msg.value);
    }

    /**
     * @notice Reveal bidAmount & secret; verify hash and escrowed ETH.
     */
    function revealBid(uint256 auctionId, uint256 bidAmount, string calldata secret) external payable {
        Auction storage a = auctions[auctionId];
        require(a.seller != address(0), "Auction does not exist");
        require(getPhase(auctionId) == Phase.REVEAL, "Not in reveal phase");

        BidCommitment storage c = commitments[auctionId][msg.sender];
        require(c.commitment != bytes32(0), "No commitment found");
        require(!c.revealed, "Already revealed");

        bytes32 expected = keccak256(abi.encodePacked(bidAmount, secret, msg.sender));
        require(expected == c.commitment, "Invalid reveal");
        require(bidAmount >= a.startingPrice, "Bid below starting price");

        uint256 totalFunds = c.deposit + msg.value;
        require(totalFunds >= bidAmount, "Insufficient funds for bid");

        c.revealed = true;
        c.revealedBid = bidAmount;
        c.deposit = totalFunds;

        if (bidAmount > a.highestBid) {
            if (a.highestBidder != address(0)) {
                pendingReturns[auctionId][a.highestBidder] += a.highestBid;
            }
            a.highestBidder = msg.sender;
            a.highestBid = bidAmount;

            uint256 excess = totalFunds - bidAmount;
            if (excess > 0) {
                pendingReturns[auctionId][msg.sender] += excess;
            }
        } else {
            pendingReturns[auctionId][msg.sender] += totalFunds;
        }

        emit BidRevealed(auctionId, msg.sender, bidAmount);
    }

    /**
     * @notice Slash deposit of an unrevealed bidder after Phase.ENDED.
     * @dev Assumption: No protocol treasury exists, so forfeited deposits are sent to the seller.
     */
    function slashUnrevealed(uint256 auctionId, address bidder) external nonReentrant {
        Auction storage a = auctions[auctionId];
        require(a.seller != address(0), "Auction does not exist");
        require(
            a.status != AuctionStatus.CANCELLED && a.status != AuctionStatus.DISPUTED,
            "Auction cancelled or disputed"
        );
        require(block.timestamp >= a.revealDeadline, "Reveal phase not ended");

        BidCommitment storage c = commitments[auctionId][bidder];
        require(c.commitment != bytes32(0), "No commitment found");
        require(!c.revealed, "Bid already revealed");
        require(c.deposit > 0, "Already slashed");

        uint256 forfeited = c.deposit;
        c.deposit = 0;

        // Pull pattern: credit seller's pendingReturns so a reverting seller cannot block slashing
        pendingReturns[auctionId][a.seller] += forfeited;

        emit DepositSlashed(auctionId, bidder, forfeited);
    }

    /**
     * @notice Settle winner payout + NFT transfer (or return NFT on zero valid bids).
     */
    function settleAuction(uint256 auctionId) external nonReentrant {
        Auction storage a = auctions[auctionId];
        require(a.seller != address(0), "Auction does not exist");
        require(a.status == AuctionStatus.ACTIVE, "Auction already settled or inactive");
        require(block.timestamp >= a.revealDeadline, "Reveal phase not ended");

        a.status = AuctionStatus.SETTLED;

        if (a.highestBidder != address(0)) {
            emit WinnerSelected(auctionId, a.highestBidder, a.highestBid);

            // Use transferFrom (not safeTransferFrom) so a malicious winner contract cannot DoS settlement
            IERC721(a.nftAddress).transferFrom(address(this), a.highestBidder, a.tokenId);
            emit AssetTransferred(auctionId, address(this), a.highestBidder, a.tokenId);

            // Pull pattern: credit seller's pendingReturns so a reverting seller cannot DoS settlement
            pendingReturns[auctionId][a.seller] += a.highestBid;
            emit PaymentReleased(auctionId, a.seller, a.highestBid);
        } else {
            IERC721(a.nftAddress).transferFrom(address(this), a.seller, a.tokenId);
            emit AssetTransferred(auctionId, address(this), a.seller, a.tokenId);
        }
    }

    /**
     * @notice Pull-payment refund withdrawal for non-winning bidders.
     */
    function withdrawRefund(uint256 auctionId) external nonReentrant {
        Auction storage a = auctions[auctionId];
        require(a.seller != address(0), "Auction does not exist");

        uint256 amount = pendingReturns[auctionId][msg.sender];
        require(amount > 0, "No refund available");

        pendingReturns[auctionId][msg.sender] = 0;

        (bool ok, ) = payable(msg.sender).call{value: amount}("");
        require(ok, "Refund transfer failed");

        emit DepositRefunded(auctionId, msg.sender, amount);
    }
}
