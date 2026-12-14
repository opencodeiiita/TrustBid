// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IAuctionHouseTarget {
    function createAuction(
        address nftAddress,
        uint256 tokenId,
        uint256 startingPrice,
        uint256 minDeposit,
        uint256 commitDuration,
        uint256 revealDuration,
        string calldata metadataCID
    ) external returns (uint256);

    function commitBid(uint256 auctionId, bytes32 commitment) external payable;
    function revealBid(uint256 auctionId, uint256 bidAmount, string calldata secret) external payable;
    function settleAuction(uint256 auctionId) external;
    function withdrawRefund(uint256 auctionId) external;
}

interface IERC721Approve {
    function approve(address to, uint256 tokenId) external;
}

/**
 * @notice Test-only attacker contract to verify ReentrancyGuard on withdrawRefund and settleAuction.
 */
contract ReentrantAttacker {
    IAuctionHouseTarget public immutable target;
    uint256 public attackAuctionId;
    uint8 public mode; // 1 = reenter withdrawRefund, 2 = reenter settleAuction
    bool public attacked;
    bool public reentrancyBlocked;

    constructor(address _target) {
        target = IAuctionHouseTarget(_target);
    }

    function createAsSeller(
        address nftAddress,
        uint256 tokenId,
        uint256 startingPrice,
        uint256 minDeposit,
        uint256 commitDuration,
        uint256 revealDuration,
        string calldata metadataCID
    ) external returns (uint256) {
        IERC721Approve(nftAddress).approve(address(target), tokenId);
        return target.createAuction(
            nftAddress,
            tokenId,
            startingPrice,
            minDeposit,
            commitDuration,
            revealDuration,
            metadataCID
        );
    }

    function commit(uint256 auctionId, bytes32 commitment) external payable {
        target.commitBid{value: msg.value}(auctionId, commitment);
    }

    function reveal(uint256 auctionId, uint256 bidAmount, string calldata secret) external payable {
        target.revealBid{value: msg.value}(auctionId, bidAmount, secret);
    }

    function attackWithdraw(uint256 auctionId) external {
        attackAuctionId = auctionId;
        mode = 1;
        attacked = false;
        reentrancyBlocked = false;
        target.withdrawRefund(auctionId);
    }

    function triggerSettleAttack(uint256 auctionId) external {
        attackAuctionId = auctionId;
        mode = 2;
        attacked = false;
        reentrancyBlocked = false;
        target.settleAuction(auctionId);
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    receive() external payable {
        if (!attacked && mode == 1) {
            attacked = true;
            try target.withdrawRefund(attackAuctionId) {
                // should not succeed
            } catch {
                reentrancyBlocked = true;
            }
        } else if (!attacked && mode == 2) {
            attacked = true;
            try target.settleAuction(attackAuctionId) {
                // should not succeed
            } catch {
                reentrancyBlocked = true;
            }
        }
    }
}
