const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AssetNFT", function () {
  let nft;
  let seller;
  let buyer;
  const uri = "ipfs://QmExampleCID";

  beforeEach(async function () {
    [seller, buyer] = await ethers.getSigners();
    const factory = await ethers.getContractFactory("AssetNFT");
    nft = await factory.deploy();
    await nft.waitForDeployment();
  });

  it("mints to the recipient and emits the metadata URI", async function () {
    await expect(nft.mintAsset(seller.address, uri))
      .to.emit(nft, "AssetMinted")
      .withArgs(1, seller.address, uri);

    expect(await nft.ownerOf(1)).to.equal(seller.address);
    expect(await nft.tokenURI(1)).to.equal(uri);
  });

  it("allows a non-owner to mint distinct tokens for another address", async function () {
    await nft.connect(buyer).mintAsset(seller.address, uri);
    await nft.connect(buyer).mintAsset(buyer.address, "ipfs://QmSecondCID");

    expect(await nft.ownerOf(1)).to.equal(seller.address);
    expect(await nft.ownerOf(2)).to.equal(buyer.address);
    expect(await nft.tokenURI(2)).to.equal("ipfs://QmSecondCID");
  });

  it("rejects a zero recipient without consuming an ID", async function () {
    await expect(nft.mintAsset(ethers.ZeroAddress, uri))
      .to.be.revertedWith("Invalid recipient");
    await expect(nft.mintAsset(seller.address, uri))
      .to.emit(nft, "AssetMinted")
      .withArgs(1, seller.address, uri);
  });

  it("rejects empty metadata", async function () {
    await expect(nft.mintAsset(seller.address, ""))
      .to.be.revertedWith("Empty metadataURI");
  });
});
