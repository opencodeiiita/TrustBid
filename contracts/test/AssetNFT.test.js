
const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AssetNFT", function () {
  let assetNFT;
  let owner;
  let user1;
  let user2;
  let zeroAddress;

  const metadataURI =
    "ipfs://QmExampleAssetMetadata";

  beforeEach(async function () {
    [owner, user1, user2] = await ethers.getSigners();

    zeroAddress = ethers.ZeroAddress;

    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    assetNFT = await AssetNFT.deploy();

    await assetNFT.waitForDeployment();
  });

  describe("Deployment", function () {
    it("should set the correct name and symbol", async function () {
      expect(await assetNFT.name()).to.equal("TrustBid Asset");
      expect(await assetNFT.symbol()).to.equal("TBA");
    });
  });

  describe("Minting", function () {
    it("should mint an NFT successfully", async function () {
      await assetNFT.connect(user1).mintAsset(
        user1.address,
        metadataURI
      );

      expect(await assetNFT.ownerOf(1)).to.equal(user1.address);
    });

    it("should store the correct metadata URI", async function () {
      await assetNFT.connect(user1).mintAsset(
        user1.address,
        metadataURI
      );

      expect(await assetNFT.tokenURI(1)).to.equal(metadataURI);
    });

    it("should generate unique token IDs", async function () {
      await assetNFT.connect(user1).mintAsset(
        user1.address,
        metadataURI
      );

      await assetNFT.connect(user2).mintAsset(
        user2.address,
        "ipfs://secondMetadata"
      );

      expect(await assetNFT.ownerOf(1)).to.equal(user1.address);
      expect(await assetNFT.ownerOf(2)).to.equal(user2.address);
    });

    it("should emit AssetMinted event", async function () {
      await expect(
        assetNFT.connect(user1).mintAsset(
          user1.address,
          metadataURI
        )
      )
        .to.emit(assetNFT, "AssetMinted")
        .withArgs(1, user1.address, metadataURI);
    });

    it("should allow any user to mint an NFT", async function () {
      await assetNFT.connect(user2).mintAsset(
        user1.address,
        metadataURI
      );

      expect(await assetNFT.ownerOf(1)).to.equal(user1.address);
    });
  });

  describe("Input validation", function () {
    it("should reject the zero address", async function () {
      await expect(
        assetNFT.connect(user1).mintAsset(
          zeroAddress,
          metadataURI
        )
      ).to.be.revertedWith("AssetNFT: zero recipient");
    });

    it("should reject an empty metadata URI", async function () {
      await expect(
        assetNFT.connect(user1).mintAsset(
          user1.address,
          ""
        )
      ).to.be.revertedWith("AssetNFT: empty URI");
    });

    it("should not consume a token ID after failed minting", async function () {
      await expect(
        assetNFT.connect(user1).mintAsset(
          zeroAddress,
          metadataURI
        )
      ).to.be.reverted;

      await assetNFT.connect(user1).mintAsset(
        user1.address,
        metadataURI
      );

      expect(await assetNFT.ownerOf(1)).to.equal(user1.address);
    });
  });
});
