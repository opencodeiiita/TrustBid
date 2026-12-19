// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @dev Minimal contract that refuses ERC-721 safe transfers by returning
 *      the wrong selector from onERC721Received. Used to test that
 *      AssetNFT.mintAsset reverts for recipients that cannot hold tokens.
 */
contract RejectERC721Receiver {
    function onERC721Received(
        address,
        address,
        uint256,
        bytes calldata
    ) external pure returns (bytes4) {
        return 0xdeadbeef;
    }
}
