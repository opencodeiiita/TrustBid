// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";

/**
 * @title AssetNFT
 * @author TrustBid
 * @notice ERC-721 token representing a verifiable digital claim to an auctioned asset,
 *         linking on-chain token ownership to immutable Pinata/IPFS metadata records.
 * @dev For physical assets such as watches, vehicles, or collectibles, this NFT acts
 *      strictly as a digital claim or receipt referencing off-chain inspection/certificate
 *      metadata and does NOT automatically grant or transfer legal ownership.
 *      Minting is intentionally permissionless so any seller can tokenize an asset.
 */
contract AssetNFT is ERC721URIStorage {
    uint256 private _nextTokenId;

    /**
     * @notice Emitted when a new AssetNFT is minted.
     * @param tokenId Unique identifier assigned to the minted NFT.
     * @param owner Address receiving ownership of the minted NFT.
     * @param metadataURI Pinata/IPFS metadata URI (e.g., ipfs://<CID>) for the asset.
     */
    event AssetMinted(uint256 indexed tokenId, address indexed owner, string metadataURI);

    /**
     * @notice Initializes the TrustBid Asset ERC-721 collection.
     */
    constructor() ERC721("TrustBid Asset", "TBID") {}

    /**
     * @notice Mints a new AssetNFT with a unique token ID and binds its IPFS metadata URI.
     * @dev Open to any caller without admin approval or owner-only restrictions.
     *      For physical assets (e.g., watches, cars), the resulting NFT represents a
     *      digital claim/receipt and does not automatically confer legal title.
     * @param to Recipient address that will own the newly minted NFT (must be non-zero).
     * @param metadataURI Non-empty Pinata/IPFS URI pointing to the asset metadata JSON.
     * @return tokenId The unique ID assigned to the newly minted AssetNFT.
     */
    function mintAsset(address to, string calldata metadataURI) external returns (uint256 tokenId) {
        require(to != address(0), "Invalid recipient");
        require(bytes(metadataURI).length > 0, "Empty metadataURI");

        tokenId = ++_nextTokenId;
        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        emit AssetMinted(tokenId, to, metadataURI);
    }

    /**
     * @notice Returns the total number of AssetNFTs minted so far.
     * @return The latest minted token ID (0 if no tokens have been minted yet).
     */
    function totalMinted() external view returns (uint256) {
        return _nextTokenId;
    }
}
