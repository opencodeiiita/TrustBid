const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AssetNFT", function () {
  async function deployAssetNFTFixture() {
    const [deployer, seller, bidder, operator] = await ethers.getSigners();
    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();
    return { nft, deployer, seller, bidder, operator };
  }

  describe("Deployment & ERC-721 Standard", function () {
    it("Sets the collection name, symbol, and initial minted count", async function () {
      const { nft } = await deployAssetNFTFixture();

      expect(await nft.name()).to.equal("TrustBid Asset");
      expect(await nft.symbol()).to.equal("TBID");
      expect(await nft.totalMinted()).to.equal(0);
    });

    it("Supports ERC-165, ERC-721, and ERC-721Metadata interfaces", async function () {
      const { nft } = await deployAssetNFTFixture();

      expect(await nft.supportsInterface("0x01ffc9a7")).to.equal(true); // ERC-165
      expect(await nft.supportsInterface("0x80ac58cd")).to.equal(true); // ERC-721
      expect(await nft.supportsInterface("0x5b5e139f")).to.equal(true); // ERC-721Metadata
    });
  });

  describe("Minting, Ownership & Metadata URI", function () {
    it("Mints an AssetNFT, assigns ownership, stores metadataURI, and emits AssetMinted", async function () {
      const { nft, seller } = await deployAssetNFTFixture();
      const uri = "ipfs://QmExampleWatchMetadataCID";

      const returnedTokenId = await nft.connect(seller).mintAsset.staticCall(seller.address, uri);
      expect(returnedTokenId).to.equal(1n);

      await expect(nft.connect(seller).mintAsset(seller.address, uri))
        .to.emit(nft, "AssetMinted")
        .withArgs(1, seller.address, uri)
        .and.to.emit(nft, "Transfer")
        .withArgs(ethers.ZeroAddress, seller.address, 1);

      expect(await nft.ownerOf(1)).to.equal(seller.address);
      expect(await nft.balanceOf(seller.address)).to.equal(1);
      expect(await nft.tokenURI(1)).to.equal(uri);
      expect(await nft.totalMinted()).to.equal(1);
    });

    it("Assigns unique sequential token IDs and independent metadata URIs across mints", async function () {
      const { nft, seller, bidder } = await deployAssetNFTFixture();
      const uri1 = "ipfs://QmRolexSubmariner1968";
      const uri2 = "ipfs://QmUsedCarInspectionLot";
      const uri3 = "ipfs://QmVintageLeicaLens";

      await nft.connect(seller).mintAsset(seller.address, uri1);
      await nft.connect(bidder).mintAsset(bidder.address, uri2);
      await nft.connect(seller).mintAsset(bidder.address, uri3);

      expect(await nft.totalMinted()).to.equal(3);
      expect(await nft.ownerOf(1)).to.equal(seller.address);
      expect(await nft.ownerOf(2)).to.equal(bidder.address);
      expect(await nft.ownerOf(3)).to.equal(bidder.address);
      expect(await nft.balanceOf(seller.address)).to.equal(1);
      expect(await nft.balanceOf(bidder.address)).to.equal(2);

      expect(await nft.tokenURI(1)).to.equal(uri1);
      expect(await nft.tokenURI(2)).to.equal(uri2);
      expect(await nft.tokenURI(3)).to.equal(uri3);
    });

    it("Allows any user to mint without admin approval or owner-only permissions", async function () {
      const { nft, seller, bidder, operator } = await deployAssetNFTFixture();

      await expect(nft.connect(seller).mintAsset(seller.address, "ipfs://QmSellerAsset"))
        .to.emit(nft, "AssetMinted")
        .withArgs(1, seller.address, "ipfs://QmSellerAsset");

      await expect(nft.connect(bidder).mintAsset(bidder.address, "ipfs://QmBidderAsset"))
        .to.emit(nft, "AssetMinted")
        .withArgs(2, bidder.address, "ipfs://QmBidderAsset");

      await expect(nft.connect(operator).mintAsset(operator.address, "ipfs://QmOperatorAsset"))
        .to.emit(nft, "AssetMinted")
        .withArgs(3, operator.address, "ipfs://QmOperatorAsset");
    });

    it("Preserves tokenURI when transferred via ERC-721 approval", async function () {
      const { nft, seller, bidder, operator } = await deployAssetNFTFixture();
      const uri = "ipfs://QmEscrowedAssetCID";

      await nft.connect(seller).mintAsset(seller.address, uri);
      await nft.connect(seller).approve(operator.address, 1);
      await nft.connect(operator).transferFrom(seller.address, bidder.address, 1);

      expect(await nft.ownerOf(1)).to.equal(bidder.address);
      expect(await nft.tokenURI(1)).to.equal(uri);
    });
  });

  describe("Input Validation & Error Handling", function () {
    it("Reverts when recipient is the zero address", async function () {
      const { nft, seller } = await deployAssetNFTFixture();

      await expect(
        nft.connect(seller).mintAsset(ethers.ZeroAddress, "ipfs://QmValidCID")
      ).to.be.revertedWith("Invalid recipient");
    });

    it("Reverts when metadataURI is empty", async function () {
      const { nft, seller } = await deployAssetNFTFixture();

      await expect(
        nft.connect(seller).mintAsset(seller.address, "")
      ).to.be.revertedWith("Empty metadataURI");
    });

    it("Reverts when minting to a contract that does not implement IERC721Receiver", async function () {
      const { nft, seller } = await deployAssetNFTFixture();
      const nonReceiverAddress = await nft.getAddress();

      await expect(
        nft.connect(seller).mintAsset(nonReceiverAddress, "ipfs://QmValidCID")
      ).to.be.revertedWithCustomError(nft, "ERC721InvalidReceiver")
        .withArgs(nonReceiverAddress);
    });

    it("Reverts when querying ownerOf or tokenURI for a non-existent token", async function () {
      const { nft } = await deployAssetNFTFixture();

      await expect(nft.ownerOf(999))
        .to.be.revertedWithCustomError(nft, "ERC721NonexistentToken")
        .withArgs(999);

      await expect(nft.tokenURI(999))
        .to.be.revertedWithCustomError(nft, "ERC721NonexistentToken")
        .withArgs(999);
    });
  });
});
