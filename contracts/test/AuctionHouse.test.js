const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("fs");
const path = require("path");

describe("AuctionHouse Security & Lifecycle", function () {
  const PRICE = ethers.parseEther("1");
  const DEPOSIT = ethers.parseEther("0.1");
  const COMMIT_DURATION = 3600n;
  const REVEAL_DURATION = 1800n;
  const CID = "ipfs://test-auction-metadata";

  async function deployFixture() {
    const [seller, other] = await ethers.getSigners();
    const house = await ethers.deployContract("AuctionHouse");
    const nft = await ethers.deployContract("AssetNFT");
    await Promise.all([house.waitForDeployment(), nft.waitForDeployment()]);
    await nft.mintAsset(seller.address, CID);
    const houseAddress = await house.getAddress();
    const nftAddress = await nft.getAddress();

    function create(overrides = {}, signer = seller) {
      const args = {
        nftAddress,
        tokenId: 1n,
        price: PRICE,
        deposit: DEPOSIT,
        commitDuration: COMMIT_DURATION,
        revealDuration: REVEAL_DURATION,
        metadata: CID,
        ...overrides,
      };
      return house.connect(signer).createAuction(
        args.nftAddress, args.tokenId, args.price, args.deposit,
        args.commitDuration, args.revealDuration, args.metadata
      );
    }

    async function approve() {
      await nft.connect(seller).approve(houseAddress, 1n);
    }

    return { house, nft, seller, other, houseAddress, nftAddress, create, approve };
  }

  async function expectNoAuction(house) {
    expect(await house.nextAuctionId()).to.equal(0n);
    expect(await house.getAuctionCount()).to.equal(0n);
    expect((await house.auctions(0n)).seller).to.equal(ethers.ZeroAddress);
    await expect(house.getPhase(0n)).to.be.revertedWith("Auction does not exist");
  }

  describe("Auction creation and custody", function () {
    it("starts with no auctions", async function () {
      const { house } = await loadFixture(deployFixture);
      await expectNoAuction(house);
    });

    it("escrows the NFT and records every auction field", async function () {
      const { house, nft, seller, houseAddress, nftAddress, create, approve } =
        await loadFixture(deployFixture);
      await approve();

      const tx = await create();
      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt.blockNumber);
      const commitDeadline = BigInt(block.timestamp) + COMMIT_DURATION;
      const revealDeadline = commitDeadline + REVEAL_DURATION;

      expect(await nft.ownerOf(1n)).to.equal(houseAddress);
      expect(await nft.getApproved(1n)).to.equal(ethers.ZeroAddress);
      expect(await nft.tokenURI(1n)).to.equal(CID);

      const a = await house.auctions(0n);
      expect(a.auctionId).to.equal(0n);
      expect(a.seller).to.equal(seller.address);
      expect(a.nftAddress).to.equal(nftAddress);
      expect(a.tokenId).to.equal(1n);
      expect(a.metadataCID).to.equal(CID);
      expect(a.startingPrice).to.equal(PRICE);
      expect(a.minDeposit).to.equal(DEPOSIT);
      expect(a.commitDeadline).to.equal(commitDeadline);
      expect(a.revealDeadline).to.equal(revealDeadline);
      expect(a.highestBidder).to.equal(ethers.ZeroAddress);
      expect(a.highestBid).to.equal(0n);
      expect(a.status).to.equal(0n);
      expect(await house.getAuctionCount()).to.equal(1n);
      expect(await house.nextAuctionId()).to.equal(1n);

      const commitment = await house.commitments(0n, seller.address);
      expect(commitment.commitment).to.equal(ethers.ZeroHash);
      expect(commitment.deposit).to.equal(0n);
      expect(commitment.revealed).to.equal(false);
      expect(commitment.revealedBid).to.equal(0n);
      expect(await house.pendingReturns(0n, seller.address)).to.equal(0n);

      await expect(tx).to.emit(house, "AuctionCreated").withArgs(
        0n, seller.address, nftAddress, 1n, PRICE, commitDeadline, revealDeadline, CID
      );
      await expect(tx).to.emit(nft, "Transfer").withArgs(seller.address, houseAddress, 1n);
    });

    it("returns the assigned ID in a simulated call", async function () {
      const { house, nftAddress, approve } = await loadFixture(deployFixture);
      await approve();
      expect(await house.createAuction.staticCall(
        nftAddress, 1n, PRICE, DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, CID
      )).to.equal(0n);
      await expectNoAuction(house);
    });

    it("supports operator approval without a token-specific approval", async function () {
      const { nft, seller, houseAddress, create } = await loadFixture(deployFixture);
      await nft.connect(seller).setApprovalForAll(houseAddress, true);
      expect(await nft.getApproved(1n)).to.equal(ethers.ZeroAddress);
      await create();
      expect(await nft.ownerOf(1n)).to.equal(houseAddress);
    });

    it("allows any seller to list a token and allocates distinct IDs", async function () {
      const { house, nft, other, houseAddress, create, approve } =
        await loadFixture(deployFixture);
      await approve();
      await create();
      await nft.mintAsset(other.address, "ipfs://second");
      await nft.connect(other).approve(houseAddress, 2n);
      await create({ tokenId: 2n, price: 23n, metadata: "ipfs://second" }, other);

      const first = await house.auctions(0n);
      const second = await house.auctions(1n);
      expect(first.auctionId).to.equal(0n);
      expect(first.tokenId).to.equal(1n);
      expect(first.startingPrice).to.equal(PRICE);
      expect(second.auctionId).to.equal(1n);
      expect(second.seller).to.equal(other.address);
      expect(second.tokenId).to.equal(2n);
      expect(second.startingPrice).to.equal(23n);
      expect(second.metadataCID).to.equal("ipfs://second");
      expect(await nft.ownerOf(2n)).to.equal(houseAddress);
      expect(await house.getAuctionCount()).to.equal(2n);
    });

    it("allows identical token IDs from separate NFT collections", async function () {
      const { house, other, houseAddress, create, approve } =
        await loadFixture(deployFixture);
      await approve();
      await create();
      const secondNFT = await ethers.deployContract("AssetNFT");
      await secondNFT.waitForDeployment();
      await secondNFT.mintAsset(other.address, CID);
      await secondNFT.connect(other).approve(houseAddress, 1n);
      await create({ nftAddress: await secondNFT.getAddress() }, other);
      expect((await house.auctions(1n)).nftAddress).to.equal(await secondNFT.getAddress());
      expect(await secondNFT.ownerOf(1n)).to.equal(houseAddress);
      expect(await house.getAuctionCount()).to.equal(2n);
    });

    it("accepts nonblank metadata without changing its contents", async function () {
      const { house, create, approve } = await loadFixture(deployFixture);
      const metadata = " ipfs://example\n";
      await approve();
      await create({ metadata });
      expect((await house.auctions(0n)).metadataCID).to.equal(metadata);
    });

    it("uses the exact deadline boundaries for COMMIT, REVEAL and ENDED", async function () {
      const { house, create, approve } = await loadFixture(deployFixture);
      await approve();
      await create();
      const a = await house.auctions(0n);
      expect(await house.getPhase(0n)).to.equal(0n);
      await time.increaseTo(a.commitDeadline - 1n);
      expect(await house.getPhase(0n)).to.equal(0n);
      await time.increaseTo(a.commitDeadline);
      expect(await house.getPhase(0n)).to.equal(1n);
      await time.increaseTo(a.revealDeadline - 1n);
      expect(await house.getPhase(0n)).to.equal(1n);
      await time.increaseTo(a.revealDeadline);
      expect(await house.getPhase(0n)).to.equal(2n);
    });
  });

  describe("Input validation", function () {
    const invalidInputs = [
      ["zero NFT address", { nftAddress: ethers.ZeroAddress }, "InvalidNFTContract"],
      ["zero starting price", { price: 0n }, "InvalidStartingPrice"],
      ["zero minimum deposit", { deposit: 0n }, "InvalidMinDeposit"],
      ["zero commit duration", { commitDuration: 0n }, "InvalidCommitDuration"],
      ["zero reveal duration", { revealDuration: 0n }, "InvalidRevealDuration"],
      ["empty CID", { metadata: "" }, "EmptyMetadataCID"],
      ["space-only CID", { metadata: "  " }, "EmptyMetadataCID"],
      ["mixed ASCII whitespace CID", { metadata: " \t\n\r\v\f" }, "EmptyMetadataCID"],
    ];

    for (const [name, overrides, error] of invalidInputs) {
      it("rejects " + name + " without moving the NFT or creating a record", async function () {
        const { house, nft, seller, create, approve } = await loadFixture(deployFixture);
        await approve();
        await expect(create(overrides)).to.be.revertedWithCustomError(house, error);
        await expectNoAuction(house);
        expect(await nft.ownerOf(1n)).to.equal(seller.address);
      });
    }

    it("rejects an externally owned account as the NFT address", async function () {
      const { house, other, create } = await loadFixture(deployFixture);
      await expect(create({ nftAddress: other.address })).to.be.revertedWithCustomError(
        house, "InvalidNFTContract"
      );
      await expectNoAuction(house);
    });

    it("rejects a deployed contract without the ERC-721 interface", async function () {
      const { house, houseAddress, create } = await loadFixture(deployFixture);
      await expect(create({ nftAddress: houseAddress })).to.be.reverted;
      await expectNoAuction(house);
    });

    it("rejects an unminted token", async function () {
      const { house, nft, create } = await loadFixture(deployFixture);
      await expect(create({ tokenId: 999n })).to.be.revertedWithCustomError(
        nft, "ERC721NonexistentToken"
      ).withArgs(999n);
      await expectNoAuction(house);
    });

    for (const duration of ["commitDuration", "revealDuration"]) {
      it("rejects overflow of " + duration + " before touching the NFT", async function () {
        const { house, nft, seller, houseAddress, create, approve } =
          await loadFixture(deployFixture);
        await approve();
        await expect(create({ [duration]: ethers.MaxUint256 })).to.be.revertedWithPanic(0x11);
        await expectNoAuction(house);
        expect(await nft.ownerOf(1n)).to.equal(seller.address);
        expect(await nft.getApproved(1n)).to.equal(houseAddress);
      });
    }
  });

  describe("Ownership, approval and duplicate listings", function () {
    it("rejects a caller who does not own the NFT, even when the house is approved", async function () {
      const { house, nft, seller, other, create, approve } =
        await loadFixture(deployFixture);
      await approve();
      await expect(create({}, other)).to.be.revertedWithCustomError(house, "NotNFTOwner");
      await expectNoAuction(house);
      expect(await nft.ownerOf(1n)).to.equal(seller.address);
    });

    it("rejects an approved operator who is not the owner", async function () {
      const { house, nft, seller, other, houseAddress, create } = await loadFixture(deployFixture);
      await nft.connect(seller).setApprovalForAll(other.address, true);
      await nft.connect(seller).setApprovalForAll(houseAddress, true);
      await expect(create({}, other)).to.be.revertedWithCustomError(house, "NotNFTOwner");
      await expectNoAuction(house);
    });

    it("rejects a seller without any escrow approval", async function () {
      const { house, nft, seller, create } = await loadFixture(deployFixture);
      await expect(create()).to.be.revertedWithCustomError(house, "NFTNotApproved");
      await expectNoAuction(house);
      expect(await nft.ownerOf(1n)).to.equal(seller.address);
    });

    it("rejects approval granted to a different address", async function () {
      const { house, nft, seller, other, create } = await loadFixture(deployFixture);
      await nft.connect(seller).approve(other.address, 1n);
      await expect(create()).to.be.revertedWithCustomError(house, "NFTNotApproved");
      await expectNoAuction(house);
    });

    it("rejects revoked token approval", async function () {
      const { house, nft, seller, create, approve } = await loadFixture(deployFixture);
      await approve();
      await nft.connect(seller).approve(ethers.ZeroAddress, 1n);
      await expect(create()).to.be.revertedWithCustomError(house, "NFTNotApproved");
      await expectNoAuction(house);
    });

    it("rejects revoked operator approval", async function () {
      const { house, nft, seller, houseAddress, create } = await loadFixture(deployFixture);
      await nft.connect(seller).setApprovalForAll(houseAddress, true);
      await nft.connect(seller).setApprovalForAll(houseAddress, false);
      await expect(create()).to.be.revertedWithCustomError(house, "NFTNotApproved");
      await expectNoAuction(house);
    });

    it("prevents an escrowed NFT from being listed again without overwriting state", async function () {
      const { house, nft, other, houseAddress, create, approve } = await loadFixture(deployFixture);
      await approve();
      await create();
      const before = await house.auctions(0n);
      await expect(create()).to.be.revertedWithCustomError(house, "NotNFTOwner");
      await expect(create({}, other)).to.be.revertedWithCustomError(house, "NotNFTOwner");
      expect(await house.auctions(0n)).to.deep.equal(before);
      expect(await house.getAuctionCount()).to.equal(1n);
      expect((await house.auctions(1n)).seller).to.equal(ethers.ZeroAddress);
      expect(await nft.ownerOf(1n)).to.equal(houseAddress);
    });
  });

  describe("Adversarial escrow transfer and atomicity", function () {
    async function adversarialFixture() {
      const fixture = await deployFixture();
      const { seller, houseAddress } = fixture;
      const mock = await ethers.deployContract("EscrowTestNFT");
      await mock.waitForDeployment();
      await mock.mint(seller.address, 1n);
      await mock.connect(seller).approve(houseAddress, 1n);
      return { ...fixture, mock, mockAddress: await mock.getAddress() };
    }

    it("rolls back when an approved NFT rejects transfer", async function () {
      const { house, mock, mockAddress, seller, houseAddress, create } =
        await loadFixture(adversarialFixture);
      await mock.setMode(1);
      await expect(create({ nftAddress: mockAddress })).to.be.revertedWithCustomError(
        mock, "TransferBlocked"
      );
      await expectNoAuction(house);
      expect(await mock.ownerOf(1n)).to.equal(seller.address);
      expect(await mock.getApproved(1n)).to.equal(houseAddress);
    });

    it("rejects a transfer that returns successfully without transferring custody", async function () {
      const { house, mock, mockAddress, seller, create } = await loadFixture(adversarialFixture);
      await mock.setMode(2);
      await expect(create({ nftAddress: mockAddress })).to.be.revertedWithCustomError(
        house, "NFTEscrowFailed"
      );
      await expectNoAuction(house);
      expect(await mock.ownerOf(1n)).to.equal(seller.address);
    });

    it("rolls back a transfer to the wrong recipient and restores approval", async function () {
      const { house, mock, mockAddress, seller, houseAddress, create } =
        await loadFixture(adversarialFixture);
      await mock.setMode(4);
      await expect(create({ nftAddress: mockAddress })).to.be.revertedWithCustomError(
        house, "NFTEscrowFailed"
      );
      await expectNoAuction(house);
      expect(await mock.ownerOf(1n)).to.equal(seller.address);
      expect(await mock.getApproved(1n)).to.equal(houseAddress);
    });

    it("blocks a reentrant createAuction call during NFT transfer", async function () {
      const { house, mock, mockAddress, seller, create } = await loadFixture(adversarialFixture);
      await mock.setMode(3);
      await expect(create({ nftAddress: mockAddress })).to.be.revertedWithCustomError(
        house, "ReentrancyGuardReentrantCall"
      );
      await expectNoAuction(house);
      expect(await mock.ownerOf(1n)).to.equal(seller.address);
    });

    it("does not consume an ID or corrupt an existing auction after failed escrow", async function () {
      const { house, mock, mockAddress, houseAddress, create, approve } =
        await loadFixture(adversarialFixture);
      await approve();
      await create();
      const before = await house.auctions(0n);

      await mock.setMode(2);
      await expect(create({ nftAddress: mockAddress })).to.be.revertedWithCustomError(
        house, "NFTEscrowFailed"
      );
      expect(await house.getAuctionCount()).to.equal(1n);
      expect(await house.auctions(0n)).to.deep.equal(before);
      expect((await house.auctions(1n)).seller).to.equal(ethers.ZeroAddress);

      await mock.setMode(0);
      await create({ nftAddress: mockAddress });
      expect(await house.getAuctionCount()).to.equal(2n);
      expect((await house.auctions(1n)).auctionId).to.equal(1n);
      expect(await mock.ownerOf(1n)).to.equal(houseAddress);
    });
  });

  // Pending: Add full tests for reveal, settlement, deposit slashing,
  // zero-bid fallback and double-withdraw protection in their respective issues.
});

describe("AuctionHouse phase and read getters", function () {
  async function phaseFixture() {
    const [seller] = await ethers.getSigners();
    const house = await ethers.deployContract("AuctionPhaseHarness");
    const nft = await ethers.deployContract("AssetNFT");
    await Promise.all([house.waitForDeployment(), nft.waitForDeployment()]);
    const address = await house.getAddress();
    const nftAddress = await nft.getAddress();
    const issueAuction = async (commitDuration, revealDuration) => {
      await nft.mintAsset(seller.address, "ipfs://phase-test");
      const tokenId = await nft.totalMinted();
      await nft.approve(address, tokenId);
      await house.createAuction(nftAddress, tokenId, 1n, 1n, commitDuration, revealDuration, "ipfs://phase-test");
    };
    return { house, issueAuction };
  }

  it("keeps auction IDs zero-based and counts all successful creations", async function () {
    const { house, issueAuction } = await loadFixture(phaseFixture);
    expect(await house.getAuctionCount()).to.equal(0n);
    await expect(house.getPhase(0n)).to.be.revertedWith("Auction does not exist");
    await issueAuction(100n, 100n);
    expect(await house.getAuctionCount()).to.equal(1n);
    expect((await house.auctions(0n)).auctionId).to.equal(0n);
    expect((await house.auctions(0n)).tokenId).to.equal(1n);
    await issueAuction(200n, 200n);
    expect(await house.getAuctionCount()).to.equal(2n);
    expect((await house.auctions(1n)).auctionId).to.equal(1n);
    expect((await house.auctions(1n)).tokenId).to.equal(2n);
    await expect(house.getPhase(2n)).to.be.revertedWith("Auction does not exist");
    await expect(house.getPhase(ethers.MaxUint256)).to.be.revertedWith("Auction does not exist");
    await time.increaseTo((await house.auctions(1n)).revealDeadline);
    expect(await house.getPhase(0n)).to.equal(2n);
    expect(await house.getPhase(1n)).to.equal(2n);
    await house.markSettledForTest(0n);
    expect(await house.getAuctionCount()).to.equal(2n);
  });

  it("switches independently at exact deadlines for auctions with different schedules", async function () {
    const { house, issueAuction } = await loadFixture(phaseFixture);
    await issueAuction(100n, 100n);
    await issueAuction(300n, 100n);
    const first = await house.auctions(0n);
    const second = await house.auctions(1n);
    const phases = async (a, b) => {
      expect(await house.getPhase(0n)).to.equal(a);
      expect(await house.getPhase(1n)).to.equal(b);
    };
    await phases(0n, 0n);
    await time.increaseTo(first.commitDeadline - 1n);
    await phases(0n, 0n);
    await time.increaseTo(first.commitDeadline);
    await phases(1n, 0n);
    await time.increaseTo(first.revealDeadline - 1n);
    await phases(1n, 0n);
    await time.increaseTo(first.revealDeadline);
    await phases(2n, 0n);
    await time.increaseTo(second.commitDeadline - 1n);
    await phases(2n, 0n);
    await time.increaseTo(second.commitDeadline);
    await phases(2n, 1n);
    await time.increaseTo(second.revealDeadline - 1n);
    await phases(2n, 1n);
    await time.increaseTo(second.revealDeadline);
    await phases(2n, 2n);
  });

  for (const phase of [0n, 1n, 2n]) {
    it(`gives SETTLED priority over timestamp phase ${phase}`, async function () {
      const { house, issueAuction } = await loadFixture(phaseFixture);
      await issueAuction(100n, 100n);
      const auction = await house.auctions(0n);
      if (phase === 1n) await time.increaseTo(auction.commitDeadline);
      if (phase === 2n) await time.increaseTo(auction.revealDeadline);
      expect(await house.getPhase(0n)).to.equal(phase);
      await house.markSettledForTest(0n);
      expect(await house.getPhase(0n)).to.equal(3n);
      expect((await house.auctions(0n)).status).to.equal(1n);
      if (phase < 2n) await time.increaseTo(auction.revealDeadline);
      expect(await house.getPhase(0n)).to.equal(3n);
      expect(await house.getAuctionCount()).to.equal(1n);
    });
  }

  it("does not allow the test harness to mark a nonexistent auction settled", async function () {
    const { house } = await loadFixture(phaseFixture);
    await expect(house.markSettledForTest(0n)).to.be.revertedWith("Auction does not exist");
    await expect(house.getPhase(0n)).to.be.revertedWith("Auction does not exist");
  });
});

describe("AuctionHouse commit phase", function () {
  const DEPOSIT = ethers.parseEther("0.1");
  const HASH = ethers.id("sealed-bid-one");
  const OTHER_HASH = ethers.id("sealed-bid-two");
  const COMMIT_DURATION = 3600n;
  const REVEAL_DURATION = 1800n;

  async function commitFixture() {
    const [seller, alice, bob] = await ethers.getSigners();
    const house = await ethers.deployContract("AuctionPhaseHarness");
    const nft = await ethers.deployContract("AssetNFT");
    await Promise.all([house.waitForDeployment(), nft.waitForDeployment()]);
    const houseAddress = await house.getAddress();
    const nftAddress = await nft.getAddress();

    // Two auctions, IDs 0 and 1, holding NFT tokens 1 and 2.
    for (const tokenId of [1n, 2n]) {
      await nft.mintAsset(seller.address, "ipfs://commit-test");
      await nft.approve(houseAddress, tokenId);
      await house.createAuction(
        nftAddress, tokenId, ethers.parseEther("1"), DEPOSIT,
        COMMIT_DURATION, REVEAL_DURATION, "ipfs://commit-test"
      );
    }

    const commit = (signer, { id = 0n, hash = HASH, value = DEPOSIT } = {}, extra = {}) =>
      house.connect(signer).commitBid(id, hash, { value, ...extra });
    const balance = () => ethers.provider.getBalance(houseAddress);

    return { house, nft, seller, alice, bob, houseAddress, commit, balance };
  }

  async function expectRecord(house, id, bidder, hash, deposit) {
    const bid = await house.commitments(id, bidder.address);
    expect(bid.commitment).to.equal(hash);
    expect(bid.deposit).to.equal(deposit);
    expect(bid.revealed).to.equal(false);
    expect(bid.revealedBid).to.equal(0n);
  }

  describe("successful commitments", function () {
    it("records a commitment on auction 0 with exactly the minimum deposit", async function () {
      const { house, alice, commit, balance } = await loadFixture(commitFixture);
      await expect(commit(alice)).to.emit(house, "BidCommitted")
        .withArgs(0n, alice.address, HASH, DEPOSIT);
      await expectRecord(house, 0n, alice, HASH, DEPOSIT);
      expect(await balance()).to.equal(DEPOSIT);
    });

    it("records a larger deposit to the Wei and sends no ETH elsewhere", async function () {
      const { house, seller, alice, houseAddress, commit } = await loadFixture(commitFixture);
      const value = DEPOSIT + 123456789012345n;
      const tx = commit(alice, { value });
      await expect(tx).to.emit(house, "BidCommitted").withArgs(0n, alice.address, HASH, value);
      await expect(tx).to.changeEtherBalances([alice, house, seller], [-value, value, 0n]);
      await expectRecord(house, 0n, alice, HASH, value);
      expect(await ethers.provider.getBalance(houseAddress)).to.equal(value);
    });

    it("keeps records independent across bidders and auctions", async function () {
      const { house, alice, bob, commit, balance } = await loadFixture(commitFixture);
      await commit(alice);
      // The same hash from another bidder is allowed: uniqueness is per auction and bidder.
      await commit(bob, { value: DEPOSIT * 2n });
      await commit(alice, { id: 1n, hash: OTHER_HASH, value: DEPOSIT * 3n });

      await expectRecord(house, 0n, alice, HASH, DEPOSIT);
      await expectRecord(house, 0n, bob, HASH, DEPOSIT * 2n);
      await expectRecord(house, 1n, alice, OTHER_HASH, DEPOSIT * 3n);
      await expectRecord(house, 1n, bob, ethers.ZeroHash, 0n);
      expect(await balance()).to.equal(DEPOSIT * 6n);
    });

    it("leaves auction state, pending returns and NFT escrow untouched", async function () {
      const { house, nft, seller, alice, houseAddress, commit } = await loadFixture(commitFixture);
      const before = await house.auctions(0n);
      await commit(alice);

      expect(await house.auctions(0n)).to.deep.equal(before);
      expect(await house.getAuctionCount()).to.equal(2n);
      expect(await house.pendingReturns(0n, alice.address)).to.equal(0n);
      expect(await house.pendingReturns(0n, seller.address)).to.equal(0n);
      expect(await nft.ownerOf(1n)).to.equal(houseAddress);
      expect(await nft.ownerOf(2n)).to.equal(houseAddress);
    });
  });

  describe("invalid input and phase", function () {
    async function expectRejected(context, tx, error) {
      const { house, alice, balance } = context;
      await expect(tx).to.be.revertedWithCustomError(house, error);
      await expectRecord(house, 0n, alice, ethers.ZeroHash, 0n);
      expect(await balance()).to.equal(0n);
    }

    it("rejects auctions that do not exist", async function () {
      const { alice, commit, balance } = await loadFixture(commitFixture);
      for (const id of [2n, ethers.MaxUint256]) {
        await expect(commit(alice, { id })).to.be.revertedWith("Auction does not exist");
      }
      expect(await balance()).to.equal(0n);
    });

    it("rejects the zero commitment", async function () {
      const context = await loadFixture(commitFixture);
      await expectRejected(context, context.commit(context.alice, { hash: ethers.ZeroHash }), "EmptyCommitment");
    });

    for (const [name, value] of [
      ["no deposit", 0n],
      ["half the minimum", DEPOSIT / 2n],
      ["1 Wei under the minimum", DEPOSIT - 1n],
    ]) {
      it("rejects " + name, async function () {
        const context = await loadFixture(commitFixture);
        await expectRejected(context, context.commit(context.alice, { value }), "DepositTooLow");
      });
    }

    it("never overwrites a commitment, with the same or a different hash", async function () {
      const { house, alice, commit, balance } = await loadFixture(commitFixture);
      await commit(alice);
      for (const hash of [HASH, OTHER_HASH]) {
        await expect(commit(alice, { hash, value: DEPOSIT * 5n }))
          .to.be.revertedWithCustomError(house, "AlreadyCommitted");
      }
      await expectRecord(house, 0n, alice, HASH, DEPOSIT);
      expect(await balance()).to.equal(DEPOSIT);
    });

    it("accepts a commitment mined one second before the deadline", async function () {
      const { house, alice, commit } = await loadFixture(commitFixture);
      const { commitDeadline } = await house.auctions(0n);
      await time.setNextBlockTimestamp(commitDeadline - 1n);
      await (await commit(alice)).wait();
      expect(BigInt((await ethers.provider.getBlock("latest")).timestamp)).to.equal(commitDeadline - 1n);
      await expectRecord(house, 0n, alice, HASH, DEPOSIT);
    });

    it("rejects a commitment mined exactly at the deadline", async function () {
      const context = await loadFixture(commitFixture);
      const { house, alice, commit } = context;
      const { commitDeadline } = await house.auctions(0n);
      await time.setNextBlockTimestamp(commitDeadline);
      // A fixed gas limit skips estimation, so the transaction itself is mined at the deadline.
      await expectRejected(context, commit(alice, {}, { gasLimit: 200000n }), "CommitPhaseClosed");
      expect(BigInt((await ethers.provider.getBlock("latest")).timestamp)).to.equal(commitDeadline);
    });

    for (const [name, deadline] of [["REVEAL", "commitDeadline"], ["ENDED", "revealDeadline"]]) {
      it("rejects commitments during " + name, async function () {
        const context = await loadFixture(commitFixture);
        await time.increaseTo((await context.house.auctions(0n))[deadline]);
        await expectRejected(context, context.commit(context.alice), "CommitPhaseClosed");
      });
    }

    it("rejects commitments once SETTLED", async function () {
      const context = await loadFixture(commitFixture);
      await context.house.markSettledForTest(0n);
      await expectRejected(context, context.commit(context.alice), "CommitPhaseClosed");
    });

    for (const [name, status] of [["CANCELLED", 2], ["DISPUTED", 3]]) {
      it("rejects commitments on a " + name + " auction during its commit window", async function () {
        const context = await loadFixture(commitFixture);
        await context.house.setStatusForTest(0n, status);
        await expectRejected(context, context.commit(context.alice), "AuctionNotActive");
      });
    }
  });

  it("does not let the test harness set a status on a nonexistent auction", async function () {
    const { house } = await loadFixture(commitFixture);
    await expect(house.setStatusForTest(2n, 2)).to.be.revertedWith("Auction does not exist");
  });

  describe("sealed bids and gas", function () {
    it("sends only the auction ID and hash, compatible with the existing hash format", async function () {
      const { house, alice, commit } = await loadFixture(commitFixture);
      const bidAmount = ethers.parseEther("2.5");
      const secret = "dummy-test-passphrase";
      const types = ["uint256", "string", "address"];
      const hash = ethers.solidityPackedKeccak256(types, [bidAmount, secret, alice.address]);
      const verifier = await ethers.deployContract("CommitmentHashVerifier");
      expect(await verifier.computeCommitment(bidAmount, secret, alice.address)).to.equal(hash);

      // The frontend helper needs the frontend dependencies, which the contracts CI job skips.
      if (fs.existsSync(path.resolve(__dirname, "../../frontend/node_modules/ethers"))) {
        const { computeBidCommitment } = await import("../../frontend/src/services/contractService.js");
        expect(computeBidCommitment(bidAmount, secret, alice.address)).to.equal(hash);
      }

      const tx = await commit(alice, { hash });
      expect(tx.data).to.equal(house.interface.encodeFunctionData("commitBid", [0n, hash]));
      await expectRecord(house, 0n, alice, hash, DEPOSIT);
    });

    it("reports commitBid gas for the first and second bidder", async function () {
      const { alice, bob, commit } = await loadFixture(commitFixture);
      const first = await (await commit(alice)).wait();
      const second = await (await commit(bob, { hash: OTHER_HASH })).wait();
      console.log(`      commitBid gas: first bidder ${first.gasUsed}, second bidder ${second.gasUsed}`);
    });
  });
});
