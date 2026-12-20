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
  it("Assigns unique sequential token IDs", async function () {
  const [seller, buyer] = await ethers.getSigners();

  const AssetNFT = await ethers.getContractFactory("AssetNFT");
  const nft = await AssetNFT.deploy();
  await nft.waitForDeployment();

  await nft.mintAsset(seller.address, "ipfs://Asset1");
  await nft.mintAsset(buyer.address, "ipfs://Asset2");

  expect(await nft.ownerOf(1)).to.equal(seller.address);
  expect(await nft.ownerOf(2)).to.equal(buyer.address);

  expect(await nft.tokenURI(1)).to.equal("ipfs://Asset1");
  expect(await nft.tokenURI(2)).to.equal("ipfs://Asset2");
});
it("Rejects minting to the zero address", async function () {
  const AssetNFT = await ethers.getContractFactory("AssetNFT");
  const nft = await AssetNFT.deploy();
  await nft.waitForDeployment();

  await expect(
    nft.mintAsset(ethers.ZeroAddress, "ipfs://Asset1")
  ).to.be.revertedWith("Invalid recipient");
});
it("Rejects empty metadata URI", async function () {
  const [seller] = await ethers.getSigners();

  const AssetNFT = await ethers.getContractFactory("AssetNFT");
  const nft = await AssetNFT.deploy();
  await nft.waitForDeployment();

  await expect(
    nft.mintAsset(seller.address, "")
  ).to.be.revertedWith("Empty metadataURI");
});
it("Does not consume a token ID after a failed mint", async function () {
  const [seller] = await ethers.getSigners();
  const AssetNFT = await ethers.getContractFactory("AssetNFT");
  const nft = await AssetNFT.deploy();
  await nft.waitForDeployment();

  await expect(
    nft.mintAsset(seller.address, "")
  ).to.be.revertedWith("Empty metadataURI");

  await nft.mintAsset(seller.address, "ipfs://Asset1");

  expect(await nft.ownerOf(1)).to.equal(seller.address);
});
it("Transfers NFT ownership and preserves metadata", async function () {
  const [seller, buyer] = await ethers.getSigners();
  const AssetNFT = await ethers.getContractFactory("AssetNFT");
  const nft = await AssetNFT.deploy();
  await nft.waitForDeployment();

  await nft.mintAsset(seller.address, "ipfs://Asset1");

  await nft.transferFrom(seller.address, buyer.address, 1);

  expect(await nft.ownerOf(1)).to.equal(buyer.address);
  expect(await nft.tokenURI(1)).to.equal("ipfs://Asset1");
});
it("Rejects unauthorized NFT transfers", async function () {
  const [seller, buyer] = await ethers.getSigners();
  const AssetNFT = await ethers.getContractFactory("AssetNFT");
  const nft = await AssetNFT.deploy();
  await nft.waitForDeployment();

  await nft.mintAsset(seller.address, "ipfs://Asset1");

  await expect(
    nft.connect(buyer).transferFrom(seller.address, buyer.address, 1)
  ).to.be.reverted;

  expect(await nft.ownerOf(1)).to.equal(seller.address);
});
it("Allows a non-owner to mint an NFT", async function () {
  const [owner, user] = await ethers.getSigners();

  const AssetNFT = await ethers.getContractFactory("AssetNFT");
  const nft = await AssetNFT.deploy();
  await nft.waitForDeployment();

  expect(await nft.owner()).to.equal(owner.address);

  await expect(
    nft.connect(user).mintAsset(user.address, "ipfs://UserAsset")
  ).to.emit(nft, "AssetMinted")
    .withArgs(1, user.address, "ipfs://UserAsset");

  expect(await nft.ownerOf(1)).to.equal(user.address);
});
});
