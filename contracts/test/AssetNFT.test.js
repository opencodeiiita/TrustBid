const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AssetNFT", function () {
  let nft;
  let owner, alice, bob;

  const metadataURI = "ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWkPbdG/asset.json";

  beforeEach(async function () {
    [owner, alice, bob] = await ethers.getSigners();
    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    nft = await AssetNFT.deploy();
    await nft.waitForDeployment();
  });

  describe("minting", function () {
    it("mints a token with a unique, sequential tokenId", async function () {
      await expect(nft.mintAsset(alice.address, metadataURI))
        .to.emit(nft, "AssetMinted")
        .withArgs(1, alice.address, metadataURI);

      await expect(nft.mintAsset(bob.address, "ipfs://QmSecond"))
        .to.emit(nft, "AssetMinted")
        .withArgs(2, bob.address, "ipfs://QmSecond");

      expect(await nft.ownerOf(1)).to.equal(alice.address);
      expect(await nft.ownerOf(2)).to.equal(bob.address);
    });

    it("can be minted by any caller without admin approval", async function () {
      // alice is a random user, not the contract owner
      await expect(nft.connect(alice).mintAsset(alice.address, metadataURI))
        .to.emit(nft, "AssetMinted")
        .withArgs(1, alice.address, metadataURI);
      expect(await nft.ownerOf(1)).to.equal(alice.address);
    });

    it("supports ERC721 metadata extensions", async function () {
      await nft.mintAsset(alice.address, metadataURI);
      expect(await nft.name()).to.equal("TrustBid Asset");
      expect(await nft.symbol()).to.equal("TBID");
      expect(await nft.balanceOf(alice.address)).to.equal(1n);
    });
  });

  describe("tokenURI", function () {
    it("stores and returns the metadata URI", async function () {
      await nft.mintAsset(alice.address, metadataURI);
      expect(await nft.tokenURI(1)).to.equal(metadataURI);
    });

    it("reverts when querying a nonexistent token", async function () {
      await expect(nft.tokenURI(999)).to.be.reverted;
    });
  });

  describe("input validation", function () {
    it("reverts when minting to the zero address", async function () {
      await expect(
        nft.mintAsset(ethers.ZeroAddress, metadataURI)
      ).to.be.revertedWithCustomError(nft, "InvalidRecipient");
    });

    it("reverts when metadataURI is empty", async function () {
      await expect(nft.mintAsset(alice.address, "")).to.be.revertedWithCustomError(
        nft,
        "EmptyMetadataURI"
      );
    });

    it("does not increment tokenId on failed mints", async function () {
      await expect(nft.mintAsset(ethers.ZeroAddress, metadataURI)).to.be.reverted;
      await nft.mintAsset(alice.address, metadataURI);
      expect(await nft.ownerOf(1)).to.equal(alice.address);
    });
  });

  describe("ownership & transfers", function () {
    it("allows the owner to transfer the NFT", async function () {
      await nft.mintAsset(alice.address, metadataURI);
      await nft.connect(alice).transferFrom(alice.address, bob.address, 1);
      expect(await nft.ownerOf(1)).to.equal(bob.address);
      // metadataURI survives the transfer
      expect(await nft.tokenURI(1)).to.equal(metadataURI);
    });

    it("reverts when a non-owner tries to transfer", async function () {
      await nft.mintAsset(alice.address, metadataURI);
      await expect(
        nft.connect(bob).transferFrom(alice.address, bob.address, 1)
      ).to.be.reverted;
    });
  });
});
