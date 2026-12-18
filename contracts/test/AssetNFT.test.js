const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AssetNFT", function () {
  async function deployAssetNFTFixture() {
    const [deployer, seller, buyer, thirdParty] = await ethers.getSigners();
    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();
    return { nft, deployer, seller, buyer, thirdParty };
  }

  describe("Deployment & ERC-721 Standard Compliance", function () {
    it("Sets collection name, symbol, and initial totalMinted to 0", async function () {
      const { nft } = await deployAssetNFTFixture();
      expect(await nft.name()).to.equal("TrustBid Asset");
      expect(await nft.symbol()).to.equal("TBID");
      expect(await nft.totalMinted()).to.equal(0);
    });

    it("Supports ERC-165, ERC-721, ERC-721Metadata, and ERC-4906 interfaces", async function () {
      const { nft } = await deployAssetNFTFixture();
      expect(await nft.supportsInterface("0x01ffc9a7")).to.equal(true); // IERC165
      expect(await nft.supportsInterface("0x80ac58cd")).to.equal(true); // IERC721
      expect(await nft.supportsInterface("0x5b5e139f")).to.equal(true); // IERC721Metadata
      expect(await nft.supportsInterface("0x49064906")).to.equal(true); // IERC4906
      expect(await nft.supportsInterface("0xffffffff")).to.equal(false);
    });
  });

  describe("Minting, Ownership & Metadata URI Storage", function () {
    it("Mints an AssetNFT with IPFS metadataURI, assigns ownership, and emits AssetMinted + Transfer", async function () {
      const { nft, seller } = await deployAssetNFTFixture();
      const uri = "ipfs://QmVintageWatchMetadataCID001";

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

    it("Allows any user to mint without administrator approval and mint to another recipient", async function () {
      const { nft, seller, buyer, thirdParty } = await deployAssetNFTFixture();
      const uri1 = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      const uri2 = "ipfs://QmClassicCarProvenanceCID002";

      await expect(nft.connect(buyer).mintAsset(buyer.address, uri1))
        .to.emit(nft, "AssetMinted")
        .withArgs(1, buyer.address, uri1);

      await expect(nft.connect(thirdParty).mintAsset(seller.address, uri2))
        .to.emit(nft, "AssetMinted")
        .withArgs(2, seller.address, uri2);

      expect(await nft.ownerOf(1)).to.equal(buyer.address);
      expect(await nft.ownerOf(2)).to.equal(seller.address);
      expect(await nft.tokenURI(1)).to.equal(uri1);
      expect(await nft.tokenURI(2)).to.equal(uri2);
      expect(await nft.totalMinted()).to.equal(2);
    });

    it("Assigns strictly unique sequential token IDs across multiple mints", async function () {
      const { nft, seller, buyer } = await deployAssetNFTFixture();

      for (let i = 1; i <= 5; i++) {
        const recipient = i % 2 === 0 ? buyer.address : seller.address;
        const uri = `ipfs://QmAssetCID_${i}`;
        const returnedId = await nft.connect(seller).mintAsset.staticCall(recipient, uri);
        expect(returnedId).to.equal(i);

        await nft.connect(seller).mintAsset(recipient, uri);
        expect(await nft.ownerOf(i)).to.equal(recipient);
        expect(await nft.tokenURI(i)).to.equal(uri);
      }

      expect(await nft.totalMinted()).to.equal(5);
      expect(await nft.balanceOf(seller.address)).to.equal(3);
      expect(await nft.balanceOf(buyer.address)).to.equal(2);
    });

    it("Preserves tokenURI across ERC-721 approvals and transfers", async function () {
      const { nft, seller, buyer } = await deployAssetNFTFixture();
      const uri = "ipfs://QmEscrowTransferCID";

      await nft.connect(seller).mintAsset(seller.address, uri);
      await nft.connect(seller).approve(buyer.address, 1);
      await nft.connect(buyer).transferFrom(seller.address, buyer.address, 1);

      expect(await nft.ownerOf(1)).to.equal(buyer.address);
      expect(await nft.tokenURI(1)).to.equal(uri);
    });
  });

  describe("Input Validation & Edge Cases", function () {
    it("Reverts with ZeroAddressRecipient when minting to address(0)", async function () {
      const { nft, seller } = await deployAssetNFTFixture();

      await expect(
        nft.connect(seller).mintAsset(ethers.ZeroAddress, "ipfs://QmValidCID")
      ).to.be.revertedWithCustomError(nft, "ZeroAddressRecipient");

      expect(await nft.totalMinted()).to.equal(0);
    });

    it("Reverts with EmptyMetadataURI when metadataURI is empty or whitespace-only", async function () {
      const { nft, seller } = await deployAssetNFTFixture();

      await expect(
        nft.connect(seller).mintAsset(seller.address, "")
      ).to.be.revertedWithCustomError(nft, "EmptyMetadataURI");

      await expect(
        nft.connect(seller).mintAsset(seller.address, "   \t\n ")
      ).to.be.revertedWithCustomError(nft, "EmptyMetadataURI");

      expect(await nft.totalMinted()).to.equal(0);
    });

    it("Reverts when querying ownerOf or tokenURI for a non-existent token ID", async function () {
      const { nft } = await deployAssetNFTFixture();

      await expect(nft.ownerOf(999))
        .to.be.revertedWithCustomError(nft, "ERC721NonexistentToken")
        .withArgs(999);

      await expect(nft.tokenURI(999))
        .to.be.revertedWithCustomError(nft, "ERC721NonexistentToken")
        .withArgs(999);
    });

    it("Reverts with ERC721InvalidReceiver when safe-minting to a non-receiver contract", async function () {
      const { nft, seller } = await deployAssetNFTFixture();
      const AuctionHouse = await ethers.getContractFactory("AuctionHouse");
      const nonReceiver = await AuctionHouse.deploy();
      await nonReceiver.waitForDeployment();
      const nonReceiverAddr = await nonReceiver.getAddress();

      await expect(
        nft.connect(seller).mintAsset(nonReceiverAddr, "ipfs://QmNonReceiverCID")
      )
        .to.be.revertedWithCustomError(nft, "ERC721InvalidReceiver")
        .withArgs(nonReceiverAddr);

      expect(await nft.totalMinted()).to.equal(0);
    });
  });
});
