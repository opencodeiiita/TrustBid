// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @dev Test-only NFT that misbehaves on transfer: it either ignores the transfer
 *      or calls back into the caller before moving the token.
 */
contract AdversarialNFT {
    mapping(uint256 => address) public ownerOf;
    bytes private reentryData;
    bool public ignoreTransfer;

    function mint(uint256 tokenId) external {
        ownerOf[tokenId] = msg.sender;
    }

    function setIgnoreTransfer(bool value) external {
        ignoreTransfer = value;
    }

    function setReentry(bytes calldata data) external {
        reentryData = data;
    }

    function transferFrom(address, address to, uint256 tokenId) external {
        if (reentryData.length != 0) {
            (bool ok, bytes memory result) = msg.sender.call(reentryData);
            if (!ok) {
                assembly {
                    revert(add(result, 32), mload(result))
                }
            }
        }
        if (!ignoreTransfer) ownerOf[tokenId] = to;
    }
}
