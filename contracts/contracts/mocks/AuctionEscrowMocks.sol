// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";

interface IAuctionCreator {
    function createAuction(
        address nftAddress,
        uint256 tokenId,
        uint256 startingPrice,
        uint256 minDeposit,
        uint256 commitDuration,
        uint256 revealDuration,
        string calldata metadataCID
    ) external returns (uint256);
}

// Deliberately non-compliant NFT used to prove custody is checked after transfer.
contract NoOpTransferNFT is ERC721 {
    constructor() ERC721("No-op NFT", "NOP") {}
    function mint(address to) external { _mint(to, 1); }
    function transferFrom(address, address, uint256) public pure override {}
}

// A hostile token can call back during transferFrom even without safeTransferFrom.
contract ReenteringNFT is ERC721 {
    bytes public reentryFailure;

    constructor() ERC721("Reentering NFT", "RENT") {}
    function mint(address to) external { _mint(to, 1); }

    function transferFrom(address from, address to, uint256 tokenId) public override {
        try IAuctionCreator(to).createAuction(address(this), tokenId, 1, 1, 1, 1, "test")
            returns (uint256)
        {
            revert("Unexpected reentry success");
        } catch (bytes memory reason) {
            reentryFailure = reason;
        }
        super.transferFrom(from, to, tokenId);
    }
}
