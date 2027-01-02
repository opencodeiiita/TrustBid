// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title DisputeDAO
 * @notice 3-5 Juror DAO Dispute Resolution Module for TrustBid.
 *
 * @dev Independent of AuctionHouse. Every dispute is funded by the ETH sent with
 *      `openDispute`, and that ETH is only ever allocated back out through the
 *      per-dispute pull-payment ledger `pendingDisputePayouts`. The contract never
 *      touches, redistributes or accounts for any other ETH held by other modules.
 *
 *      Resolution is permissionless and deterministic: a strict majority of the
 *      registered jurors decides the outcome, and a dispute that expires without a
 *      strict majority is refunded to the buyer and reported with `VoteChoice.NONE`.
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

    /// @notice Fixed voting window for every dispute, readable by clients.
    uint256 public constant VOTING_DURATION = 24 hours;

    uint256 public nextDisputeId;

    /// @notice Number of jurors registered at deployment. Fixed for the contract's lifetime.
    uint256 public jurorCount;

    mapping(address => bool) public isJuror;
    mapping(uint256 => Dispute) public disputes;
    mapping(uint256 => mapping(address => VoteChoice)) public jurorVotes;

    /// @notice Claimable payout per dispute and beneficiary, funded by `resolveDispute`.
    mapping(uint256 => mapping(address => uint256)) public pendingDisputePayouts;

    event DisputeOpened(uint256 indexed disputeId, uint256 indexed auctionId, address indexed buyer, string evidenceCID);
    event VoteCast(uint256 indexed disputeId, address indexed juror, VoteChoice choice);
    event DisputeResolved(uint256 indexed disputeId, VoteChoice outcome);
    event PayoutWithdrawn(uint256 indexed disputeId, address indexed beneficiary, uint256 amount);

    error InvalidJurorCount(uint256 provided);
    error ZeroAddressJuror();
    error DuplicateJuror(address juror);
    error ZeroAddressSeller();
    error BuyerIsSeller();
    error ZeroEscrowAmount();
    error EmptyEvidenceCID();
    error DisputeDoesNotExist(uint256 disputeId);
    error DisputeAlreadyResolved(uint256 disputeId);
    error NotJuror(address caller);
    error InvalidVoteChoice();
    error AlreadyVoted(uint256 disputeId, address juror);
    error VotingClosed(uint256 deadline);
    error NoStrictMajority(uint256 disputeId);
    error NoPayoutDue(uint256 disputeId, address beneficiary);
    error PayoutTransferFailed(uint256 disputeId, address beneficiary, uint256 amount);

    /**
     * @notice Registers the fixed juror panel.
     * @param initialJurors 3 to 5 unique, non-zero juror addresses.
     * @dev The panel cannot be changed afterwards: there is no setter, no removal and no
     *      way to add a juror, so a juror always holds exactly one vote per dispute.
     */
    constructor(address[] memory initialJurors) {
        uint256 count = initialJurors.length;
        if (count < 3 || count > 5) revert InvalidJurorCount(count);

        for (uint256 i = 0; i < count; ) {
            address juror = initialJurors[i];
            if (juror == address(0)) revert ZeroAddressJuror();
            if (isJuror[juror]) revert DuplicateJuror(juror);
            isJuror[juror] = true;

            unchecked {
                ++i;
            }
        }

        jurorCount = count;
    }

    /**
     * @notice Number of votes an outcome needs to win, derived from the registered panel.
     * @dev (jurorCount / 2) + 1, i.e. 2 of 3, 3 of 4 and 3 of 5. Computed from the juror
     *      count, never from the number of votes actually cast, so abstentions cannot lower
     *      the bar and a tie or a plurality is never enough.
     */
    function requiredMajority() public view returns (uint256) {
        return (jurorCount / 2) + 1;
    }

    /**
     * @notice Opens a dispute and escrows the attached ETH for it.
     * @param auctionId Reference supplied by the opener. Auction ID 0 is valid.
     * @param seller Address the opener names as the counterparty.
     * @param evidenceCID Non-empty IPFS reference for the evidence bundle.
     * @return disputeId Sequential dispute ID, starting at 0.
     * @dev The auction ID and seller are unverified references: this contract does not
     *      read AuctionHouse and makes no claim that either is real. Only the depositor
     *      (msg.sender) is recorded as the buyer, and only msg.value is recorded as escrow.
     */
    function openDispute(
        uint256 auctionId,
        address seller,
        string calldata evidenceCID
    ) external payable returns (uint256 disputeId) {
        if (seller == address(0)) revert ZeroAddressSeller();
        if (seller == msg.sender) revert BuyerIsSeller();
        if (msg.value == 0) revert ZeroEscrowAmount();
        if (!_hasNonWhitespace(bytes(evidenceCID))) revert EmptyEvidenceCID();

        disputeId = nextDisputeId++;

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
     * @notice Records a juror's single vote on a dispute.
     * @param disputeId Dispute being voted on.
     * @param choice REFUND_BUYER, RELEASE_SELLER or SPLIT_FIFTY_FIFTY.
     * @dev Votes are final: there is no update, withdrawal or re-vote path. The deadline is
     *      exclusive, so a vote at exactly `deadline` is rejected and a vote one second
     *      earlier is accepted.
     */
    function castVote(uint256 disputeId, VoteChoice choice) external {
        Dispute storage dispute = disputes[disputeId];

        if (dispute.buyer == address(0)) revert DisputeDoesNotExist(disputeId);
        if (dispute.resolved) revert DisputeAlreadyResolved(disputeId);
        if (!isJuror[msg.sender]) revert NotJuror(msg.sender);
        if (choice == VoteChoice.NONE) revert InvalidVoteChoice();
        if (jurorVotes[disputeId][msg.sender] != VoteChoice.NONE) revert AlreadyVoted(disputeId, msg.sender);
        if (block.timestamp >= dispute.deadline) revert VotingClosed(dispute.deadline);

        jurorVotes[disputeId][msg.sender] = choice;

        if (choice == VoteChoice.REFUND_BUYER) {
            unchecked {
                ++dispute.votesForBuyer;
            }
        } else if (choice == VoteChoice.RELEASE_SELLER) {
            unchecked {
                ++dispute.votesForSeller;
            }
        } else {
            unchecked {
                ++dispute.votesForSplit;
            }
        }

        emit VoteCast(disputeId, msg.sender, choice);
    }

    /**
     * @notice Finalizes a dispute and allocates its escrow to the beneficiaries' claims.
     * @param disputeId Dispute to resolve.
     * @dev Permissionless: any account may call it. The winning outcome is read from the vote
     *      counters (no loop over jurors or disputes). Before the deadline a strict majority is
     *      required; at or after the deadline the same strict majority still decides the outcome,
     *      and only if no outcome has one does the expiry fallback refund the buyer with
     *      `VoteChoice.NONE`. The dispute is marked resolved and the claims are written before
     *      the event is emitted, so no state can be allocated twice.
     */
    function resolveDispute(uint256 disputeId) external nonReentrant {
        Dispute storage dispute = disputes[disputeId];

        if (dispute.buyer == address(0)) revert DisputeDoesNotExist(disputeId);
        if (dispute.resolved) revert DisputeAlreadyResolved(disputeId);

        uint256 majority = requiredMajority();
        VoteChoice outcome = VoteChoice.NONE;

        if (dispute.votesForBuyer >= majority) {
            outcome = VoteChoice.REFUND_BUYER;
        } else if (dispute.votesForSeller >= majority) {
            outcome = VoteChoice.RELEASE_SELLER;
        } else if (dispute.votesForSplit >= majority) {
            outcome = VoteChoice.SPLIT_FIFTY_FIFTY;
        } else if (block.timestamp < dispute.deadline) {
            revert NoStrictMajority(disputeId);
        }

        dispute.resolved = true;

        uint256 escrowed = dispute.escrowedAmount;
        address buyer = dispute.buyer;
        address seller = dispute.seller;

        if (outcome == VoteChoice.REFUND_BUYER || outcome == VoteChoice.NONE) {
            // REFUND_BUYER, and the expiry fallback, return the whole escrow to the depositor.
            pendingDisputePayouts[disputeId][buyer] += escrowed;
        } else if (outcome == VoteChoice.RELEASE_SELLER) {
            pendingDisputePayouts[disputeId][seller] += escrowed;
        } else {
            // Odd amounts round in the buyer's favour so no wei is lost.
            uint256 sellerShare = escrowed / 2;
            uint256 buyerShare = escrowed - sellerShare;
            pendingDisputePayouts[disputeId][buyer] += buyerShare;
            pendingDisputePayouts[disputeId][seller] += sellerShare;
        }

        emit DisputeResolved(disputeId, outcome);
    }

    /**
     * @notice Withdraws the caller's allocated payout for one dispute.
     * @param disputeId Dispute the caller claims from.
     * @dev Pull payment: the balance is the only authorization, it is cleared before the ETH
     *      is sent, and a failed send reverts the whole call so the balance stays claimable.
     */
    function withdrawDisputePayout(uint256 disputeId) external nonReentrant {
        uint256 amount = pendingDisputePayouts[disputeId][msg.sender];
        if (amount == 0) revert NoPayoutDue(disputeId, msg.sender);

        pendingDisputePayouts[disputeId][msg.sender] = 0;

        (bool sent, ) = payable(msg.sender).call{value: amount}("");
        if (!sent) revert PayoutTransferFailed(disputeId, msg.sender, amount);

        emit PayoutWithdrawn(disputeId, msg.sender, amount);
    }

    /**
     * @dev True when the byte sequence contains at least one non-whitespace ASCII character.
     *      Matches the check used elsewhere in TrustBid (space, tab, LF, CR).
     */
    function _hasNonWhitespace(bytes memory data) private pure returns (bool) {
        uint256 length = data.length;
        for (uint256 i = 0; i < length; ) {
            bytes1 b = data[i];
            if (b != 0x20 && b != 0x09 && b != 0x0A && b != 0x0D) {
                return true;
            }
            unchecked {
                ++i;
            }
        }
        return false;
    }
}
