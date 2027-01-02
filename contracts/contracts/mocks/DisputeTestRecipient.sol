// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IDisputeDAOPayouts {
    function openDispute(uint256 auctionId, address seller, string calldata evidenceCID) external payable returns (uint256);
    function resolveDispute(uint256 disputeId) external;
    function withdrawDisputePayout(uint256 disputeId) external;
    function pendingDisputePayouts(uint256 disputeId, address beneficiary) external view returns (uint256);
}

/**
 * @dev Test-only counterparty with controllable ETH-receipt behaviour.
 *      Used to prove that reentrant withdrawals are blocked, that a reverting
 *      recipient keeps its claimable balance, and that one hostile recipient cannot
 *      stop a dispute from finalizing or another beneficiary from withdrawing.
 */
contract DisputeTestRecipient {
    enum Mode {
        NORMAL,
        REVERT,
        REENTER_WITHDRAW,
        REENTER_RESOLVE
    }

    IDisputeDAOPayouts public immutable dao;
    Mode public mode;
    uint256 public reentryDisputeId;
    uint256 public reentryAttempts;
    bool public reentrySucceeded;

    constructor(address dao_) {
        dao = IDisputeDAOPayouts(dao_);
    }

    function setMode(Mode newMode) external {
        mode = newMode;
    }

    function setReentryDisputeId(uint256 disputeId) external {
        reentryDisputeId = disputeId;
    }

    function openDispute(uint256 auctionId, address seller, string calldata evidenceCID) external payable returns (uint256) {
        return dao.openDispute{value: msg.value}(auctionId, seller, evidenceCID);
    }

    function resolve(uint256 disputeId) external {
        dao.resolveDispute(disputeId);
    }

    function withdraw(uint256 disputeId) external {
        dao.withdrawDisputePayout(disputeId);
    }

    function claimable(uint256 disputeId) external view returns (uint256) {
        return dao.pendingDisputePayouts(disputeId, address(this));
    }

    receive() external payable {
        if (mode == Mode.REVERT) revert("DisputeTestRecipient: rejects ETH");

        if (mode == Mode.REENTER_WITHDRAW) {
            reentryAttempts += 1;
            try dao.withdrawDisputePayout(reentryDisputeId) {
                reentrySucceeded = true;
            } catch {}
        } else if (mode == Mode.REENTER_RESOLVE) {
            reentryAttempts += 1;
            try dao.resolveDispute(reentryDisputeId) {
                reentrySucceeded = true;
            } catch {}
        }
    }
}
