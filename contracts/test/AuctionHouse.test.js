const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("AuctionHouse Security & Lifecycle", function () {
  it("Placeholder — deploys AuctionHouse", async function () {
    const AuctionHouse = await ethers.getContractFactory("AuctionHouse");
    const auctionHouse = await AuctionHouse.deploy();
    await auctionHouse.waitForDeployment();
    expect(await auctionHouse.getAuctionCount()).to.equal(0);
  });

  // Pending: Add full tests for:
  // - 3-bidder lifecycle (Bob, Charlie, David)
  // - Front-running privacy check during COMMIT phase
  // - Tampered reveal rejection
  // - Non-revealer deposit slashing
  // - Zero-bid fallback returning AssetNFT to seller
  // - Reentrancy & double-withdraw protection
});

describe("AuctionHouse.createAuction", function () {
  const CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const PRICE = ethers.parseEther("1");
  const DEPOSIT = ethers.parseEther("0.1");
  const COMMIT = 3600;
  const REVEAL = 1800;

  async function deploy() {
    const [seller, other] = await ethers.getSigners();
    const house = await (await ethers.getContractFactory("AuctionHouse")).deploy();
    const nft = await (await ethers.getContractFactory("AssetNFT")).deploy();
    await nft.mintAsset(seller.address, `ipfs://${CID}`);
    await nft.mintAsset(seller.address, `ipfs://${CID}`);
    await nft.approve(await house.getAddress(), 1);
    return { house, nft, seller, other };
  }

  async function args(nft, overrides = {}) {
    const a = {
      nft: await nft.getAddress(),
      tokenId: 1,
      price: PRICE,
      deposit: DEPOSIT,
      commit: COMMIT,
      reveal: REVEAL,
      cid: CID,
      ...overrides,
    };
    return [a.nft, a.tokenId, a.price, a.deposit, a.commit, a.reveal, a.cid];
  }

  it("moves the NFT into escrow and stores every field", async function () {
    const { house, nft, seller } = await loadFixture(deploy);
    await house.createAuction(...(await args(nft)));
    const now = await time.latest();
    const a = await house.auctions(0);

    expect(await nft.ownerOf(1)).to.equal(await house.getAddress());
    expect(a.auctionId).to.equal(0);
    expect(a.seller).to.equal(seller.address);
    expect(a.nftAddress).to.equal(await nft.getAddress());
    expect(a.tokenId).to.equal(1);
    expect(a.metadataCID).to.equal(CID);
    expect(a.startingPrice).to.equal(PRICE);
    expect(a.minDeposit).to.equal(DEPOSIT);
    expect(a.commitDeadline).to.equal(now + COMMIT);
    expect(a.revealDeadline).to.equal(now + COMMIT + REVEAL);
    expect(a.highestBidder).to.equal(ethers.ZeroAddress);
    expect(a.highestBid).to.equal(0);
    expect(a.status).to.equal(0); // ACTIVE
    expect(await house.getPhase(0)).to.equal(0); // COMMIT
  });

  it("emits AuctionCreated with the exact values", async function () {
    const { house, nft, seller } = await loadFixture(deploy);
    const start = (await time.latest()) + 10;
    await time.setNextBlockTimestamp(start);
    await expect(house.createAuction(...(await args(nft))))
      .to.emit(house, "AuctionCreated")
      .withArgs(0, seller.address, await nft.getAddress(), 1, PRICE, start + COMMIT, start + COMMIT + REVEAL, CID);
  });

  it("returns and assigns unique ids", async function () {
    const { house, nft } = await loadFixture(deploy);
    expect(await house.createAuction.staticCall(...(await args(nft)))).to.equal(0);
    await house.createAuction(...(await args(nft)));
    await nft.approve(await house.getAddress(), 2);
    await house.createAuction(...(await args(nft, { tokenId: 2 })));
    expect(await house.getAuctionCount()).to.equal(2);
    expect((await house.auctions(1)).tokenId).to.equal(2);
  });

  it("accepts an operator approval", async function () {
    const { house, nft } = await loadFixture(deploy);
    await nft.setApprovalForAll(await house.getAddress(), true);
    await house.createAuction(...(await args(nft, { tokenId: 2 })));
    expect(await nft.ownerOf(2)).to.equal(await house.getAddress());
  });

  const invalid = [
    ["a zero NFT address", { nft: ethers.ZeroAddress }, "InvalidNFTContract"],
    ["a zero starting price", { price: 0 }, "ZeroStartingPrice"],
    ["a zero minimum deposit", { deposit: 0 }, "ZeroMinDeposit"],
    ["a zero commit duration", { commit: 0 }, "ZeroDuration"],
    ["a zero reveal duration", { reveal: 0 }, "ZeroDuration"],
    ["an empty CID", { cid: "" }, "EmptyMetadataCID"],
    ["a whitespace CID", { cid: " \t\r\n " }, "EmptyMetadataCID"],
  ];
  for (const [name, overrides, error] of invalid) {
    it(`rejects ${name}`, async function () {
      const { house, nft } = await loadFixture(deploy);
      await expect(house.createAuction(...(await args(nft, overrides)))).to.be.revertedWithCustomError(house, error);
      expect(await house.getAuctionCount()).to.equal(0);
    });
  }

  it("rejects an address without code", async function () {
    const { house, nft, other } = await loadFixture(deploy);
    await expect(house.createAuction(...(await args(nft, { nft: other.address })))).to.be.revertedWithCustomError(
      house,
      "InvalidNFTContract",
    );
  });

  it("rejects a caller who does not own the NFT", async function () {
    const { house, nft, other } = await loadFixture(deploy);
    await expect(house.connect(other).createAuction(...(await args(nft)))).to.be.revertedWithCustomError(
      house,
      "NotTokenOwner",
    );
  });

  it("rejects a token that does not exist", async function () {
    const { house, nft } = await loadFixture(deploy);
    await expect(house.createAuction(...(await args(nft, { tokenId: 99 })))).to.be.revertedWithCustomError(
      nft,
      "ERC721NonexistentToken",
    );
  });

  it("rejects an unapproved NFT and leaves no record", async function () {
    const { house, nft, seller } = await loadFixture(deploy);
    await expect(house.createAuction(...(await args(nft, { tokenId: 2 })))).to.be.revertedWithCustomError(
      nft,
      "ERC721InsufficientApproval",
    );
    expect(await nft.ownerOf(2)).to.equal(seller.address);
    expect(await house.getAuctionCount()).to.equal(0);
    expect((await house.auctions(0)).seller).to.equal(ethers.ZeroAddress);
  });

  it("rejects listing an escrowed NFT again", async function () {
    const { house, nft } = await loadFixture(deploy);
    await house.createAuction(...(await args(nft)));
    await expect(house.createAuction(...(await args(nft)))).to.be.revertedWithCustomError(house, "NotTokenOwner");
    expect(await house.getAuctionCount()).to.equal(1);
  });

  async function deployAdversarial() {
    const base = await deploy();
    const bad = await (await ethers.getContractFactory("AdversarialNFT")).deploy();
    await bad.mint(1);
    return { ...base, bad };
  }

  it("rejects an NFT that does not actually move", async function () {
    const { house, bad } = await loadFixture(deployAdversarial);
    await bad.setIgnoreTransfer(true);
    await expect(house.createAuction(...(await args(bad)))).to.be.revertedWithCustomError(house, "EscrowFailed");
    expect(await house.getAuctionCount()).to.equal(0);
  });

  it("blocks reentrancy from a malicious NFT", async function () {
    const { house, bad } = await loadFixture(deployAdversarial);
    await bad.setReentry(house.interface.encodeFunctionData("createAuction", await args(bad)));
    await expect(house.createAuction(...(await args(bad)))).to.be.revertedWithCustomError(
      house,
      "ReentrancyGuardReentrantCall",
    );
    expect(await house.getAuctionCount()).to.equal(0);
  });
});
