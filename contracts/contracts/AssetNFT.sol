// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title AssetNFT
 * @notice ERC-721 representation of auctioned assets on TrustBid, linking each token
 *         to its off-chain Pinata/IPFS metadata CID.
 * @dev For physical assets such as watches and cars, this NFT represents a digital claim
 *      or verifiable receipt and does not automatically grant legal ownership.
 */
contract AssetNFT is ERC721URIStorage, Ownable {
    uint256 private _nextTokenId;

    /// @notice Thrown when attempting to mint an AssetNFT to the zero address.
    error InvalidRecipient();

    /// @notice Thrown when attempting to mint an AssetNFT with an empty or whitespace-only metadata URI.
    error EmptyMetadataURI();

    /**
     * @notice Emitted when a new AssetNFT is minted.
     * @param tokenId Unique identifier assigned to the newly minted token.
     * @param owner Address receiving ownership of the minted token.
     * @param metadataURI Pinata/IPFS or external URI pointing to the asset metadata JSON.
     */
    event AssetMinted(uint256 indexed tokenId, address indexed owner, string metadataURI);

    /**
     * @notice Initializes the TrustBid Asset ERC-721 collection.
     */
    constructor() ERC721("TrustBid Asset", "TBID") Ownable(msg.sender) {}

    /**
     * @notice Mints a new AssetNFT to `to` with the provided `metadataURI`.
     * @dev Open to any caller without administrator or owner-only restrictions.
     *      For physical assets such as watches and cars, the minted token acts as a
     *      digital claim or receipt and does not automatically grant legal ownership.
     * @param to Recipient address that will own the minted token (must be non-zero).
     * @param metadataURI Non-empty metadata URI (e.g., `ipfs://<CID>`).
     * @return tokenId Unique sequential token ID assigned to the minted NFT.
     */
    function mintAsset(address to, string calldata metadataURI) external returns (uint256 tokenId) {
        if (to == address(0)) {
            revert InvalidRecipient();
        }
        if (!_hasNonWhitespace(metadataURI)) {
            revert EmptyMetadataURI();
        }

        tokenId = ++_nextTokenId;
        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        emit AssetMinted(tokenId, to, metadataURI);
    }

    /**
     * @notice Returns the total number of AssetNFT tokens minted so far.
     * @return count Total minted token count (also equal to the highest assigned token ID).
     */
    function totalMinted() external view returns (uint256 count) {
        return _nextTokenId;
    }

    /**
     * @dev Checks that a string contains at least one non-whitespace ASCII byte.
     */
    function _hasNonWhitespace(string calldata value) private pure returns (bool) {
        bytes calldata raw = bytes(value);
        for (uint256 i = 0; i < raw.length; i++) {
            bytes1 ch = raw[i];
            if (ch != 0x20 && ch != 0x09 && ch != 0x0a && ch != 0x0d) {
                return true;
            }
        }
        return false;
    }
}
