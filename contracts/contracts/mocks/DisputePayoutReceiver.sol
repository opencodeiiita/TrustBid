// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../DisputeDAO.sol";

/// @dev Test-only receiver contracts for adversarial payout withdrawal testing.
contract RevertingDisputeReceiver {
    function open(DisputeDAO dao, uint256 auctionId, address seller, string calldata cid)
        external
        payable
        returns (uint256)
    {
        return dao.openDispute{value: msg.value}(auctionId, seller, cid);
    }

    function attemptWithdraw(DisputeDAO dao, uint256 disputeId) external {
        dao.withdrawDisputePayout(disputeId);
    }

    receive() external payable {
        revert("Refused ETH");
    }
}

contract ReentrantDisputeReceiver {
    DisputeDAO public target;
    uint256 public targetDisputeId;
    bool public attemptedReentry;
    bool public reentrySucceeded;

    function open(DisputeDAO dao, uint256 auctionId, address seller, string calldata cid)
        external
        payable
        returns (uint256)
    {
        target = dao;
        uint256 id = dao.openDispute{value: msg.value}(auctionId, seller, cid);
        targetDisputeId = id;
        return id;
    }

    function triggerWithdraw() external {
        target.withdrawDisputePayout(targetDisputeId);
    }

    receive() external payable {
        if (!attemptedReentry) {
            attemptedReentry = true;
            try target.withdrawDisputePayout(targetDisputeId) {
                reentrySucceeded = true;
            } catch {
                reentrySucceeded = false;
            }
        }
    }
}
