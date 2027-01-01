const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

describe("AuctionHouse Security & Lifecycle", function () {
  const START = ethers.parseEther("1");
  const DEPOSIT = ethers.parseEther("0.2");
  const COMMIT = 3600n;
  const REVEAL = 1800n;
  const CID = "ipfs://auction-metadata-test";

  async function fixture() {
    const [seller, other] = await ethers.getSigners();
    const nft = await ethers.deployContract("AssetNFT");
    const house = await ethers.deployContract("AuctionHouse");
    await Promise.all([nft.waitForDeployment(), house.waitForDeployment()]);
    const nftAddress = await nft.getAddress();
    const houseAddress = await house.getAddress();
    await nft.connect(other).mintAsset(seller.address, "ipfs://test-asset");
    await nft.connect(seller).mintAsset(seller.address, "ipfs://second-asset");

    const args = [nftAddress, 1n, START, DEPOSIT, COMMIT, REVEAL, CID];
    const create = (overrides = [], signer = seller) => {
      const values = [...args];
      for (const [index, value] of overrides) values[index] = value;
      return house.connect(signer).createAuction(...values);
    };

    return { seller, other, nft, house, nftAddress, houseAddress, create };
  }

  async function approvedFixture() {
    const f = await fixture();
    await f.nft.connect(f.seller).approve(f.houseAddress, 1n);
    return f;
  }

  it("deploys with zero auctions", async function () {
    const { house } = await loadFixture(fixture);
    expect(await house.getAuctionCount()).to.equal(0n);
    await expect(house.getPhase(0n)).to.be.revertedWith("Auction does not exist");
  });

  it("escrows an approved NFT and records every auction field and the event", async function () {
    const f = await loadFixture(approvedFixture);
    const { seller, nft, house, nftAddress, houseAddress, create } = f;
    const tx = await create();
    const receipt = await tx.wait();
    const block = await ethers.provider.getBlock(receipt.blockNumber);
    const commitDeadline = BigInt(block.timestamp) + COMMIT;
    const revealDeadline = commitDeadline + REVEAL;
    await expect(tx).to.emit(house, "AuctionCreated").withArgs(
      0n, seller.address, nftAddress, 1n, START, commitDeadline, revealDeadline, CID
    );
    const a = await house.auctions(0n);
    expect(a.auctionId).to.equal(0n);
    expect(a.seller).to.equal(seller.address);
    expect(a.nftAddress).to.equal(nftAddress);
    expect(a.tokenId).to.equal(1n);
    expect(a.metadataCID).to.equal(CID);
    expect(a.startingPrice).to.equal(START);
    expect(a.minDeposit).to.equal(DEPOSIT);
    expect(a.commitDeadline).to.equal(commitDeadline);
    expect(a.revealDeadline).to.equal(revealDeadline);
    expect(a.highestBidder).to.equal(ethers.ZeroAddress);
    expect(a.highestBid).to.equal(0n);
    expect(a.status).to.equal(0n);
    expect(await nft.ownerOf(1n)).to.equal(houseAddress);
    expect(await nft.getApproved(1n)).to.equal(ethers.ZeroAddress);
    expect(await house.getAuctionCount()).to.equal(1n);
    expect(await house.nextAuctionId()).to.equal(1n);
    expect(await house.getPhase(0n)).to.equal(0n);
  });

  it("respects exact commit and reveal deadline boundaries", async function () {
    const { house, create } = await loadFixture(approvedFixture);
    await create();
    const { commitDeadline, revealDeadline } = await house.auctions(0n);
    await time.increaseTo(commitDeadline - 1n);
    expect(await house.getPhase(0n)).to.equal(0n);
    await time.increaseTo(commitDeadline);
    expect(await house.getPhase(0n)).to.equal(1n);
    await time.increaseTo(revealDeadline - 1n);
    expect(await house.getPhase(0n)).to.equal(1n);
    await time.increaseTo(revealDeadline);
    expect(await house.getPhase(0n)).to.equal(2n);
  });

  it("accepts operator approval and remains permissionless for multiple sellers", async function () {
    const { seller, other, nft, house, houseAddress, create } = await loadFixture(fixture);
    await nft.connect(seller).setApprovalForAll(houseAddress, true);
    await create();
    await nft.connect(seller).transferFrom(seller.address, other.address, 2n);
    await nft.connect(other).approve(houseAddress, 2n);
    await create([[1, 2n]], other);
    expect(await house.nextAuctionId()).to.equal(2n);
    expect((await house.auctions(0n)).seller).to.equal(seller.address);
    expect((await house.auctions(1n)).seller).to.equal(other.address);
    expect((await house.auctions(1n)).auctionId).to.equal(1n);
    expect(await nft.ownerOf(1n)).to.equal(houseAddress);
    expect(await nft.ownerOf(2n)).to.equal(houseAddress);
  });

  it("allows identical token IDs from distinct NFT collections", async function () {
    const { seller, nft, house, houseAddress, create } = await loadFixture(approvedFixture);
    const second = await ethers.deployContract("AssetNFT");
    await second.waitForDeployment();
    await second.mintAsset(seller.address, "ipfs://different-asset");
    await second.approve(houseAddress, 1n);
    await create();
    await create([[0, await second.getAddress()]]);
    expect(await house.nextAuctionId()).to.equal(2n);
    expect(await nft.ownerOf(1n)).to.equal(houseAddress);
    expect(await second.ownerOf(1n)).to.equal(houseAddress);
  });

  it("rejects a duplicate listing without consuming an ID", async function () {
    const { house, nft, houseAddress, create } = await loadFixture(approvedFixture);
    await create();
    await expect(create()).to.be.revertedWithCustomError(house, "NotTokenOwner");
    expect(await house.getAuctionCount()).to.equal(1n);
    expect(await nft.ownerOf(1n)).to.equal(houseAddress);
  });

  it("rejects non-owners even if they are approved for the NFT", async function () {
    const { seller, other, nft, house, create } = await loadFixture(fixture);
    await nft.connect(seller).approve(other.address, 1n);
    await expect(create([], other)).to.be.revertedWithCustomError(house, "NotTokenOwner");
    expect(await house.getAuctionCount()).to.equal(0n);
  });

  it("rejects transfers without auction house approval or with revoked approval", async function () {
    const { seller, nft, house, houseAddress, create } = await loadFixture(fixture);
    await expect(create()).to.be.revertedWithCustomError(house, "NFTNotApproved");
    await nft.connect(seller).approve(houseAddress, 1n);
    await nft.connect(seller).approve(ethers.ZeroAddress, 1n);
    await expect(create()).to.be.revertedWithCustomError(house, "NFTNotApproved");
    expect(await nft.ownerOf(1n)).to.equal(seller.address);
    expect(await house.getAuctionCount()).to.equal(0n);
  });

  it("rejects zero addresses, EOAs, and non-ERC721 contracts", async function () {
    const { seller, house, houseAddress, create } = await loadFixture(approvedFixture);
    await expect(create([[0, ethers.ZeroAddress]])).to.be.revertedWithCustomError(house, "InvalidNFTAddress");
    await expect(create([[0, seller.address]])).to.be.revertedWithCustomError(house, "InvalidNFTAddress");
    await expect(create([[0, houseAddress]])).to.be.reverted;
    expect(await house.getAuctionCount()).to.equal(0n);
  });

  it("rejects a nonexistent token without changing state", async function () {
    const { nft, house, create } = await loadFixture(approvedFixture);
    await expect(create([[1, 999n]])).to.be.revertedWithCustomError(nft, "ERC721NonexistentToken").withArgs(999n);
    expect(await house.getAuctionCount()).to.equal(0n);
  });

  for (const [name, field, error] of [
    ["zero starting price", 2, "InvalidAuctionPrice"],
    ["zero minimum deposit", 3, "InvalidAuctionPrice"],
    ["zero commit duration", 4, "InvalidAuctionDuration"],
    ["zero reveal duration", 5, "InvalidAuctionDuration"],
  ]) {
    it("rejects " + name, async function () {
      const { seller, nft, house, create } = await loadFixture(approvedFixture);
      await expect(create([[field, 0n]])).to.be.revertedWithCustomError(house, error);
      expect(await house.getAuctionCount()).to.equal(0n);
      expect(await nft.ownerOf(1n)).to.equal(seller.address);
    });
  }

  for (const cid of ["", " ", "\t\r\n\v\f"]) {
    it("rejects empty or whitespace-only metadata " + JSON.stringify(cid), async function () {
      const { house, create } = await loadFixture(approvedFixture);
      await expect(create([[6, cid]])).to.be.revertedWithCustomError(house, "EmptyMetadataCID");
      expect(await house.getAuctionCount()).to.equal(0n);
    });
  }

  it("rejects deadline overflow without moving the NFT", async function () {
    const { seller, nft, house, create } = await loadFixture(approvedFixture);
    await expect(create([[4, ethers.MaxUint256]])).to.be.revertedWithPanic(0x11);
    await expect(create([[5, ethers.MaxUint256]])).to.be.revertedWithPanic(0x11);
    expect(await nft.ownerOf(1n)).to.equal(seller.address);
    expect(await house.getAuctionCount()).to.equal(0n);
  });

  it("rejects a token whose transferFrom returns without transferring custody", async function () {
    const { seller, house, houseAddress, create } = await loadFixture(fixture);
    const mock = await ethers.deployContract("NoOpTransferNFT");
    await mock.waitForDeployment();
    await mock.mint(seller.address);
    await mock.approve(houseAddress, 1n);
    await expect(create([[0, await mock.getAddress()]])).to.be.revertedWithCustomError(house, "NFTNotEscrowed");
    expect(await mock.ownerOf(1n)).to.equal(seller.address);
    expect(await house.getAuctionCount()).to.equal(0n);
    expect((await house.auctions(0n)).seller).to.equal(ethers.ZeroAddress);
  });

  it("blocks malicious reentry from transferFrom while completing the original auction", async function () {
    const { seller, house, houseAddress, create } = await loadFixture(fixture);
    const mock = await ethers.deployContract("ReenteringNFT");
    await mock.waitForDeployment();
    await mock.mint(seller.address);
    await mock.approve(houseAddress, 1n);
    await create([[0, await mock.getAddress()]]);
    expect(await mock.reentryFailure()).to.equal(ethers.id("ReentrancyGuardReentrantCall()").slice(0, 10));
    expect(await mock.ownerOf(1n)).to.equal(houseAddress);
    expect(await house.getAuctionCount()).to.equal(1n);
  });
});
