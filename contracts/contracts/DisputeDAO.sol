// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title DisputeDAO
 * @notice 3-5 Juror DAO Dispute Resolution Module for TrustBid.
 * @dev Holds its own escrow, deposited through openDispute(). The auction ID and seller are references
 * supplied by the opener and are not checked against AuctionHouse.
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
    uint256 private constant MIN_JURORS = 3;
    uint256 private constant MAX_JURORS = 5;

    uint256 public immutable jurorCount;

    uint256 public nextDisputeId;
    mapping(address => bool) public isJuror;
    mapping(uint256 => Dispute) public disputes;
    mapping(uint256 => mapping(address => VoteChoice)) public jurorVotes;
    mapping(uint256 => mapping(address => uint256)) public pendingDisputePayouts;

    event DisputeOpened(uint256 indexed disputeId, uint256 indexed auctionId, address indexed buyer, string evidenceCID);
    event VoteCast(uint256 indexed disputeId, address indexed juror, VoteChoice choice);
    /// @dev An outcome of NONE means voting expired without a majority and the buyer was refunded.
    event DisputeResolved(uint256 indexed disputeId, VoteChoice outcome);
    event DisputePayoutWithdrawn(uint256 indexed disputeId, address indexed beneficiary, uint256 amount);

    error InvalidJurorCount();
    error InvalidJuror();
    error DuplicateJuror();
    error InvalidSeller();
    error EmptyEscrow();
    error EmptyEvidence();
    error DisputeNotFound();
    error DisputeAlreadyResolved();
    error NotJuror();
    error InvalidVoteChoice();
    error VotingClosed();
    error AlreadyVoted();
    error NoMajorityYet();
    error NothingToWithdraw();
    error TransferFailed();

    constructor(address[] memory initialJurors) {
        uint256 count = initialJurors.length;
        if (count < MIN_JURORS || count > MAX_JURORS) revert InvalidJurorCount();

        for (uint256 i = 0; i < count; i++) {
            address juror = initialJurors[i];
            if (juror == address(0)) revert InvalidJuror();
            if (isJuror[juror]) revert DuplicateJuror();
            isJuror[juror] = true;
        }
        jurorCount = count;
    }

    /**
     * @notice Opens a dispute and escrows the ETH sent with the call. The caller is the buyer.
     * @param auctionId Reference to an auction. Any value, including 0, is accepted.
     * @param seller Counterparty that can receive the escrow. Must not be zero or the caller.
     * @param evidenceCID IPFS reference to the evidence. Must contain a non-whitespace character.
     * @return disputeId ID of the new dispute, starting from 0.
     */
    function openDispute(
        uint256 auctionId,
        address seller,
        string calldata evidenceCID
    ) external payable returns (uint256 disputeId) {
        if (seller == address(0) || seller == msg.sender) revert InvalidSeller();
        if (msg.value == 0) revert EmptyEscrow();
        if (_isBlank(evidenceCID)) revert EmptyEvidence();

        disputeId = nextDisputeId++;

        // Vote counters and `resolved` are already zero in a fresh slot.
        Dispute storage dispute = disputes[disputeId];
        dispute.auctionId = auctionId;
        dispute.buyer = msg.sender;
        dispute.seller = seller;
        dispute.escrowedAmount = msg.value;
        dispute.evidenceCID = evidenceCID;
        dispute.deadline = block.timestamp + VOTING_DURATION;

        emit DisputeOpened(disputeId, auctionId, msg.sender, evidenceCID);
    }

    /**
     * @notice Casts the caller's single, final vote on a dispute. Voting closes at the deadline.
     * @param disputeId Dispute to vote on.
     * @param choice REFUND_BUYER, RELEASE_SELLER or SPLIT_FIFTY_FIFTY.
     */
    function castVote(uint256 disputeId, VoteChoice choice) external {
        Dispute storage dispute = _unresolvedDispute(disputeId);
        if (!isJuror[msg.sender]) revert NotJuror();
        if (choice == VoteChoice.NONE) revert InvalidVoteChoice();
        if (block.timestamp >= dispute.deadline) revert VotingClosed();
        if (jurorVotes[disputeId][msg.sender] != VoteChoice.NONE) revert AlreadyVoted();

        jurorVotes[disputeId][msg.sender] = choice;
        if (choice == VoteChoice.REFUND_BUYER) {
            dispute.votesForBuyer++;
        } else if (choice == VoteChoice.RELEASE_SELLER) {
            dispute.votesForSeller++;
        } else {
            dispute.votesForSplit++;
        }

        emit VoteCast(disputeId, msg.sender, choice);
    }

    /**
     * @notice Finalises a dispute and allocates its escrow. Anyone can call it once one outcome has a
     * strict majority of all jurors, or once the deadline is reached without one (the buyer is refunded).
     * @dev Only records what each party is owed; ETH moves in withdrawDisputePayout().
     * @param disputeId Dispute to resolve.
     */
    function resolveDispute(uint256 disputeId) external nonReentrant {
        Dispute storage dispute = _unresolvedDispute(disputeId);

        VoteChoice outcome = _majorityOutcome(dispute);
        if (outcome == VoteChoice.NONE && block.timestamp < dispute.deadline) revert NoMajorityYet();

        dispute.resolved = true;

        uint256 amount = dispute.escrowedAmount;
        if (outcome == VoteChoice.RELEASE_SELLER) {
            pendingDisputePayouts[disputeId][dispute.seller] = amount;
        } else if (outcome == VoteChoice.SPLIT_FIFTY_FIFTY) {
            uint256 sellerShare = amount / 2;
            pendingDisputePayouts[disputeId][dispute.seller] = sellerShare;
            // The buyer takes the odd wei.
            pendingDisputePayouts[disputeId][dispute.buyer] = amount - sellerShare;
        } else {
            pendingDisputePayouts[disputeId][dispute.buyer] = amount;
        }

        emit DisputeResolved(disputeId, outcome);
    }

    /**
     * @notice Sends the caller the amount allocated to them for one dispute.
     * @param disputeId Dispute to withdraw from.
     */
    function withdrawDisputePayout(uint256 disputeId) external nonReentrant {
        uint256 amount = pendingDisputePayouts[disputeId][msg.sender];
        if (amount == 0) revert NothingToWithdraw();

        pendingDisputePayouts[disputeId][msg.sender] = 0;
        emit DisputePayoutWithdrawn(disputeId, msg.sender, amount);

        (bool sent, ) = msg.sender.call{value: amount}("");
        if (!sent) revert TransferFailed();
    }

    function _unresolvedDispute(uint256 disputeId) private view returns (Dispute storage dispute) {
        if (disputeId >= nextDisputeId) revert DisputeNotFound();
        dispute = disputes[disputeId];
        if (dispute.resolved) revert DisputeAlreadyResolved();
    }

    /// @dev A strict majority of all jurors, so at most one outcome can reach it.
    function _majorityOutcome(Dispute storage dispute) private view returns (VoteChoice) {
        uint256 majority = jurorCount / 2 + 1;
        if (dispute.votesForBuyer >= majority) return VoteChoice.REFUND_BUYER;
        if (dispute.votesForSeller >= majority) return VoteChoice.RELEASE_SELLER;
        if (dispute.votesForSplit >= majority) return VoteChoice.SPLIT_FIFTY_FIFTY;
        return VoteChoice.NONE;
    }

    /// @dev True if the text is empty or only ASCII whitespace (space, tab, LF, VT, FF, CR).
    function _isBlank(string calldata text) private pure returns (bool) {
        bytes calldata data = bytes(text);
        for (uint256 i = 0; i < data.length; i++) {
            bytes1 char = data[i];
            if (char != 0x20 && (char < 0x09 || char > 0x0d)) return false;
        }
        return true;
    }
}
