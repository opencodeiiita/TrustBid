// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../AuctionHouse.sol";

/// @dev Test-only harness for simulating non-ACTIVE auction statuses.
/// Never deploy as the production AuctionHouse.
contract CommitBidTestHarness is AuctionHouse {
    function setStatusForTest(uint256 auctionId, AuctionStatus newStatus) external {
        require(auctions[auctionId].seller != address(0), "Auction does not exist");
        auctions[auctionId].status = newStatus;
    }
}
