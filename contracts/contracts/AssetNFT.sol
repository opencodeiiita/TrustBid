// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title AssetNFT
 * @notice ERC-721 representation and verifiable claim of an auctioned asset in TrustBid.
 * @dev For physical assets such as watches and cars, this NFT serves strictly as a
 *      digital claim or receipt linked to off-chain Pinata/IPFS metadata records and
 *      does not automatically grant or transfer legal ownership of the physical item.
 *      Minting via {mintAsset} is intentionally permissionless so any user can
 *      tokenize an asset without administrator approval or owner-only restrictions.
 */
contract AssetNFT is ERC721URIStorage, Ownable {
    /// @dev Sequential 1-indexed counter ensuring every minted NFT receives a unique token ID.
    uint256 private _nextTokenId;

    /**
     * @notice Emitted when a new AssetNFT is minted with its associated metadata URI.
     * @param tokenId Unique identifier assigned to the newly minted NFT.
     * @param owner Recipient address that holds initial ownership of the minted NFT.
     * @param metadataURI Pinata/IPFS or external metadata URI describing the auctioned asset.
     */
    event AssetMinted(uint256 indexed tokenId, address indexed owner, string metadataURI);

    /**
     * @notice Initializes the TrustBid AssetNFT collection ("TrustBid Asset", "TBID").
     * @dev Sets the deployer as initial {Ownable} owner for collection administration
     *      compatibility while keeping {mintAsset} open to all users.
     */
    constructor() ERC721("TrustBid Asset", "TBID") Ownable(msg.sender) {}

    /**
     * @notice Mints a new AssetNFT with a unique token ID and metadata URI to `to`.
     * @dev Any user may call this function without administrator approval or `onlyOwner`
     *      permissions. Rejects the zero address and empty or whitespace-only metadata URIs.
     *      Uses `_safeMint` so contract recipients must support `IERC721Receiver`.
     *      For physical assets (e.g., watches, cars), the token represents a digital claim
     *      or receipt referencing `metadataURI`, not automatic legal ownership.
     * @param to Non-zero recipient address that will receive ownership of the minted NFT.
     * @param metadataURI Non-empty URI (such as `ipfs://<CID>`) pointing to the asset metadata JSON.
     * @return tokenId The unique sequential token ID assigned to the newly minted AssetNFT.
     */
    function mintAsset(address to, string calldata metadataURI) external returns (uint256 tokenId) {
        require(to != address(0), "Invalid recipient");
        require(_hasNonWhitespace(metadataURI), "Empty metadataURI");

        tokenId = ++_nextTokenId;
        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        emit AssetMinted(tokenId, to, metadataURI);
    }

    /**
     * @notice Returns the total number of AssetNFT tokens minted to date.
     * @return Total number of minted tokens (equal to the highest issued token ID).
     */
    function totalMinted() external view returns (uint256) {
        return _nextTokenId;
    }

    /**
     * @dev Returns true if `value` is non-empty and contains at least one non-whitespace ASCII byte.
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
