// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title AssetNFT
 * @notice ERC-721 token representing a verifiable digital claim or receipt for an
 *         auctioned physical or digital asset on TrustBid, linked to Pinata/IPFS metadata.
 * @dev For physical assets such as watches, collectibles, or cars, this NFT acts solely
 *      as an on-chain claim/receipt pointing to IPFS documentation and does not
 *      automatically confer legal title or off-chain ownership.
 */
contract AssetNFT is ERC721URIStorage, Ownable {
    uint256 private _nextTokenId;

    /// @dev Reverted when attempting to mint to the zero address.
    error ZeroAddressRecipient();

    /// @dev Reverted when attempting to mint with an empty metadata URI.
    error EmptyMetadataURI();

    /**
     * @notice Emitted when a new asset NFT is minted.
     * @param tokenId Unique identifier assigned to the newly minted token.
     * @param owner Address receiving ownership of the minted token.
     * @param metadataURI Pinata/IPFS URI referencing the asset metadata JSON.
     */
    event AssetMinted(uint256 indexed tokenId, address indexed owner, string metadataURI);

    constructor() ERC721("TrustBid Asset", "TBID") Ownable(msg.sender) {}

    /**
     * @notice Mints a new AssetNFT with a unique sequential token ID and IPFS metadata URI.
     * @dev Open to any caller without administrator approval or owner-only gating.
     * @param to Recipient address that will own the minted NFT (must be non-zero).
     * @param metadataURI Non-empty IPFS/Pinata metadata URI for the auctioned asset.
     * @return tokenId The newly minted unique token ID.
     */
    function mintAsset(address to, string calldata metadataURI) external returns (uint256) {
        if (to == address(0)) revert ZeroAddressRecipient();
        if (bytes(metadataURI).length == 0) revert EmptyMetadataURI();

        uint256 tokenId = ++_nextTokenId;
        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        emit AssetMinted(tokenId, to, metadataURI);
        return tokenId;
    }

    /**
     * @notice Returns the total number of AssetNFTs minted so far.
     * @return Current count of minted tokens.
     */
    function totalMinted() external view returns (uint256) {
        return _nextTokenId;
    }
}
