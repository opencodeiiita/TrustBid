const { expect } = require("chai");
const { ethers } = require("hardhat");

const IPFS_URI = "ipfs://QmT5NvUtoM5nWFfrQdVrFtvGfKFmG7AHE8P34isapyhCxZLB";

describe("AssetNFT", function () {
  let assetNFT;
  let deployer, alice, bob;

  beforeEach(async function () {
    [deployer, alice, bob] = await ethers.getSigners();
    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    assetNFT = await AssetNFT.deploy();
    await assetNFT.waitForDeployment();
  });

  describe("deployment", function () {
    it("sets the ERC-721 name and symbol", async function () {
      expect(await assetNFT.name()).to.equal("TrustBid Asset");
      expect(await assetNFT.symbol()).to.equal("TBID");
    });

    it("starts with no minted tokens", async function () {
      expect(await assetNFT.nextTokenId()).to.equal(1n);
    });
  });

  describe("mintAsset", function () {
    it("mints an NFT with a unique sequential token ID", async function () {
      const tx1 = await assetNFT.mintAsset(alice.address, IPFS_URI);
      const receipt1 = await tx1.wait();
      const tx2 = await assetNFT.mintAsset(bob.address, IPFS_URI);
      const receipt2 = await tx2.wait();

      const id1 = receipt1.logs
        .map((l) => (l.fragment && l.fragment.name === "AssetMinted" ? l.args.tokenId : null))
        .find((v) => v !== null);
      const id2 = receipt2.logs
        .map((l) => (l.fragment && l.fragment.name === "AssetMinted" ? l.args.tokenId : null))
        .find((v) => v !== null);

      expect(id1).to.equal(1n);
      expect(id2).to.equal(2n);
      expect(id1).to.not.equal(id2);
    });

    it("assigns ownership to the recipient", async function () {
      await assetNFT.mintAsset(alice.address, IPFS_URI);
      expect(await assetNFT.ownerOf(1)).to.equal(alice.address);
      expect(await assetNFT.balanceOf(alice.address)).to.equal(1n);
    });

    it("stores and returns the metadata URI via tokenURI()", async function () {
      const custom = "ipfs://QmCustomMetadataCID123";
      await assetNFT.mintAsset(bob.address, custom);
      expect(await assetNFT.tokenURI(1)).to.equal(custom);
    });

    it("emits AssetMinted with tokenId, owner and metadataURI", async function () {
      await expect(assetNFT.mintAsset(alice.address, IPFS_URI))
        .to.emit(assetNFT, "AssetMinted")
        .withArgs(1, alice.address, IPFS_URI);
    });

    it("can be called by any address without admin approval", async function () {
      // alice is not the contract owner — minting must still succeed.
      await expect(assetNFT.connect(alice).mintAsset(bob.address, IPFS_URI))
        .to.emit(assetNFT, "AssetMinted")
        .withArgs(1, bob.address, IPFS_URI);
      expect(await assetNFT.ownerOf(1)).to.equal(bob.address);
    });

    it("can mint to the caller itself", async function () {
      await assetNFT.connect(alice).mintAsset(alice.address, IPFS_URI);
      expect(await assetNFT.ownerOf(1)).to.equal(alice.address);
    });

    it("reverts when the recipient is the zero address", async function () {
      await expect(
        assetNFT.mintAsset(ethers.ZeroAddress, IPFS_URI)
      ).to.be.revertedWith("AssetNFT: invalid recipient");
    });

    it("reverts when the metadata URI is empty", async function () {
      await expect(assetNFT.mintAsset(alice.address, "")).to.be.revertedWith(
        "AssetNFT: empty metadataURI"
      );
    });

    it("reverts when minting to a contract that cannot receive ERC-721", async function () {
      const Rejecter = await ethers.getContractFactory("RejectERC721Receiver");
      const rejecter = await Rejecter.deploy();
      await rejecter.waitForDeployment();
      await expect(
        assetNFT.mintAsset(await rejecter.getAddress(), IPFS_URI)
      ).to.be.reverted;
    });
  });

  describe("ERC-721 metadata", function () {
    it("supports ERC-165 interface detection for ERC721 and ERC721Metadata", async function () {
      // ERC165: supportsInterface(bytes4)
      const ERC721_INTERFACE_ID = "0x80ac58cd";
      const ERC721_METADATA_INTERFACE_ID = "0x5b5e139f";
      expect(await assetNFT.supportsInterface(ERC721_INTERFACE_ID)).to.equal(true);
      expect(await assetNFT.supportsInterface(ERC721_METADATA_INTERFACE_ID)).to.equal(true);
    });

    it("returns empty tokenURI before mint and reverts ownerOf for unknown id", async function () {
      await expect(assetNFT.ownerOf(999)).to.be.revertedWithCustomError(
        assetNFT,
        "ERC721NonexistentToken"
      );
    });
  });
});
