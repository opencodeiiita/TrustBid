const { expect } = require("chai");
const { ethers } = require("hardhat");

const STARTING_PRICE = ethers.parseEther("1");
const MIN_DEPOSIT = ethers.parseEther("0.1");
const COMMIT_DURATION = 3600; // 1 hour
const REVEAL_DURATION = 1800; // 30 minutes
const METADATA_CID = "ipfs://QmTrustBidCreateAuctionTestCID";

describe("AuctionHouse Security & Lifecycle", function () {
  it("Placeholder — deploys AuctionHouse", async function () {
    const AuctionHouse = await ethers.getContractFactory("AuctionHouse");
    const auctionHouse = await AuctionHouse.deploy();
    await auctionHouse.waitForDeployment();
    expect(await auctionHouse.getAuctionCount()).to.equal(0);
  });
});

describe("AuctionHouse.createAuction", function () {
  let auctionHouse, assetNFT, seller, buyer, stranger;
  let nftAddress;
  let tokenId;

  async function mintAndApprove(to, uri = METADATA_CID) {
    await assetNFT.mintAsset(to.address, uri);
    const minted = await assetNFT.nextTokenId ? null : null; // keep interface-free
    return minted;
  }

  beforeEach(async function () {
    [seller, buyer, stranger] = await ethers.getSigners();

    const AuctionHouse = await ethers.getContractFactory("AuctionHouse");
    auctionHouse = await AuctionHouse.deploy();
    await auctionHouse.waitForDeployment();

    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    assetNFT = await AssetNFT.deploy();
    await assetNFT.waitForDeployment();
    nftAddress = await assetNFT.getAddress();

    // Token 1 is minted to the seller and approved to the auction house.
    await assetNFT.connect(seller).mintAsset(seller.address, METADATA_CID);
    tokenId = 1;
    await assetNFT.connect(seller).approve(await auctionHouse.getAddress(), tokenId);
  });

  it("creates an auction with the correct state and returns the new id", async function () {
    const tx = await auctionHouse
      .connect(seller)
      .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID);
    await tx.wait();

    const auction = await auctionHouse.auctions(0);
    expect(auction.auctionId).to.equal(0n);
    expect(auction.seller).to.equal(seller.address);
    expect(auction.nftAddress).to.equal(nftAddress);
    expect(auction.tokenId).to.equal(BigInt(tokenId));
    expect(auction.metadataCID).to.equal(METADATA_CID);
    expect(auction.startingPrice).to.equal(STARTING_PRICE);
    expect(auction.minDeposit).to.equal(MIN_DEPOSIT);
    expect(auction.highestBidder).to.equal(ethers.ZeroAddress);
    expect(auction.highestBid).to.equal(0n);
    expect(auction.status).to.equal(0n); // AuctionStatus.ACTIVE
    expect(await auctionHouse.getAuctionCount()).to.equal(1n);
  });

  it("escrows the NFT in the auction house", async function () {
    await auctionHouse
      .connect(seller)
      .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID);

    expect(await assetNFT.ownerOf(tokenId)).to.equal(await auctionHouse.getAddress());
    expect(await assetNFT.ownerOf(tokenId)).to.not.equal(seller.address);
  });

  it("sets commit and reveal deadlines from the creation timestamp", async function () {
    const tx = await auctionHouse
      .connect(seller)
      .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID);
    const receipt = await tx.wait();
    const block = await ethers.provider.getBlock(receipt.blockNumber);

    const auction = await auctionHouse.auctions(0);
    const expectedCommit = BigInt(block.timestamp) + BigInt(COMMIT_DURATION);
    expect(auction.commitDeadline).to.equal(expectedCommit);
    expect(auction.revealDeadline).to.equal(expectedCommit + BigInt(REVEAL_DURATION));
  });

  it("emits AuctionCreated with the auction details", async function () {
    const tx = await auctionHouse
      .connect(seller)
      .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID);
    const receipt = await tx.wait();
    const block = await ethers.provider.getBlock(receipt.blockNumber);
    const expectedCommit = BigInt(block.timestamp) + BigInt(COMMIT_DURATION);

    await expect(tx)
      .to.emit(auctionHouse, "AuctionCreated")
      .withArgs(
        0n,
        seller.address,
        nftAddress,
        BigInt(tokenId),
        STARTING_PRICE,
        expectedCommit,
        expectedCommit + BigInt(REVEAL_DURATION),
        METADATA_CID
      );
  });

  it("reports the COMMIT phase immediately after creation", async function () {
    await auctionHouse
      .connect(seller)
      .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID);
    expect(await auctionHouse.getPhase(0)).to.equal(0n); // Phase.COMMIT
  });

  it("gives every auction a unique id and supports several listings", async function () {
    await auctionHouse
      .connect(seller)
      .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID);

    await assetNFT.connect(seller).mintAsset(seller.address, "ipfs://QmSecondAsset");
    await assetNFT.connect(seller).approve(await auctionHouse.getAddress(), 2);
    await auctionHouse
      .connect(seller)
      .createAuction(nftAddress, 2, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, "ipfs://QmSecondAsset");

    expect(await auctionHouse.getAuctionCount()).to.equal(2n);
    expect((await auctionHouse.auctions(0)).tokenId).to.equal(1n);
    expect((await auctionHouse.auctions(1)).tokenId).to.equal(2n);
  });

  it("accepts an operator approval for all tokens", async function () {
    await assetNFT.connect(seller).mintAsset(seller.address, "ipfs://QmOperatorApproved");
    await assetNFT.connect(seller).setApprovalForAll(await auctionHouse.getAddress(), true);
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, 2, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, "ipfs://QmOperatorApproved")
    ).to.not.be.reverted;
  });

  it("rejects a zero NFT address", async function () {
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(ethers.ZeroAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID)
    ).to.be.revertedWith("Invalid NFT address");
  });

  it("rejects an NFT address that is not a deployed contract", async function () {
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(stranger.address, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID)
    ).to.be.revertedWith("NFT address has no code");
  });

  it("rejects a zero starting price", async function () {
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, 0, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID)
    ).to.be.revertedWith("Starting price must be greater than zero");
  });

  it("rejects a zero minimum deposit", async function () {
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, STARTING_PRICE, 0, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID)
    ).to.be.revertedWith("Minimum deposit must be greater than zero");
  });

  it("rejects a zero commit duration", async function () {
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, 0, REVEAL_DURATION, METADATA_CID)
    ).to.be.revertedWith("Commit duration must be greater than zero");
  });

  it("rejects a zero reveal duration", async function () {
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, 0, METADATA_CID)
    ).to.be.revertedWith("Reveal duration must be greater than zero");
  });

  it("rejects an empty metadata CID", async function () {
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, "")
    ).to.be.revertedWith("Metadata CID is required");
  });

  it("rejects a whitespace-only metadata CID", async function () {
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, "   \t\n ")
    ).to.be.revertedWith("Metadata CID is required");
  });

  it("rejects a caller who does not own the token", async function () {
    await expect(
      auctionHouse
        .connect(buyer)
        .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID)
    ).to.be.revertedWith("Caller is not the token owner");
  });

  it("rejects a listing without an ERC-721 approval", async function () {
    await assetNFT.connect(seller).approve(ethers.ZeroAddress, tokenId);
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID)
    ).to.be.revertedWith("AuctionHouse is not approved to transfer the token");
  });

  it("rejects listing the same NFT twice", async function () {
    await auctionHouse
      .connect(seller)
      .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID);

    // The token now sits in escrow, so the seller is no longer its owner.
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID)
    ).to.be.revertedWith("Caller is not the token owner");
  });

  it("leaves no auction record behind when creation fails", async function () {
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, 0, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID)
    ).to.be.reverted;

    expect(await auctionHouse.getAuctionCount()).to.equal(0n);
    const auction = await auctionHouse.auctions(0);
    expect(auction.seller).to.equal(ethers.ZeroAddress);
    expect(auction.status).to.equal(0n); // default enum value, no stored auction
    expect(await assetNFT.ownerOf(tokenId)).to.equal(seller.address);
  });

  it("keeps the NFT with the seller when the approval is missing", async function () {
    await assetNFT.connect(seller).approve(ethers.ZeroAddress, tokenId);
    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID)
    ).to.be.reverted;
    expect(await assetNFT.ownerOf(tokenId)).to.equal(seller.address);
  });
});
