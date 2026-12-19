const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AssetNFT", function () {
  it("Mints an AssetNFT with IPFS metadataURI", async function () {
    const [seller] = await ethers.getSigners();
    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();

    await expect(nft.mintAsset(seller.address, "ipfs://QmExampleCID"))
      .to.emit(nft, "AssetMinted")
      .withArgs(1, seller.address, "ipfs://QmExampleCID");

    expect(await nft.ownerOf(1)).to.equal(seller.address);
    expect(await nft.tokenURI(1)).to.equal("ipfs://QmExampleCID");
  });

  it("assigns unique token IDs to multiple NFTs", async function () {
    const [seller, buyer] = await ethers.getSigners();

    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();

    await nft.mintAsset(seller.address, "ipfs://asset1");
    await nft.mintAsset(buyer.address, "ipfs://asset2");

    expect(await nft.ownerOf(1)).to.equal(seller.address);
    expect(await nft.ownerOf(2)).to.equal(buyer.address);
  });

  it("rejects a zero recipient address", async function () {
    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();

    await expect(
      nft.mintAsset(ethers.ZeroAddress, "ipfs://asset1")
    ).to.be.revertedWith("Invalid recipient");
  });

  it("rejects an empty metadata URI", async function () {
    const [seller] = await ethers.getSigners();

    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();

    await expect(
      nft.mintAsset(seller.address, "")
    ).to.be.revertedWith("Empty metadata URI");
  });

  it("allows different users to mint without admin permission", async function () {
    const [, user1, user2] = await ethers.getSigners();

    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();

    await nft.connect(user1).mintAsset(user1.address, "ipfs://asset1");
    await nft.connect(user2).mintAsset(user2.address, "ipfs://asset2");

    expect(await nft.ownerOf(1)).to.equal(user1.address);
    expect(await nft.ownerOf(2)).to.equal(user2.address);
  });
});
