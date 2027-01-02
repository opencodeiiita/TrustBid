// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title DisputeDAO
 * @notice 3-5 Juror DAO Dispute Resolution Module for TrustBid.
 *         Operates with independent dispute escrow and pull-payment payouts.
 */
contract DisputeDAO is ReentrancyGuard {
    enum VoteChoice {
        NONE,
        REFUND_BUYER,
        RELEASE_SELLER,
        SPLIT_FIFTY_FIFTY
    }

    struct Dispute {
        uint256 auctionId;
        address buyer;
        address seller;
        uint256 escrowedAmount;
        string evidenceCID;
        uint256 votesForBuyer;
        uint256 votesForSeller;
        uint256 votesForSplit;
        uint256 deadline;
        bool resolved;
    }

    uint256 public constant VOTING_DURATION = 24 hours;
    uint256 public immutable jurorCount;
    uint256 public immutable majorityThreshold;

    uint256 public nextDisputeId;
    mapping(address => bool) public isJuror;
    mapping(uint256 => Dispute) public disputes;
    mapping(uint256 => mapping(address => VoteChoice)) public jurorVotes;
    mapping(uint256 => mapping(address => uint256)) public pendingDisputePayouts;

    event DisputeOpened(uint256 indexed disputeId, uint256 indexed auctionId, address indexed buyer, string evidenceCID);
    event VoteCast(uint256 indexed disputeId, address indexed juror, VoteChoice choice);
    event DisputeResolved(uint256 indexed disputeId, VoteChoice outcome);
    event DisputePayoutWithdrawn(uint256 indexed disputeId, address indexed beneficiary, uint256 amount);

    error InvalidJurorCount();
    error ZeroAddress();
    error DuplicateJuror();
    error SameBuyerAndSeller();
    error ZeroEscrowAmount();
    error EmptyEvidenceCID();
    error DisputeDoesNotExist();
    error DisputeAlreadyResolved();
    error NotRegisteredJuror();
    error InvalidVoteChoice();
    error AlreadyVoted();
    error VotingClosed();
    error ResolutionNotReady();
    error NoPendingPayout();
    error PayoutTransferFailed();

    constructor(address[] memory initialJurors) {
        uint256 count = initialJurors.length;
        if (count < 3 || count > 5) revert InvalidJurorCount();

        for (uint256 i = 0; i < count; ) {
            address juror = initialJurors[i];
            if (juror == address(0)) revert ZeroAddress();
            if (isJuror[juror]) revert DuplicateJuror();
            isJuror[juror] = true;
            unchecked { ++i; }
        }

        jurorCount = count;
        majorityThreshold = (count / 2) + 1;
    }

    function openDispute(
        uint256 auctionId,
        address seller,
        string calldata evidenceCID
    ) external payable returns (uint256 disputeId) {
        if (seller == address(0)) revert ZeroAddress();
        if (seller == msg.sender) revert SameBuyerAndSeller();
        if (msg.value == 0) revert ZeroEscrowAmount();
        if (!_hasNonWhitespace(bytes(evidenceCID))) revert EmptyEvidenceCID();

        disputeId = nextDisputeId++;
        uint256 deadline = block.timestamp + VOTING_DURATION;

        Dispute storage d = disputes[disputeId];
        d.auctionId = auctionId;
        d.buyer = msg.sender;
        d.seller = seller;
        d.escrowedAmount = msg.value;
        d.evidenceCID = evidenceCID;
        d.deadline = deadline;

        emit DisputeOpened(disputeId, auctionId, msg.sender, evidenceCID);
    }

    function castVote(uint256 disputeId, VoteChoice choice) external {
        Dispute storage d = disputes[disputeId];
        if (d.buyer == address(0)) revert DisputeDoesNotExist();
        if (d.resolved) revert DisputeAlreadyResolved();
        if (!isJuror[msg.sender]) revert NotRegisteredJuror();
        if (choice == VoteChoice.NONE) revert InvalidVoteChoice();
        if (jurorVotes[disputeId][msg.sender] != VoteChoice.NONE) revert AlreadyVoted();
        if (block.timestamp >= d.deadline) revert VotingClosed();

        jurorVotes[disputeId][msg.sender] = choice;

        if (choice == VoteChoice.REFUND_BUYER) {
            unchecked { ++d.votesForBuyer; }
        } else if (choice == VoteChoice.RELEASE_SELLER) {
            unchecked { ++d.votesForSeller; }
        } else {
            unchecked { ++d.votesForSplit; }
        }

        emit VoteCast(disputeId, msg.sender, choice);
    }

    function resolveDispute(uint256 disputeId) external nonReentrant {
        Dispute storage d = disputes[disputeId];
        if (d.buyer == address(0)) revert DisputeDoesNotExist();
        if (d.resolved) revert DisputeAlreadyResolved();

        VoteChoice outcome = VoteChoice.NONE;
        if (d.votesForBuyer >= majorityThreshold) {
            outcome = VoteChoice.REFUND_BUYER;
        } else if (d.votesForSeller >= majorityThreshold) {
            outcome = VoteChoice.RELEASE_SELLER;
        } else if (d.votesForSplit >= majorityThreshold) {
            outcome = VoteChoice.SPLIT_FIFTY_FIFTY;
        } else if (block.timestamp < d.deadline) {
            revert ResolutionNotReady();
        }

        // Mark resolved before allocating pull-payment balances.
        d.resolved = true;

        uint256 amount = d.escrowedAmount;
        if (outcome == VoteChoice.REFUND_BUYER || outcome == VoteChoice.NONE) {
            pendingDisputePayouts[disputeId][d.buyer] += amount;
        } else if (outcome == VoteChoice.RELEASE_SELLER) {
            pendingDisputePayouts[disputeId][d.seller] += amount;
        } else {
            // Allocate odd 1 Wei remainder to the buyer deterministically.
            uint256 sellerShare = amount / 2;
            uint256 buyerShare = amount - sellerShare;
            pendingDisputePayouts[disputeId][d.buyer] += buyerShare;
            pendingDisputePayouts[disputeId][d.seller] += sellerShare;
        }

        emit DisputeResolved(disputeId, outcome);
    }

    function withdrawDisputePayout(uint256 disputeId) external nonReentrant {
        uint256 amount = pendingDisputePayouts[disputeId][msg.sender];
        if (amount == 0) revert NoPendingPayout();

        // Checks-Effects-Interactions: clear balance before external ETH transfer.
        pendingDisputePayouts[disputeId][msg.sender] = 0;

        (bool success, ) = payable(msg.sender).call{value: amount}("");
        if (!success) revert PayoutTransferFailed();

        emit DisputePayoutWithdrawn(disputeId, msg.sender, amount);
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
}
