const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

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

  // Pending: Add full tests for commit/reveal, settlement, deposit slashing,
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

describe("AuctionHouse commitBid and escrow accounting", function () {
  const PRICE = ethers.parseEther("1");
  const MIN_DEPOSIT = ethers.parseEther("0.1");
  const COMMIT_DURATION = 3600n;
  const REVEAL_DURATION = 1800n;
  const CID = "ipfs://commit-phase-metadata";

  function makeCommitment(bidAmount, secret, bidderAddress) {
    return ethers.solidityPackedKeccak256(
      ["uint256", "string", "address"],
      [bidAmount, secret, bidderAddress]
    );
  }

  async function commitFixture() {
    const [seller, bidder1, bidder2, bidder3] = await ethers.getSigners();
    const house = await ethers.deployContract("CommitBidTestHarness");
    const nft = await ethers.deployContract("AssetNFT");
    const verifier = await ethers.deployContract("CommitmentHashVerifier");
    await Promise.all([
      house.waitForDeployment(),
      nft.waitForDeployment(),
      verifier.waitForDeployment(),
    ]);

    const houseAddress = await house.getAddress();
    const nftAddress = await nft.getAddress();

    async function createTestAuction(overrides = {}, owner = seller) {
      await nft.mintAsset(owner.address, overrides.metadata ?? CID);
      const tokenId = await nft.totalMinted();
      await nft.connect(owner).approve(houseAddress, tokenId);
      const tx = await house.connect(owner).createAuction(
        nftAddress,
        tokenId,
        overrides.price ?? PRICE,
        overrides.minDeposit ?? MIN_DEPOSIT,
        overrides.commitDuration ?? COMMIT_DURATION,
        overrides.revealDuration ?? REVEAL_DURATION,
        overrides.metadata ?? CID
      );
      await tx.wait();
      const auctionId = (await house.getAuctionCount()) - 1n;
      return { auctionId, tokenId };
    }

    const first = await createTestAuction();
    return {
      house,
      nft,
      verifier,
      seller,
      bidder1,
      bidder2,
      bidder3,
      houseAddress,
      nftAddress,
      auctionId0: first.auctionId,
      tokenId1: first.tokenId,
      createTestAuction,
    };
  }

  describe("Successful commitments and privacy", function () {
    it("accepts a commitment for auction ID 0 with deposit equal to minDeposit and emits BidCommitted", async function () {
      const { house, bidder1, houseAddress, auctionId0 } = await loadFixture(commitFixture);
      expect(auctionId0).to.equal(0n);

      const bidAmount = ethers.parseEther("2.5");
      const secret = "alpha-secret-salt";
      const hash = makeCommitment(bidAmount, secret, bidder1.address);
      const balanceBefore = await ethers.provider.getBalance(houseAddress);
      const auctionBefore = await house.auctions(0n);

      const tx = await house.connect(bidder1).commitBid(0n, hash, { value: MIN_DEPOSIT });
      const receipt = await tx.wait();
      expect(receipt.status).to.equal(1);

      const record = await house.commitments(0n, bidder1.address);
      expect(record.commitment).to.equal(hash);
      expect(record.deposit).to.equal(MIN_DEPOSIT);
      expect(record.revealed).to.equal(false);
      expect(record.revealedBid).to.equal(0n);

      expect(await ethers.provider.getBalance(houseAddress)).to.equal(balanceBefore + MIN_DEPOSIT);
      await expect(tx).to.emit(house, "BidCommitted").withArgs(0n, bidder1.address, hash, MIN_DEPOSIT);

      // Auction metadata, deadlines, highest bid/bidder, status, and pending returns remain unchanged.
      expect(await house.auctions(0n)).to.deep.equal(auctionBefore);
      expect(await house.pendingReturns(0n, bidder1.address)).to.equal(0n);

      // Secret and actual bid amount are not present in calldata.
      const lowerCalldata = tx.data.toLowerCase();
      expect(lowerCalldata).to.not.include(ethers.hexlify(ethers.toUtf8Bytes(secret)).slice(2).toLowerCase());
      expect(lowerCalldata).to.not.include(bidAmount.toString(16).padStart(64, "0").toLowerCase());
    });

    it("accepts a deposit strictly greater than minDeposit without precision loss", async function () {
      const { house, bidder1, houseAddress } = await loadFixture(commitFixture);
      const exactDeposit = MIN_DEPOSIT + 12345678901234567n;
      const hash = makeCommitment(ethers.parseEther("3"), "precision-secret", bidder1.address);

      await house.connect(bidder1).commitBid(0n, hash, { value: exactDeposit });
      const record = await house.commitments(0n, bidder1.address);
      expect(record.deposit).to.equal(exactDeposit);
      expect(await ethers.provider.getBalance(houseAddress)).to.equal(exactDeposit);
    });

    it("matches TrustBid's Solidity commitment hash format used by computeBidCommitment()", async function () {
      const { house, verifier, bidder1 } = await loadFixture(commitFixture);
      const bidAmount = ethers.parseEther("1.75");
      const secret = "match-frontend-secret";
      const packedHash = makeCommitment(bidAmount, secret, bidder1.address);
      const onChainHash = await verifier.computeCommitment(bidAmount, secret, bidder1.address);

      expect(packedHash).to.equal(onChainHash);
      await house.connect(bidder1).commitBid(0n, packedHash, { value: MIN_DEPOSIT });
      expect((await house.commitments(0n, bidder1.address)).commitment).to.equal(onChainHash);
    });

    it("keeps commitments isolated across multiple bidders and multiple auctions", async function () {
      const { house, nft, bidder1, bidder2, bidder3, houseAddress, tokenId1, createTestAuction } =
        await loadFixture(commitFixture);
      const { auctionId: auctionId1, tokenId: tokenId2 } = await createTestAuction({
        minDeposit: ethers.parseEther("0.2"),
      });

      const h1a0 = makeCommitment(ethers.parseEther("1"), "s1-a0", bidder1.address);
      const h2a0 = makeCommitment(ethers.parseEther("2"), "s2-a0", bidder2.address);
      const h3a0 = makeCommitment(ethers.parseEther("3"), "s3-a0", bidder3.address);
      const h1a1 = makeCommitment(ethers.parseEther("4"), "s1-a1", bidder1.address);

      const d1 = MIN_DEPOSIT;
      const d2 = MIN_DEPOSIT + 1n;
      const d3 = ethers.parseEther("0.5");
      const d4 = ethers.parseEther("0.25");

      // Same bidder reusing an identical hash on a separate auction is allowed.
      const txFirst = await house.connect(bidder1).commitBid(0n, h1a0, { value: d1 });
      const receiptFirst = await txFirst.wait();
      const txSecond = await house.connect(bidder2).commitBid(0n, h2a0, { value: d2 });
      const receiptSecond = await txSecond.wait();
      await house.connect(bidder3).commitBid(0n, h3a0, { value: d3 });
      await house.connect(bidder1).commitBid(auctionId1, h1a1, { value: d4 });
      await house.connect(bidder2).commitBid(auctionId1, h2a0, { value: ethers.parseEther("0.2") });

      console.log(`    [Gas] First commitBid in auction: ${receiptFirst.gasUsed.toString()}`);
      console.log(`    [Gas] Subsequent bidder commitBid in same auction: ${receiptSecond.gasUsed.toString()}`);

      expect((await house.commitments(0n, bidder1.address)).commitment).to.equal(h1a0);
      expect((await house.commitments(0n, bidder1.address)).deposit).to.equal(d1);
      expect((await house.commitments(0n, bidder2.address)).commitment).to.equal(h2a0);
      expect((await house.commitments(0n, bidder2.address)).deposit).to.equal(d2);
      expect((await house.commitments(0n, bidder3.address)).commitment).to.equal(h3a0);
      expect((await house.commitments(0n, bidder3.address)).deposit).to.equal(d3);
      expect((await house.commitments(auctionId1, bidder1.address)).commitment).to.equal(h1a1);
      expect((await house.commitments(auctionId1, bidder1.address)).deposit).to.equal(d4);
      expect((await house.commitments(auctionId1, bidder2.address)).commitment).to.equal(h2a0);

      const expectedTotal = d1 + d2 + d3 + d4 + ethers.parseEther("0.2");
      expect(await ethers.provider.getBalance(houseAddress)).to.equal(expectedTotal);

      // NFT escrow remains intact.
      expect(await nft.ownerOf(tokenId1)).to.equal(houseAddress);
      expect(await nft.ownerOf(tokenId2)).to.equal(houseAddress);
    });
  });

  describe("Validation, deadline boundaries, and inactive auctions", function () {
    it("rejects nonexistent auction IDs", async function () {
      const { house, bidder1, houseAddress } = await loadFixture(commitFixture);
      const hash = makeCommitment(ethers.parseEther("1"), "missing", bidder1.address);
      await expect(house.connect(bidder1).commitBid(1n, hash, { value: MIN_DEPOSIT }))
        .to.be.revertedWithCustomError(house, "AuctionDoesNotExist");
      await expect(house.connect(bidder1).commitBid(ethers.MaxUint256, hash, { value: MIN_DEPOSIT }))
        .to.be.revertedWithCustomError(house, "AuctionDoesNotExist");
      expect(await ethers.provider.getBalance(houseAddress)).to.equal(0n);
    });

    it("rejects zero commitment hash", async function () {
      const { house, bidder1, houseAddress } = await loadFixture(commitFixture);
      await expect(house.connect(bidder1).commitBid(0n, ethers.ZeroHash, { value: MIN_DEPOSIT }))
        .to.be.revertedWithCustomError(house, "InvalidCommitment");
      expect(await ethers.provider.getBalance(houseAddress)).to.equal(0n);
    });

    it("rejects zero, below-minimum, and 1-Wei-short deposits", async function () {
      const { house, bidder1, houseAddress } = await loadFixture(commitFixture);
      const hash = makeCommitment(ethers.parseEther("1"), "low-dep", bidder1.address);

      for (const value of [0n, MIN_DEPOSIT / 2n, MIN_DEPOSIT - 1n]) {
        await expect(house.connect(bidder1).commitBid(0n, hash, { value }))
          .to.be.revertedWithCustomError(house, "InsufficientDeposit");
      }
      expect(await ethers.provider.getBalance(houseAddress)).to.equal(0n);
      expect((await house.commitments(0n, bidder1.address)).commitment).to.equal(ethers.ZeroHash);
    });

    it("rejects duplicate commitments with identical or different hashes without overwriting", async function () {
      const { house, bidder1, houseAddress } = await loadFixture(commitFixture);
      const firstHash = makeCommitment(ethers.parseEther("2"), "first", bidder1.address);
      const secondHash = makeCommitment(ethers.parseEther("5"), "second", bidder1.address);

      await house.connect(bidder1).commitBid(0n, firstHash, { value: MIN_DEPOSIT });
      const before = await house.commitments(0n, bidder1.address);

      await expect(house.connect(bidder1).commitBid(0n, firstHash, { value: MIN_DEPOSIT }))
        .to.be.revertedWithCustomError(house, "CommitmentAlreadySubmitted");
      await expect(house.connect(bidder1).commitBid(0n, secondHash, { value: ethers.parseEther("1") }))
        .to.be.revertedWithCustomError(house, "CommitmentAlreadySubmitted");

      expect(await house.commitments(0n, bidder1.address)).to.deep.equal(before);
      expect(await ethers.provider.getBalance(houseAddress)).to.equal(MIN_DEPOSIT);
    });

    it("accepts a commitment 1 second before commitDeadline and rejects at the exact deadline", async function () {
      const { house, bidder1, bidder2, houseAddress } = await loadFixture(commitFixture);
      const a = await house.auctions(0n);
      const h1 = makeCommitment(ethers.parseEther("1"), "just-in-time", bidder1.address);
      const h2 = makeCommitment(ethers.parseEther("1"), "too-late", bidder2.address);

      await time.setNextBlockTimestamp(a.commitDeadline - 1n);
      await house.connect(bidder1).commitBid(0n, h1, { value: MIN_DEPOSIT });
      expect((await house.commitments(0n, bidder1.address)).commitment).to.equal(h1);

      await time.setNextBlockTimestamp(a.commitDeadline);
      await expect(house.connect(bidder2).commitBid(0n, h2, { value: MIN_DEPOSIT }))
        .to.be.revertedWithCustomError(house, "NotInCommitPhase");
      expect(await ethers.provider.getBalance(houseAddress)).to.equal(MIN_DEPOSIT);
    });

    it("rejects commitments during REVEAL, ENDED, and SETTLED phases", async function () {
      const { house, bidder1, houseAddress } = await loadFixture(commitFixture);
      const a = await house.auctions(0n);
      const hash = makeCommitment(ethers.parseEther("1"), "wrong-phase", bidder1.address);

      await time.increaseTo(a.commitDeadline);
      expect(await house.getPhase(0n)).to.equal(1n); // REVEAL
      await expect(house.connect(bidder1).commitBid(0n, hash, { value: MIN_DEPOSIT }))
        .to.be.revertedWithCustomError(house, "NotInCommitPhase");

      await time.increaseTo(a.revealDeadline);
      expect(await house.getPhase(0n)).to.equal(2n); // ENDED
      await expect(house.connect(bidder1).commitBid(0n, hash, { value: MIN_DEPOSIT }))
        .to.be.revertedWithCustomError(house, "NotInCommitPhase");

      await house.setStatusForTest(0n, 1); // SETTLED
      expect(await house.getPhase(0n)).to.equal(3n); // SETTLED
      await expect(house.connect(bidder1).commitBid(0n, hash, { value: MIN_DEPOSIT }))
        .to.be.revertedWithCustomError(house, "AuctionNotActive");

      expect(await ethers.provider.getBalance(houseAddress)).to.equal(0n);
    });

    for (const [label, status] of [
      ["SETTLED", 1],
      ["CANCELLED", 2],
      ["DISPUTED", 3],
    ]) {
      it(`rejects commitments for ${label} auctions without affecting escrow`, async function () {
        const { house, bidder1, houseAddress } = await loadFixture(commitFixture);
        const hash = makeCommitment(ethers.parseEther("1"), `inactive-${label}`, bidder1.address);

        await house.setStatusForTest(0n, status);
        await expect(house.connect(bidder1).commitBid(0n, hash, { value: MIN_DEPOSIT }))
          .to.be.revertedWithCustomError(house, "AuctionNotActive");
        expect(await ethers.provider.getBalance(houseAddress)).to.equal(0n);
      });
    }
  });
});
