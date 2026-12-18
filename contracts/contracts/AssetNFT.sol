// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";

/**
 * @title AssetNFT
 * @notice ERC-721 token contract representing auctioned assets on TrustBid,
 *         linking each unique token to its Pinata/IPFS metadata URI (CID).
 * @dev For physical assets such as watches, cars, or collectibles, this NFT
 *      represents a verifiable digital claim or receipt tied to off-chain IPFS
 *      provenance metadata and does NOT automatically grant legal title or
 *      ownership under applicable property law.
 *
 *      Minting is intentionally permissionless so any seller can tokenize an
 *      asset before listing it in AuctionHouse without administrator approval.
 */
contract AssetNFT is ERC721URIStorage {
    /// @dev Monotonically increasing counter for unique 1-based token IDs.
    uint256 private _nextTokenId;

    /// @notice Thrown when attempting to mint an AssetNFT to the zero address.
    error ZeroAddressRecipient();

    /// @notice Thrown when attempting to mint an AssetNFT with an empty or whitespace-only metadata URI.
    error EmptyMetadataURI();

    /**
     * @notice Emitted when a new AssetNFT is minted.
     * @param tokenId The newly assigned unique token ID.
     * @param owner The recipient address that owns the minted NFT.
     * @param metadataURI The Pinata/IPFS metadata URI (e.g., `ipfs://<CID>`) bound to the token.
     */
    event AssetMinted(uint256 indexed tokenId, address indexed owner, string metadataURI);

    /**
     * @notice Initializes the TrustBid ERC-721 collection ("TrustBid Asset", symbol "TBID").
     */
    constructor() ERC721("TrustBid Asset", "TBID") {}

    /**
     * @notice Mints a new unique AssetNFT linked to a Pinata/IPFS metadata URI.
     * @dev Open to any caller without admin approval. Uses `_safeMint` to prevent
     *      accidental locking in contracts that do not implement `IERC721Receiver`.
     *      For physical goods (e.g., watches, cars), the minted token acts solely as
     *      a digital claim/receipt referencing the IPFS metadata record and does not
     *      by itself convey legal ownership.
     * @param to Recipient address that will own the newly minted NFT (must be non-zero).
     * @param metadataURI Non-empty Pinata/IPFS metadata URI (e.g., `ipfs://Qm...`).
     * @return tokenId The unique 1-based ID of the minted NFT.
     */
    function mintAsset(address to, string calldata metadataURI) external returns (uint256 tokenId) {
        if (to == address(0)) {
            revert ZeroAddressRecipient();
        }
        if (!_hasNonWhitespace(bytes(metadataURI))) {
            revert EmptyMetadataURI();
        }

        tokenId = ++_nextTokenId;
        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        emit AssetMinted(tokenId, to, metadataURI);
    }

    /**
     * @notice Returns the total number of AssetNFTs minted so far.
     * @return The current highest minted token ID (0 before any mint).
     */
    function totalMinted() external view returns (uint256) {
        return _nextTokenId;
    }

    /**
     * @dev Checks that a UTF-8 byte sequence contains at least one non-whitespace ASCII character.
     */
    function _hasNonWhitespace(bytes calldata data) private pure returns (bool) {
        uint256 len = data.length;
        for (uint256 i = 0; i < len; ) {
            bytes1 b = data[i];
            if (b != 0x20 && b != 0x09 && b != 0x0A && b != 0x0D) {
                return true;
            }
            unchecked {
                ++i;
            }
        }
        return false;
    }
}
