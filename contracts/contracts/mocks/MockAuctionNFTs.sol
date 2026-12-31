// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../AuctionHouse.sol";

/**
 * @title MockNoOpERC721
 * @notice Test mock that reports owner and approval validly but never transfers custody.
 */
contract MockNoOpERC721 {
    mapping(uint256 => address) private _owners;
    mapping(uint256 => address) private _approvals;

    function mint(address to, uint256 tokenId) external {
        _owners[tokenId] = to;
    }

    function ownerOf(uint256 tokenId) external view returns (address) {
        return _owners[tokenId];
    }

    function approve(address to, uint256 tokenId) external {
        _approvals[tokenId] = to;
    }

    function getApproved(uint256 tokenId) external view returns (address) {
        return _approvals[tokenId];
    }

    function isApprovedForAll(address, address) external pure returns (bool) {
        return false;
    }

    function transferFrom(address, address, uint256) external pure {
        // Intentionally does nothing to test post-transfer custody verification.
    }
}

/**
 * @title MockRedirectERC721
 * @notice Test mock that redirects transferFrom to a wrong recipient instead of escrow.
 */
contract MockRedirectERC721 {
    mapping(uint256 => address) private _owners;
    mapping(uint256 => address) private _approvals;
    address public redirectTo;

    constructor(address wrongRecipient) {
        redirectTo = wrongRecipient;
    }

    function mint(address to, uint256 tokenId) external {
        _owners[tokenId] = to;
    }

    function ownerOf(uint256 tokenId) external view returns (address) {
        return _owners[tokenId];
    }

    function approve(address to, uint256 tokenId) external {
        _approvals[tokenId] = to;
    }

    function getApproved(uint256 tokenId) external view returns (address) {
        return _approvals[tokenId];
    }

    function isApprovedForAll(address, address) external pure returns (bool) {
        return false;
    }

    function transferFrom(address, address, uint256 tokenId) external {
        _owners[tokenId] = redirectTo;
    }
}

/**
 * @title MockReentrantERC721
 * @notice Test mock that attempts to re-enter AuctionHouse.createAuction during transferFrom.
 */
contract MockReentrantERC721 {
    AuctionHouse public target;
    mapping(uint256 => address) private _owners;
    mapping(uint256 => address) private _approvals;
    bool public attackAttempted;

    constructor(address targetAuctionHouse) {
        target = AuctionHouse(targetAuctionHouse);
    }

    function mint(address to, uint256 tokenId) external {
        _owners[tokenId] = to;
    }

    function ownerOf(uint256 tokenId) external view returns (address) {
        return _owners[tokenId];
    }

    function approve(address to, uint256 tokenId) external {
        _approvals[tokenId] = to;
    }

    function getApproved(uint256 tokenId) external view returns (address) {
        return _approvals[tokenId];
    }

    function isApprovedForAll(address, address) external pure returns (bool) {
        return false;
    }

    function transferFrom(address, address to, uint256 tokenId) external {
        _owners[tokenId] = to;
        if (!attackAttempted) {
            attackAttempted = true;
            // Attempt reentrancy back into createAuction.
            target.createAuction(address(this), tokenId, 1 ether, 0.1 ether, 600, 600, "ipfs://QmReentrantCID");
        }
    }
}

/**
 * @title MockEmptyContract
 * @notice Deployed contract implementing no ERC-721 methods.
 */
contract MockEmptyContract {}
