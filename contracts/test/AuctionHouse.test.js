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

  describe("commitBid", function () {
    const HASH = "0x" + "11".repeat(32);
    const OTHER_HASH = "0x" + "22".repeat(32);
    const LARGE_DEPOSIT = 123456789012345678901n;

    async function auctionFixture() {
      const fixture = await deployFixture();
      await fixture.approve();
      await fixture.create();
      const [, , second] = await ethers.getSigners();
      const auction = await fixture.house.auctions(0n);
      return { ...fixture, bidder: fixture.other, second, auction };
    }

    async function fundedFixture() {
      const fixture = await auctionFixture();
      await fixture.house.connect(fixture.bidder).commitBid(0n, HASH, { value: DEPOSIT });
      return fixture;
    }

    // Verify a mined failure, including both the attempted slot and any prior bid.
    async function expectRejected(
      { house, bidder }, sender, error, { id = 0n, hash = OTHER_HASH, value = DEPOSIT } = {}
    ) {
      const snapshot = () => Promise.all([
        house.commitments(id, sender.address),
        house.commitments(0n, bidder.address),
        house.pendingReturns(id, sender.address),
        house.auctions(id),
        ethers.provider.getBalance(house),
      ]);
      const before = await snapshot();
      const height = await time.latestBlock();
      // Explicit gas bypasses estimation so the failing transaction reaches a block.
      await expect(house.connect(sender).commitBid(id, hash, { value, gasLimit: 250000 }))
        .to.be.revertedWithCustomError(house, error);
      const block = await ethers.provider.getBlock(height + 1);
      expect(block.transactions).to.have.length(1);
      const receipt = await ethers.provider.getTransactionReceipt(block.transactions[0]);
      expect(receipt.from).to.equal(sender.address);
      expect(receipt.status).to.equal(0);
      expect(receipt.logs).to.be.empty;
      expect(await snapshot()).to.deep.equal(before);
      return BigInt(block.timestamp);
    }

    for (const [label, value] of [
      ["the exact minimum", DEPOSIT],
      ["one Wei over the minimum", DEPOSIT + 1n],
      ["a high-precision overpayment", LARGE_DEPOSIT],
    ]) {
      it(`escrows ${label} on auction 0 without changing NFT or auction state`, async function () {
        const { house, nft, bidder, second, seller, houseAddress, auction } =
          await loadFixture(auctionFixture);
        expect(auction.auctionId).to.equal(0n);
        expect(auction.tokenId).to.equal(1n);
        expect(auction.highestBidder).to.equal(ethers.ZeroAddress);
        expect(auction.highestBid).to.equal(0n);
        expect(auction.status).to.equal(0n);

        const tx = await house.connect(bidder).commitBid(0n, HASH, { value });
        await expect(tx).to.changeEtherBalances([house, bidder, seller, second], [value, -value, 0n, 0n]);
        await expect(tx).to.emit(house, "BidCommitted").withArgs(0n, bidder.address, HASH, value);
        expect((await tx.wait()).logs).to.have.length(1);
        const record = await house.commitments(0n, bidder.address);
        expect(record.commitment).to.equal(HASH);
        expect(record.deposit).to.equal(value);
        expect(record.revealed).to.equal(false);
        expect(record.revealedBid).to.equal(0n);
        expect(await house.auctions(0n)).to.deep.equal(auction);
        expect(await house.getAuctionCount()).to.equal(1n);
        expect(await house.pendingReturns(0n, bidder.address)).to.equal(0n);
        expect(await house.pendingReturns(0n, seller.address)).to.equal(0n);
        expect(await nft.ownerOf(auction.tokenId)).to.equal(houseAddress);
      });
    }

    it("allows the seller to join two bidders with the smallest nonzero hash", async function () {
      const { house, seller, second } = await loadFixture(fundedFixture);
      await house.connect(second).commitBid(0n, OTHER_HASH, { value: DEPOSIT });
      const hash = ethers.toBeHex(1n, 32);
      await expect(house.connect(seller).commitBid(0n, hash, { value: DEPOSIT }))
        .to.emit(house, "BidCommitted").withArgs(0n, seller.address, hash, DEPOSIT);
      expect(await house.commitments(0n, seller.address)).to.deep.equal([hash, DEPOSIT, false, 0n]);
      expect(await ethers.provider.getBalance(house)).to.equal(3n * DEPOSIT);
    });

    it("isolates equal hashes, bidders and auction minimums while summing all deposits", async function () {
      const fixture = await loadFixture(fundedFixture);
      const { house, bidder, second, nft, seller, create, houseAddress, auction } = fixture;
      await house.connect(second).commitBid(0n, HASH, { value: LARGE_DEPOSIT });
      expect(await ethers.provider.getBalance(house)).to.equal(DEPOSIT + LARGE_DEPOSIT);

      await nft.mintAsset(seller.address, CID);
      await nft.approve(houseAddress, 2n);
      const minimum = DEPOSIT + 1n;
      await create({ tokenId: 2n, deposit: minimum });
      const next = await house.auctions(1n);
      await expectRejected(fixture, bidder, "InsufficientDeposit", { id: 1n, value: DEPOSIT });
      await house.connect(bidder).commitBid(1n, OTHER_HASH, { value: minimum });

      expect(await house.commitments(0n, bidder.address)).to.deep.equal([HASH, DEPOSIT, false, 0n]);
      expect(await house.commitments(0n, second.address)).to.deep.equal([HASH, LARGE_DEPOSIT, false, 0n]);
      expect(await house.commitments(1n, bidder.address)).to.deep.equal([OTHER_HASH, minimum, false, 0n]);
      expect(await house.commitments(1n, second.address)).to.deep.equal([ethers.ZeroHash, 0n, false, 0n]);
      expect(await ethers.provider.getBalance(house)).to.equal(DEPOSIT + LARGE_DEPOSIT + minimum);
      expect(await house.auctions(0n)).to.deep.equal(auction);
      expect(await house.auctions(1n)).to.deep.equal(next);
      expect(await house.pendingReturns(0n, second.address)).to.equal(0n);
      expect(await house.pendingReturns(1n, bidder.address)).to.equal(0n);
      expect(await nft.ownerOf(1n)).to.equal(houseAddress);
      expect(await nft.ownerOf(2n)).to.equal(houseAddress);
    });

    it("allows the same hash and bidder on a later auction with a one Wei minimum", async function () {
      const { house, nft, bidder, seller, houseAddress, auction, create } =
        await loadFixture(fundedFixture);
      await nft.mintAsset(seller.address, CID);
      await nft.approve(houseAddress, 2n);
      await create({ tokenId: 2n, deposit: 1n, commitDuration: COMMIT_DURATION * 2n });
      await time.setNextBlockTimestamp(auction.commitDeadline);
      const tx = await house.connect(bidder).commitBid(1n, HASH, { value: 1n });
      await expect(tx).to.emit(house, "BidCommitted").withArgs(1n, bidder.address, HASH, 1n);
      expect(await house.getPhase(0n)).to.equal(1n);
      expect(await house.getPhase(1n)).to.equal(0n);
      expect(await house.commitments(0n, bidder.address)).to.deep.equal([HASH, DEPOSIT, false, 0n]);
      expect(await house.commitments(1n, bidder.address)).to.deep.equal([HASH, 1n, false, 0n]);
      expect(await ethers.provider.getBalance(house)).to.equal(DEPOSIT + 1n);
    });

    it("rejects ID 0 before creation, even with an empty hash and no deposit", async function () {
      const { house, other } = await loadFixture(deployFixture);
      await expectRejected({ house, bidder: other }, other, "AuctionNotFound");
      await expectRejected({ house, bidder: other }, other, "AuctionNotFound", {
        hash: ethers.ZeroHash, value: 0n,
      });
    });

    for (const [label, error, inputs] of [
      ["the next uncreated ID", "AuctionNotFound", { id: 1n }],
      ["MaxUint256", "AuctionNotFound", { id: ethers.MaxUint256 }],
      ["a zero hash", "InvalidCommitment", { hash: ethers.ZeroHash }],
      ["zero ETH", "InsufficientDeposit", { value: 0n }],
      ["half the minimum", "InsufficientDeposit", { value: DEPOSIT / 2n }],
      ["one Wei below the minimum", "InsufficientDeposit", { value: DEPOSIT - 1n }],
    ]) {
      it(`rejects ${label} without changing existing escrow or emitting logs`, async function () {
        const fixture = await loadFixture(fundedFixture);
        await expectRejected(fixture, fixture.second, error, inputs);
      });
    }

    for (const [label, hash] of [["the same", HASH], ["a different", OTHER_HASH]]) {
      it(`preserves the original deposit on a repeat bid with ${label} hash`, async function () {
        const fixture = await loadFixture(fundedFixture);
        await expectRejected(fixture, fixture.bidder, "AlreadyCommitted", { hash, value: LARGE_DEPOSIT });
      });
    }

    it("checks phase before hash, hash before duplicate, and duplicate before deposit", async function () {
      const fixture = await loadFixture(fundedFixture);
      const { bidder, auction } = fixture;
      const empty = { hash: ethers.ZeroHash, value: 0n };
      await expectRejected(fixture, bidder, "InvalidCommitment", empty);
      await expectRejected(fixture, bidder, "AlreadyCommitted", { value: 0n });
      await time.setNextBlockTimestamp(auction.commitDeadline);
      await expectRejected(fixture, bidder, "NotInCommitPhase", empty);
    });

    it("accepts a transaction mined exactly one second before commitDeadline", async function () {
      const { house, bidder, auction } = await loadFixture(auctionFixture);
      const lastSecond = auction.commitDeadline - 1n;
      await time.setNextBlockTimestamp(lastSecond);
      const tx = await house.connect(bidder).commitBid(0n, HASH, { value: DEPOSIT });
      const block = await (await tx.wait()).getBlock();
      expect(BigInt(block.timestamp)).to.equal(lastSecond);
      expect(await house.getPhase(0n)).to.equal(0n);
      await expect(tx).to.emit(house, "BidCommitted").withArgs(0n, bidder.address, HASH, DEPOSIT);
    });

    for (const [label, deadline, offset, phase] of [
      ["at commitDeadline", "commitDeadline", 0n, 1n],
      ["one second into REVEAL", "commitDeadline", 1n, 1n],
      ["midway through REVEAL", "commitDeadline", REVEAL_DURATION / 2n, 1n],
      ["at revealDeadline", "revealDeadline", 0n, 2n],
      ["100 seconds after ENDED begins", "revealDeadline", 100n, 2n],
    ]) {
      it(`rejects a transaction mined ${label}`, async function () {
        const fixture = await loadFixture(fundedFixture);
        const target = fixture.auction[deadline] + offset;
        await time.setNextBlockTimestamp(target);
        const mined = await expectRejected(fixture, fixture.second, "NotInCommitPhase");
        expect(mined).to.equal(target);
        expect(await fixture.house.getPhase(0n)).to.equal(phase);
      });
    }

    async function statusFixture() {
      const [seller, bidder, second] = await ethers.getSigners();
      const house = await ethers.deployContract("AuctionPhaseHarness");
      const nft = await ethers.deployContract("AssetNFT");
      await Promise.all([house.waitForDeployment(), nft.waitForDeployment()]);
      await nft.mintAsset(seller.address, CID);
      await nft.approve(await house.getAddress(), 1n);
      await house.createAuction(
        await nft.getAddress(), 1n, PRICE, DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, CID
      );
      await house.connect(bidder).commitBid(0n, HASH, { value: DEPOSIT });
      return { house, bidder, second };
    }

    it("does not let the status harness create a phantom auction", async function () {
      const { house } = await loadFixture(statusFixture);
      await expect(house.setStatusForTest(1n, 2n)).to.be.revertedWith("Auction does not exist");
    });

    for (const [label, status, phase] of [
      ["CANCELLED", 2n, 0n], ["DISPUTED", 3n, 0n], ["SETTLED", 1n, 3n],
    ]) {
      it(`rejects ${label} before commitDeadline and after the reveal window`, async function () {
        const fixture = await loadFixture(statusFixture);
        const { house, second } = fixture;
        await house.setStatusForTest(0n, status);
        const auction = await house.auctions(0n);
        expect(auction.status).to.equal(status);
        expect(await house.getPhase(0n)).to.equal(phase);
        const mined = await expectRejected(fixture, second, "AuctionNotActive");
        expect(mined).to.be.lessThan(auction.commitDeadline);
        await time.setNextBlockTimestamp(auction.revealDeadline);
        const ended = await expectRejected(fixture, second, "AuctionNotActive");
        expect(ended).to.equal(auction.revealDeadline);
      });
    }

    describe("sealed calldata and frontend hash parity", function () {
      let computeBidCommitment;

      before(async function () {
        // Like CommitmentHash.test.js, support CI that only installs contracts dependencies.
        const frontendEthers = require("path").resolve(__dirname, "../../frontend/node_modules/ethers");
        if (require("fs").existsSync(frontendEthers)) {
          ({ computeBidCommitment } = await import("../../frontend/src/services/contractService.js"));
          expect(computeBidCommitment).to.be.a("function");
        }
      });

      for (const [label, amount, secret] of [
        ["standard bid", ethers.parseEther("1.5"), "local test secret"],
        ["high-precision Wei", 12345678901234567890123456789n, "precise bid"],
        ["Unicode secret and sub-reserve bid", 17n, "नीलामी-🔒-α"],
      ]) {
        it(`sends only the auction ID and packed hash for ${label}`, async function () {
          const { house, bidder, second } = await loadFixture(auctionFixture);
          const verifier = await ethers.deployContract("CommitmentHashVerifier");
          const hash = await verifier.computeCommitment(amount, secret, bidder.address);
          expect(await verifier.computeCommitment(amount, secret, second.address)).to.not.equal(hash);
          for (const address of [bidder.address, bidder.address.toLowerCase()]) {
            expect(ethers.solidityPackedKeccak256(
              ["uint256", "string", "address"], [amount, secret, address]
            )).to.equal(hash);
            if (computeBidCommitment) expect(computeBidCommitment(amount, secret, address)).to.equal(hash);
          }

          const tx = await house.connect(bidder).commitBid(0n, hash, { value: DEPOSIT });
          const selector = ethers.id("commitBid(uint256,bytes32)").slice(0, 10);
          expect(ethers.dataLength(tx.data)).to.equal(68);
          expect(tx.data).to.equal(ethers.concat([selector, ethers.toBeHex(0n, 32), hash]));
          await expect(tx).to.emit(house, "BidCommitted").withArgs(0n, bidder.address, hash, DEPOSIT);
          expect(await house.commitments(0n, bidder.address)).to.deep.equal([hash, DEPOSIT, false, 0n]);
        });
      }
    });

    it("reports commitBid gas for two distinct bidders on auction 0", async function () {
      const { house, bidder, second } = await loadFixture(auctionFixture);
      // Each transaction pays the minimum and supplies 32 nonzero hash bytes.
      const { version, settings } = require("hardhat").config.solidity.compilers[0];
      const { evmVersion, optimizer } = settings;
      console.log(`        Hardhat | solc ${version} | ${evmVersion} | optimizer ${optimizer.enabled} | runs ${optimizer.runs}`);
      console.log(`        Auction 0 | ${DEPOSIT} Wei each | 32 nonzero hash bytes`);
      for (const [label, sender, hash] of [["first", bidder, HASH], ["second", second, OTHER_HASH]]) {
        const tx = await house.connect(sender).commitBid(0n, hash, { value: DEPOSIT });
        const receipt = await tx.wait();
        expect(receipt.status).to.equal(1);
        console.log(`        commitBid | ${label} bidder | gasUsed = ${receipt.gasUsed}`);
      }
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
