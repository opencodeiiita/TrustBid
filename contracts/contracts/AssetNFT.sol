// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title AssetNFT
 * @notice Mints unique ERC-721 tokens that act as digital claims/receipts for
 *         auctioned physical assets (e.g. watches, cars, art).
 *
 * @dev Each token's metadataURI points to an IPFS/Pinata JSON document that
 *      describes the underlying asset. IMPORTANT: for physical assets this NFT
 *      represents a digital claim or receipt only — it does NOT automatically
 *      grant legal ownership, title, or possession of the physical item.
 *      Legal transfer of the physical asset is handled off-chain by the
 *      auction/dispute process.
 *
 *      Minting is permissionless: any address may call {mintAsset} to create
 *      a claim token for an asset they are listing or settling.
 */
contract AssetNFT is ERC721URIStorage, Ownable {
    /// @notice Next token ID to be minted. IDs start at 1 and increment by 1,
    ///         guaranteeing uniqueness without gaps introduced by failed mints.
    uint256 private _nextTokenId = 1;

    /// @notice Emitted whenever a new asset claim token is minted.
    /// @param tokenId     The ID of the newly minted token.
    /// @param owner       The address that received the token.
    /// @param metadataURI The IPFS/Pinata URI of the asset metadata.
    event AssetMinted(
        uint256 indexed tokenId,
        address indexed owner,
        string metadataURI
    );

    /// @notice Deploys the contract, naming the collection "TrustBid Asset" (TBID).
    constructor() ERC721("TrustBid Asset", "TBID") Ownable(msg.sender) {}

    /**
     * @notice Mints a new asset claim NFT to `to`.
     * @dev Callable by anyone — no admin approval required. Reverts on a zero
     *      recipient or an empty metadata URI.
     * @param to           Recipient address; must not be the zero address.
     * @param metadataURI  Non-empty URI (e.g. ipfs://...) of the asset metadata.
     * @return tokenId     The ID assigned to the newly minted token.
     */
    function mintAsset(
        address to,
        string calldata metadataURI
    ) external returns (uint256 tokenId) {
        if (to == address(0)) {
            revert InvalidRecipient();
        }
        if (bytes(metadataURI).length == 0) {
            revert EmptyMetadataURI();
        }

        tokenId = _nextTokenId++;
        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        emit AssetMinted(tokenId, to, metadataURI);
    }

    /// @notice Custom error for a zero-address mint recipient.
    error InvalidRecipient();

    /// @notice Custom error for an empty metadata URI.
    error EmptyMetadataURI();
}
