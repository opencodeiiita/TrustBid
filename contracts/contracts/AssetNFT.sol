// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";

/**
 * @title AssetNFT
 * @dev Represents auctioned physical assets as NFTs.
 * For physical assets such as watches and cars, an NFT represents
 * a digital claim or receipt and does not automatically grant
 * legal ownership of the physical asset.
 */
contract AssetNFT is ERC721URIStorage {

    uint256 private _nextTokenId = 1;

   event AssetMinted(
    uint256 indexed tokenId,
    address indexed owner,
    string metadataURI
);

    constructor() ERC721("TrustBid Asset", "TBID") {}
    /**
     * @notice Mints an NFT representing an auctioned asset.
     * @param to Address receiving the NFT.
     * @param metadataURI Pinata/IPFS metadata URI.
     * @return tokenId Unique ID of the minted NFT.
     */
    function mintAsset(
        address to,
        string calldata metadataURI
    ) external returns (uint256) {

        require(to != address(0), "Invalid recipient");
        require(bytes(metadataURI).length > 0, "Empty metadata URI");

        uint256 tokenId = _nextTokenId;
        _nextTokenId++;

        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        emit AssetMinted(tokenId, to, metadataURI);

        return tokenId;
    }
}