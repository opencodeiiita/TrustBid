// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../DisputeDAO.sol";

/**
 * @notice Test-only dispute party that can refuse ETH or try to re-enter while being paid.
 * @dev Never deploy this outside tests.
 */
contract DisputeAttacker {
    DisputeDAO private immutable dao;

    bool public rejectPayments;
    bytes public reentryCall;
    bool public reentrySucceeded;
    bytes public reentryError;

    constructor(DisputeDAO target) {
        dao = target;
    }

    function setRejectPayments(bool reject) external {
        rejectPayments = reject;
    }

    function setReentryCall(bytes calldata data) external {
        reentryCall = data;
    }

    function open(uint256 auctionId, address seller, string calldata cid) external payable {
        dao.openDispute{value: msg.value}(auctionId, seller, cid);
    }

    function withdraw(uint256 disputeId) external {
        dao.withdrawDisputePayout(disputeId);
    }

    receive() external payable {
        require(!rejectPayments, "payment rejected");
        if (reentryCall.length != 0) {
            (bool ok, bytes memory result) = address(dao).call(reentryCall);
            reentrySucceeded = ok;
            reentryError = result;
        }
    }
}
