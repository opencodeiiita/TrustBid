const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AssetNFT", function () {
  async function deployFixture() {
    const [deployer, seller, bidder] = await ethers.getSigners();
    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();
    return { nft, deployer, seller, bidder };
  }

  it("sets the expected token name, symbol, and initial supply", async function () {
    const { nft } = await deployFixture();
    expect(await nft.name()).to.equal("TrustBid Asset");
    expect(await nft.symbol()).to.equal("TBID");
    expect(await nft.totalMinted()).to.equal(0n);
  });

  it("allows any user to mint without owner-only permissions and emits AssetMinted", async function () {
    const { nft, seller, bidder } = await deployFixture();
    const uri1 = "ipfs://QmWatchMetadataCID1";
    const uri2 = "ipfs://QmCarMetadataCID2";

    await expect(nft.connect(seller).mintAsset(seller.address, uri1))
      .to.emit(nft, "AssetMinted")
      .withArgs(1n, seller.address, uri1);

    await expect(nft.connect(bidder).mintAsset(bidder.address, uri2))
      .to.emit(nft, "AssetMinted")
      .withArgs(2n, bidder.address, uri2);

    expect(await nft.totalMinted()).to.equal(2n);
    expect(await nft.ownerOf(1n)).to.equal(seller.address);
    expect(await nft.ownerOf(2n)).to.equal(bidder.address);
    expect(await nft.balanceOf(seller.address)).to.equal(1n);
    expect(await nft.tokenURI(1n)).to.equal(uri1);
    expect(await nft.tokenURI(2n)).to.equal(uri2);
  });

  it("assigns unique sequential token IDs even when minting to the same recipient", async function () {
    const { nft, seller } = await deployFixture();

    await nft.connect(seller).mintAsset(seller.address, "ipfs://QmFirst");
    await nft.connect(seller).mintAsset(seller.address, "ipfs://QmSecond");

    expect(await nft.balanceOf(seller.address)).to.equal(2n);
    expect(await nft.ownerOf(1n)).to.equal(seller.address);
    expect(await nft.ownerOf(2n)).to.equal(seller.address);
    expect(await nft.tokenURI(1n)).to.equal("ipfs://QmFirst");
    expect(await nft.tokenURI(2n)).to.equal("ipfs://QmSecond");
  });

  it("reverts when recipient is the zero address", async function () {
    const { nft, seller } = await deployFixture();

    await expect(
      nft.connect(seller).mintAsset(ethers.ZeroAddress, "ipfs://QmValidURI")
    ).to.be.revertedWithCustomError(nft, "ZeroAddressRecipient");
  });

  it("reverts when metadataURI is empty", async function () {
    const { nft, seller } = await deployFixture();

    await expect(
      nft.connect(seller).mintAsset(seller.address, "")
    ).to.be.revertedWithCustomError(nft, "EmptyMetadataURI");
  });

  it("reverts tokenURI queries for nonexistent token IDs", async function () {
    const { nft } = await deployFixture();

    await expect(nft.tokenURI(999n)).to.be.revertedWithCustomError(
      nft,
      "ERC721NonexistentToken"
    );
  });

  it("supports standard ERC-721 transfers and interface checks", async function () {
    const { nft, seller, bidder } = await deployFixture();
    await nft.connect(seller).mintAsset(seller.address, "ipfs://QmTransferable");

    await nft.connect(seller).transferFrom(seller.address, bidder.address, 1n);
    expect(await nft.ownerOf(1n)).to.equal(bidder.address);
    expect(await nft.balanceOf(seller.address)).to.equal(0n);
    expect(await nft.balanceOf(bidder.address)).to.equal(1n);

    // ERC-721 (0x80ac58cd) and ERC-721Metadata (0x5b5e139f)
    expect(await nft.supportsInterface("0x80ac58cd")).to.equal(true);
    expect(await nft.supportsInterface("0x5b5e139f")).to.equal(true);
  });
});
