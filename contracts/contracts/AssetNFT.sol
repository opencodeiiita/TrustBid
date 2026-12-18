
// SPDX-License-Identifier: MIT
pragma solidity >=0.8.20;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";

/**
 * @title AssetNFT
 * @notice ERC-721 tokens representing auctioned assets.
 * @dev For physical assets such as watches and cars, an NFT represents
 * a digital claim or receipt. It does not automatically grant legal
 * ownership of the underlying physical asset.
 */
contract AssetNFT is ERC721URIStorage {
    uint256 private _nextTokenId = 1;

    /**
     * @notice Emitted when an asset NFT is successfully minted.
     */
    event AssetMinted(
        uint256 indexed tokenId,
        address indexed owner,
        string metadataURI
    );

    constructor() ERC721("TrustBid Asset", "TBA") {}

    /**
     * @notice Mints a new asset NFT for the specified recipient.
     * @param to Address that will receive the NFT.
     * @param metadataURI IPFS or other metadata URI for the asset.
     * @return tokenId The newly created token ID.
     */
    function mintAsset(
        address to,
        string calldata metadataURI
    ) external returns (uint256 tokenId) {
        require(to != address(0), "AssetNFT: zero recipient");
        require(bytes(metadataURI).length > 0, "AssetNFT: empty URI");

        tokenId = _nextTokenId;
        _nextTokenId++;

        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        emit AssetMinted(tokenId, to, metadataURI);
    }
}