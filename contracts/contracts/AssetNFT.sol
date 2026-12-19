// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title AssetNFT
 * @notice Digital representation / verifiable claim of an auctioned asset.
 *
 *         Each NFT minted through {mintAsset} receives a unique, sequential
 *         token ID and stores a metadata URI (typically an IPFS/Pinata CID)
 *         that points to the asset's metadata JSON.
 *
 *         @dev IMPORTANT: For physical assets such as watches and cars, this NFT
 *         represents a digital claim or receipt only. It does NOT automatically
 *         grant legal ownership of the underlying physical asset — legal title
 *         is established off-chain through the auction and dispute process.
 *
 *         Minting is permissionless: any address may mint an NFT for any
 *         recipient without administrator approval.
 */
contract AssetNFT is ERC721URIStorage, Ownable {
    /// @notice Next token ID to be assigned. Token IDs start at 1.
    uint256 private _nextTokenId;

    /**
     * @notice Emitted whenever a new asset NFT is minted.
     * @param tokenId      The unique, sequential token ID assigned.
     * @param owner        The address that received the NFT.
     * @param metadataURI  The metadata URI stored for the token.
     */
    event AssetMinted(
        uint256 indexed tokenId,
        address indexed owner,
        string metadataURI
    );

    /// @notice Deploys the NFT with name "TrustBid Asset" and symbol "TBID".
    constructor() ERC721("TrustBid Asset", "TBID") Ownable(msg.sender) {}

    /**
     * @notice Mints a new asset NFT to `to` with the given `metadataURI`.
     *
     *         Callable by anyone; no ownership or approval is required.
     *
     * @param to           Recipient address. Must not be the zero address.
     * @param metadataURI  URI of the token's metadata (e.g. ipfs://<cid>).
     *                     Must not be an empty string.
     * @return tokenId     The newly assigned unique token ID.
     *
     * @dev Reverts when `to` is the zero address, when `metadataURI` is empty,
     *      or when `to` is a contract that refuses ERC-721 tokens
     *      (via {ERC721-_checkOnERC721Received}).
     */
    function mintAsset(address to, string calldata metadataURI) external returns (uint256) {
        require(to != address(0), "AssetNFT: invalid recipient");
        require(bytes(metadataURI).length > 0, "AssetNFT: empty metadataURI");

        uint256 tokenId = ++_nextTokenId;
        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        emit AssetMinted(tokenId, to, metadataURI);
        return tokenId;
    }

    /**
     * @notice Returns the next token ID that will be assigned (i.e. current
     *         total supply + 1). Useful for clients estimating the next mint.
     */
    function nextTokenId() external view returns (uint256) {
        return _nextTokenId + 1;
    }
}
