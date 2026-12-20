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

  it("initializes collection metadata, zero supply, and ERC-721 / ERC-165 interfaces", async function () {
    const { nft } = await deployAssetNFTFixture();

    expect(await nft.name()).to.equal("TrustBid Asset");
    expect(await nft.symbol()).to.equal("TBID");
    expect(await nft.totalMinted()).to.equal(0n);
    expect(await nft.supportsInterface("0x80ac58cd")).to.equal(true); // ERC-721
    expect(await nft.supportsInterface("0x5b5e139f")).to.equal(true); // ERC-721Metadata
    expect(await nft.supportsInterface("0x01ffc9a7")).to.equal(true); // ERC-165
  });

  it("mints an AssetNFT with IPFS metadataURI and emits AssetMinted", async function () {
    const { nft, seller } = await deployAssetNFTFixture();
    const uri = "ipfs://QmExampleWatchMetadataCID";

    await expect(nft.connect(seller).mintAsset(seller.address, uri))
      .to.emit(nft, "AssetMinted")
      .withArgs(1n, seller.address, uri);

    expect(await nft.ownerOf(1n)).to.equal(seller.address);
    expect(await nft.balanceOf(seller.address)).to.equal(1n);
    expect(await nft.tokenURI(1n)).to.equal(uri);
    expect(await nft.totalMinted()).to.equal(1n);
  });

  it("assigns strictly sequential unique token IDs across multiple mints", async function () {
    const { nft, seller, buyer } = await deployAssetNFTFixture();

    await nft.connect(seller).mintAsset(seller.address, "ipfs://QmWatch1");
    await nft.connect(buyer).mintAsset(buyer.address, "ipfs://QmCar2");
    await nft.connect(seller).mintAsset(buyer.address, "ipfs://QmArt3");

    expect(await nft.totalMinted()).to.equal(3n);
    expect(await nft.ownerOf(1n)).to.equal(seller.address);
    expect(await nft.ownerOf(2n)).to.equal(buyer.address);
    expect(await nft.ownerOf(3n)).to.equal(buyer.address);
    expect(await nft.tokenURI(1n)).to.equal("ipfs://QmWatch1");
    expect(await nft.tokenURI(2n)).to.equal("ipfs://QmCar2");
    expect(await nft.tokenURI(3n)).to.equal("ipfs://QmArt3");
  });

  it("allows any non-owner user to mint without administrator approval", async function () {
    const { nft, deployer, thirdParty, buyer } = await deployAssetNFTFixture();

    expect(await nft.owner()).to.equal(deployer.address);
    await expect(nft.connect(thirdParty).mintAsset(buyer.address, "ipfs://QmOpenMint"))
      .to.emit(nft, "AssetMinted")
      .withArgs(1n, buyer.address, "ipfs://QmOpenMint");

    expect(await nft.ownerOf(1n)).to.equal(buyer.address);
  });

  it("reverts with InvalidRecipient when recipient is the zero address", async function () {
    const { nft, seller } = await deployAssetNFTFixture();

    await expect(
      nft.connect(seller).mintAsset(ethers.ZeroAddress, "ipfs://QmValidURI")
    ).to.be.revertedWithCustomError(nft, "InvalidRecipient");

    expect(await nft.totalMinted()).to.equal(0n);
  });

  it("reverts with EmptyMetadataURI for empty or whitespace-only metadata URIs", async function () {
    const { nft, seller } = await deployAssetNFTFixture();

    for (const badUri of ["", "   ", "\t\n\r"]) {
      await expect(
        nft.connect(seller).mintAsset(seller.address, badUri)
      ).to.be.revertedWithCustomError(nft, "EmptyMetadataURI");
    }

    expect(await nft.totalMinted()).to.equal(0n);
  });

  it("supports standard ERC-721 transfers while preserving tokenURI and rejects nonexistent tokens", async function () {
    const { nft, seller, buyer } = await deployAssetNFTFixture();
    const uri = "ipfs://QmCollectibleCID";

    await nft.connect(seller).mintAsset(seller.address, uri);
    await nft.connect(seller).transferFrom(seller.address, buyer.address, 1n);

    expect(await nft.ownerOf(1n)).to.equal(buyer.address);
    expect(await nft.balanceOf(seller.address)).to.equal(0n);
    expect(await nft.balanceOf(buyer.address)).to.equal(1n);
    expect(await nft.tokenURI(1n)).to.equal(uri);

    await expect(nft.tokenURI(999n))
      .to.be.revertedWithCustomError(nft, "ERC721NonexistentToken")
      .withArgs(999n);
  });
});
