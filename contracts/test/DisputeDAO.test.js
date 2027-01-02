const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

describe("DisputeDAO", function () {
  const ONE_ETH = ethers.parseEther("1");
  const CID = "ipfs://QmTestEvidenceCID1234567890";
  const VOTING_DURATION = 24n * 3600n;
  const VOTE = {
    NONE: 0,
    REFUND_BUYER: 1,
    RELEASE_SELLER: 2,
    SPLIT_FIFTY_FIFTY: 3,
  };

  async function deployWithJurors(count = 3) {
    const signers = await ethers.getSigners();
    const jurors = signers.slice(1, 1 + count);
    const buyer = signers[6];
    const seller = signers[7];
    const outsider = signers[8];
    const DisputeDAO = await ethers.getContractFactory("DisputeDAO");
    const dao = await DisputeDAO.deploy(jurors.map((j) => j.address));
    await dao.waitForDeployment();
    return { dao, daoAddress: await dao.getAddress(), jurors, buyer, seller, outsider };
  }

  async function threeJurorFixture() {
    return deployWithJurors(3);
  }

  async function fourJurorFixture() {
    return deployWithJurors(4);
  }

  async function fiveJurorFixture() {
    return deployWithJurors(5);
  }

  it("Initializes eligible jurors", async function () {
    const [, j1, j2, j3] = await ethers.getSigners();
    const DisputeDAO = await ethers.getContractFactory("DisputeDAO");
    const dao = await DisputeDAO.deploy([j1.address, j2.address, j3.address]);
    await dao.waitForDeployment();

    expect(await dao.isJuror(j1.address)).to.equal(true);
    expect(await dao.isJuror(j2.address)).to.equal(true);
    expect(await dao.isJuror(j3.address)).to.equal(true);
  });

  describe("Constructor validation and majority thresholds", function () {
    it("supports 3, 4, and 5 unique jurors with exact strict majority thresholds", async function () {
      for (const [count, expected] of [[3, 2n], [4, 3n], [5, 3n]]) {
        const { dao, jurors } = await deployWithJurors(count);
        expect(await dao.jurorCount()).to.equal(BigInt(count));
        expect(await dao.majorityThreshold()).to.equal(expected);
        for (const j of jurors) {
          expect(await dao.isJuror(j.address)).to.equal(true);
        }
      }
    });

    it("rejects fewer than 3 or more than 5 jurors", async function () {
      const signers = await ethers.getSigners();
      const DisputeDAO = await ethers.getContractFactory("DisputeDAO");
      await expect(DisputeDAO.deploy([])).to.be.revertedWithCustomError(DisputeDAO, "InvalidJurorCount");
      await expect(DisputeDAO.deploy([signers[1].address, signers[2].address]))
        .to.be.revertedWithCustomError(DisputeDAO, "InvalidJurorCount");
      await expect(DisputeDAO.deploy(signers.slice(1, 7).map((s) => s.address)))
        .to.be.revertedWithCustomError(DisputeDAO, "InvalidJurorCount");
    });

    it("rejects zero-address and duplicate jurors", async function () {
      const [, j1, j2] = await ethers.getSigners();
      const DisputeDAO = await ethers.getContractFactory("DisputeDAO");
      await expect(DisputeDAO.deploy([j1.address, ethers.ZeroAddress, j2.address]))
        .to.be.revertedWithCustomError(DisputeDAO, "ZeroAddress");
      await expect(DisputeDAO.deploy([j1.address, j2.address, j1.address]))
        .to.be.revertedWithCustomError(DisputeDAO, "DuplicateJuror");
    });
  });

  describe("openDispute validation and escrow", function () {
    it("opens dispute ID 0 referencing auction ID 0 with accurate fields and emits DisputeOpened", async function () {
      const { dao, daoAddress, buyer, seller } = await loadFixture(threeJurorFixture);

      const tx = await dao.connect(buyer).openDispute(0n, seller.address, CID, { value: ONE_ETH });
      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt.blockNumber);
      const expectedDeadline = BigInt(block.timestamp) + VOTING_DURATION;

      console.log(`    [Gas] openDispute(): ${receipt.gasUsed.toString()}`);

      const d = await dao.disputes(0n);
      expect(d.auctionId).to.equal(0n);
      expect(d.buyer).to.equal(buyer.address);
      expect(d.seller).to.equal(seller.address);
      expect(d.escrowedAmount).to.equal(ONE_ETH);
      expect(d.evidenceCID).to.equal(CID);
      expect(d.votesForBuyer).to.equal(0n);
      expect(d.votesForSeller).to.equal(0n);
      expect(d.votesForSplit).to.equal(0n);
      expect(d.deadline).to.equal(expectedDeadline);
      expect(d.resolved).to.equal(false);
      expect(await dao.nextDisputeId()).to.equal(1n);
      expect(await ethers.provider.getBalance(daoAddress)).to.equal(ONE_ETH);

      await expect(tx).to.emit(dao, "DisputeOpened").withArgs(0n, 0n, buyer.address, CID);
    });

    it("rejects zero escrow, zero seller, buyer==seller, and empty/whitespace CID", async function () {
      const { dao, daoAddress, buyer, seller } = await loadFixture(threeJurorFixture);

      await expect(dao.connect(buyer).openDispute(0n, seller.address, CID, { value: 0n }))
        .to.be.revertedWithCustomError(dao, "ZeroEscrowAmount");
      await expect(dao.connect(buyer).openDispute(0n, ethers.ZeroAddress, CID, { value: ONE_ETH }))
        .to.be.revertedWithCustomError(dao, "ZeroAddress");
      await expect(dao.connect(buyer).openDispute(0n, buyer.address, CID, { value: ONE_ETH }))
        .to.be.revertedWithCustomError(dao, "SameBuyerAndSeller");
      for (const badCid of ["", "   ", "\t\n\r"]) {
        await expect(dao.connect(buyer).openDispute(0n, seller.address, badCid, { value: ONE_ETH }))
          .to.be.revertedWithCustomError(dao, "EmptyEvidenceCID");
      }
      expect(await dao.nextDisputeId()).to.equal(0n);
      expect(await ethers.provider.getBalance(daoAddress)).to.equal(0n);
    });

    it("allows multiple independent disputes even referencing the same auction ID", async function () {
      const { dao, daoAddress, buyer, seller } = await loadFixture(threeJurorFixture);
      await dao.connect(buyer).openDispute(0n, seller.address, "ipfs://d0", { value: ONE_ETH });
      await dao.connect(buyer).openDispute(0n, seller.address, "ipfs://d1", { value: ONE_ETH * 2n });

      expect(await dao.nextDisputeId()).to.equal(2n);
      expect((await dao.disputes(0n)).escrowedAmount).to.equal(ONE_ETH);
      expect((await dao.disputes(1n)).escrowedAmount).to.equal(ONE_ETH * 2n);
      expect(await ethers.provider.getBalance(daoAddress)).to.equal(ONE_ETH * 3n);
    });
  });

  describe("castVote integrity and deadline boundaries", function () {
    it("records valid votes for all choices, emits VoteCast, and rejects invalid/unauthorized/duplicate votes", async function () {
      const { dao, jurors, buyer, seller, outsider } = await loadFixture(threeJurorFixture);
      await dao.connect(buyer).openDispute(0n, seller.address, CID, { value: ONE_ETH });

      await expect(dao.connect(outsider).castVote(0n, VOTE.REFUND_BUYER))
        .to.be.revertedWithCustomError(dao, "NotRegisteredJuror");
      await expect(dao.connect(jurors[0]).castVote(99n, VOTE.REFUND_BUYER))
        .to.be.revertedWithCustomError(dao, "DisputeDoesNotExist");
      await expect(dao.connect(jurors[0]).castVote(0n, VOTE.NONE))
        .to.be.revertedWithCustomError(dao, "InvalidVoteChoice");

      const tx0 = await dao.connect(jurors[0]).castVote(0n, VOTE.REFUND_BUYER);
      const r0 = await tx0.wait();
      console.log(`    [Gas] castVote(): ${r0.gasUsed.toString()}`);

      await expect(tx0).to.emit(dao, "VoteCast").withArgs(0n, jurors[0].address, VOTE.REFUND_BUYER);
      await dao.connect(jurors[1]).castVote(0n, VOTE.RELEASE_SELLER);
      await dao.connect(jurors[2]).castVote(0n, VOTE.SPLIT_FIFTY_FIFTY);

      await expect(dao.connect(jurors[0]).castVote(0n, VOTE.RELEASE_SELLER))
        .to.be.revertedWithCustomError(dao, "AlreadyVoted");

      const d = await dao.disputes(0n);
      expect(d.votesForBuyer).to.equal(1n);
      expect(d.votesForSeller).to.equal(1n);
      expect(d.votesForSplit).to.equal(1n);
      expect(await dao.jurorVotes(0n, jurors[0].address)).to.equal(VOTE.REFUND_BUYER);
    });

    it("accepts a vote 1 second before deadline and rejects at exact deadline", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(threeJurorFixture);
      await dao.connect(buyer).openDispute(0n, seller.address, CID, { value: ONE_ETH });
      const d = await dao.disputes(0n);

      await time.setNextBlockTimestamp(d.deadline - 1n);
      await dao.connect(jurors[0]).castVote(0n, VOTE.REFUND_BUYER);
      expect((await dao.disputes(0n)).votesForBuyer).to.equal(1n);

      await time.setNextBlockTimestamp(d.deadline);
      await expect(dao.connect(jurors[1]).castVote(0n, VOTE.REFUND_BUYER))
        .to.be.revertedWithCustomError(dao, "VotingClosed");
      expect((await dao.disputes(0n)).votesForBuyer).to.equal(1n);
    });

    it("keeps voting isolated across separate disputes and rejects voting after resolution", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(threeJurorFixture);
      await dao.connect(buyer).openDispute(0n, seller.address, "ipfs://d0", { value: ONE_ETH });
      await dao.connect(buyer).openDispute(1n, seller.address, "ipfs://d1", { value: ONE_ETH });

      await dao.connect(jurors[0]).castVote(0n, VOTE.REFUND_BUYER);
      await dao.connect(jurors[1]).castVote(0n, VOTE.REFUND_BUYER);
      await dao.connect(buyer).resolveDispute(0n);

      await expect(dao.connect(jurors[2]).castVote(0n, VOTE.RELEASE_SELLER))
        .to.be.revertedWithCustomError(dao, "DisputeAlreadyResolved");
      await dao.connect(jurors[0]).castVote(1n, VOTE.RELEASE_SELLER);
      expect((await dao.disputes(1n)).votesForSeller).to.equal(1n);
    });
  });

  describe("Resolution, strict majority, fallback, and odd splits", function () {
    it("resolves REFUND_BUYER before deadline with 2/3 majority and lets buyer withdraw", async function () {
      const { dao, jurors, buyer, seller, outsider } = await loadFixture(threeJurorFixture);
      await dao.connect(buyer).openDispute(0n, seller.address, CID, { value: ONE_ETH });

      await dao.connect(jurors[0]).castVote(0n, VOTE.REFUND_BUYER);
      await expect(dao.connect(outsider).resolveDispute(0n))
        .to.be.revertedWithCustomError(dao, "ResolutionNotReady");

      await dao.connect(jurors[1]).castVote(0n, VOTE.REFUND_BUYER);
      const rTx = await dao.connect(outsider).resolveDispute(0n);
      const rReceipt = await rTx.wait();
      console.log(`    [Gas] resolveDispute(): ${rReceipt.gasUsed.toString()}`);

      await expect(rTx).to.emit(dao, "DisputeResolved").withArgs(0n, VOTE.REFUND_BUYER);
      expect(await dao.pendingDisputePayouts(0n, buyer.address)).to.equal(ONE_ETH);
      expect(await dao.pendingDisputePayouts(0n, seller.address)).to.equal(0n);

      await expect(dao.connect(outsider).resolveDispute(0n))
        .to.be.revertedWithCustomError(dao, "DisputeAlreadyResolved");
      await expect(dao.connect(seller).withdrawDisputePayout(0n))
        .to.be.revertedWithCustomError(dao, "NoPendingPayout");

      const wTx = await dao.connect(buyer).withdrawDisputePayout(0n);
      const wReceipt = await wTx.wait();
      console.log(`    [Gas] withdrawDisputePayout(): ${wReceipt.gasUsed.toString()}`);

      await expect(wTx).to.emit(dao, "DisputePayoutWithdrawn").withArgs(0n, buyer.address, ONE_ETH);
      expect(await dao.pendingDisputePayouts(0n, buyer.address)).to.equal(0n);
      await expect(dao.connect(buyer).withdrawDisputePayout(0n))
        .to.be.revertedWithCustomError(dao, "NoPendingPayout");
    });

    it("resolves RELEASE_SELLER after the voting deadline when strict majority exists", async function () {
      const { dao, jurors, buyer, seller, outsider } = await loadFixture(threeJurorFixture);
      await dao.connect(buyer).openDispute(0n, seller.address, CID, { value: ONE_ETH });
      const d = await dao.disputes(0n);

      await dao.connect(jurors[0]).castVote(0n, VOTE.RELEASE_SELLER);
      await dao.connect(jurors[1]).castVote(0n, VOTE.RELEASE_SELLER);
      await time.increaseTo(d.deadline + 10n);

      await expect(dao.connect(outsider).resolveDispute(0n))
        .to.emit(dao, "DisputeResolved").withArgs(0n, VOTE.RELEASE_SELLER);
      expect(await dao.pendingDisputePayouts(0n, seller.address)).to.equal(ONE_ETH);
      await dao.connect(seller).withdrawDisputePayout(0n);
      expect(await dao.pendingDisputePayouts(0n, seller.address)).to.equal(0n);
    });

    it("splits odd escrow amounts deterministically with the extra 1 Wei going to the buyer", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(threeJurorFixture);
      const oddAmount = 1001n;
      await dao.connect(buyer).openDispute(0n, seller.address, CID, { value: oddAmount });
      await dao.connect(jurors[0]).castVote(0n, VOTE.SPLIT_FIFTY_FIFTY);
      await dao.connect(jurors[1]).castVote(0n, VOTE.SPLIT_FIFTY_FIFTY);

      await expect(dao.resolveDispute(0n))
        .to.emit(dao, "DisputeResolved").withArgs(0n, VOTE.SPLIT_FIFTY_FIFTY);
      expect(await dao.pendingDisputePayouts(0n, buyer.address)).to.equal(501n);
      expect(await dao.pendingDisputePayouts(0n, seller.address)).to.equal(500n);
    });

    it("requires 3/4 strict majority (rejects 2/4 half-tie) and 3/5 majority", async function () {
      const four = await loadFixture(fourJurorFixture);
      await four.dao.connect(four.buyer).openDispute(0n, four.seller.address, CID, { value: ONE_ETH });
      await four.dao.connect(four.jurors[0]).castVote(0n, VOTE.RELEASE_SELLER);
      await four.dao.connect(four.jurors[1]).castVote(0n, VOTE.RELEASE_SELLER);
      await expect(four.dao.resolveDispute(0n))
        .to.be.revertedWithCustomError(four.dao, "ResolutionNotReady");
      await four.dao.connect(four.jurors[2]).castVote(0n, VOTE.RELEASE_SELLER);
      await expect(four.dao.resolveDispute(0n))
        .to.emit(four.dao, "DisputeResolved").withArgs(0n, VOTE.RELEASE_SELLER);

      const five = await loadFixture(fiveJurorFixture);
      await five.dao.connect(five.buyer).openDispute(0n, five.seller.address, CID, { value: ONE_ETH });
      await five.dao.connect(five.jurors[0]).castVote(0n, VOTE.REFUND_BUYER);
      await five.dao.connect(five.jurors[1]).castVote(0n, VOTE.REFUND_BUYER);
      await five.dao.connect(five.jurors[2]).castVote(0n, VOTE.RELEASE_SELLER);
      await five.dao.connect(five.jurors[3]).castVote(0n, VOTE.SPLIT_FIFTY_FIFTY);
      // 2-1-1 is a plurality, NOT a strict majority of 5 (needs 3).
      await expect(five.dao.resolveDispute(0n))
        .to.be.revertedWithCustomError(five.dao, "ResolutionNotReady");
      await five.dao.connect(five.jurors[4]).castVote(0n, VOTE.REFUND_BUYER);
      await expect(five.dao.resolveDispute(0n))
        .to.emit(five.dao, "DisputeResolved").withArgs(0n, VOTE.REFUND_BUYER);
    });

    it("falls back to refunding buyer with VoteChoice.NONE after deadline on zero votes or ties", async function () {
      const { dao, jurors, buyer, seller, outsider } = await loadFixture(threeJurorFixture);
      await dao.connect(buyer).openDispute(0n, seller.address, "ipfs://zero", { value: ONE_ETH });
      await dao.connect(buyer).openDispute(1n, seller.address, "ipfs://tie", { value: ONE_ETH * 2n });

      await dao.connect(jurors[0]).castVote(1n, VOTE.REFUND_BUYER);
      await dao.connect(jurors[1]).castVote(1n, VOTE.RELEASE_SELLER);
      await dao.connect(jurors[2]).castVote(1n, VOTE.SPLIT_FIFTY_FIFTY);

      const d0 = await dao.disputes(0n);
      await time.increaseTo(d0.deadline);

      await expect(dao.connect(outsider).resolveDispute(0n))
        .to.emit(dao, "DisputeResolved").withArgs(0n, VOTE.NONE);
      await expect(dao.connect(outsider).resolveDispute(1n))
        .to.emit(dao, "DisputeResolved").withArgs(1n, VOTE.NONE);

      expect(await dao.pendingDisputePayouts(0n, buyer.address)).to.equal(ONE_ETH);
      expect(await dao.pendingDisputePayouts(1n, buyer.address)).to.equal(ONE_ETH * 2n);
    });
  });

  describe("Adversarial payout protection and escrow isolation", function () {
    it("preserves balance on failed ETH transfer and does not block seller withdrawal on a split", async function () {
      const { dao, daoAddress, jurors, seller } = await loadFixture(threeJurorFixture);
      const badBuyer = await ethers.deployContract("RevertingDisputeReceiver");
      await badBuyer.waitForDeployment();
      const badBuyerAddr = await badBuyer.getAddress();

      await badBuyer.open(daoAddress, 0n, seller.address, CID, { value: ONE_ETH });
      await dao.connect(jurors[0]).castVote(0n, VOTE.SPLIT_FIFTY_FIFTY);
      await dao.connect(jurors[1]).castVote(0n, VOTE.SPLIT_FIFTY_FIFTY);
      await dao.resolveDispute(0n);

      await expect(badBuyer.attemptWithdraw(daoAddress, 0n))
        .to.be.revertedWithCustomError(dao, "PayoutTransferFailed");
      expect(await dao.pendingDisputePayouts(0n, badBuyerAddr)).to.equal(ONE_ETH / 2n);

      await dao.connect(seller).withdrawDisputePayout(0n);
      expect(await dao.pendingDisputePayouts(0n, seller.address)).to.equal(0n);
      expect(await ethers.provider.getBalance(daoAddress)).to.equal(ONE_ETH / 2n);
    });

    it("blocks reentrant withdrawDisputePayout attempts", async function () {
      const { dao, daoAddress, jurors, seller } = await loadFixture(threeJurorFixture);
      const attacker = await ethers.deployContract("ReentrantDisputeReceiver");
      await attacker.waitForDeployment();

      await attacker.open(daoAddress, 0n, seller.address, CID, { value: ONE_ETH });
      await dao.connect(jurors[0]).castVote(0n, VOTE.REFUND_BUYER);
      await dao.connect(jurors[1]).castVote(0n, VOTE.REFUND_BUYER);
      await dao.resolveDispute(0n);

      await attacker.triggerWithdraw();
      expect(await attacker.attemptedReentry()).to.equal(true);
      expect(await attacker.reentrySucceeded()).to.equal(false);
      expect(await ethers.provider.getBalance(daoAddress)).to.equal(0n);
      expect(await ethers.provider.getBalance(await attacker.getAddress())).to.equal(ONE_ETH);
    });

    it("keeps unrelated dispute escrow intact when another dispute resolves and withdraws", async function () {
      const { dao, daoAddress, jurors, buyer, seller } = await loadFixture(threeJurorFixture);
      await dao.connect(buyer).openDispute(0n, seller.address, "ipfs://d0", { value: ONE_ETH });
      await dao.connect(buyer).openDispute(1n, seller.address, "ipfs://d1", { value: ONE_ETH * 3n });

      await dao.connect(jurors[0]).castVote(0n, VOTE.RELEASE_SELLER);
      await dao.connect(jurors[1]).castVote(0n, VOTE.RELEASE_SELLER);
      await dao.resolveDispute(0n);
      await dao.connect(seller).withdrawDisputePayout(0n);

      expect(await ethers.provider.getBalance(daoAddress)).to.equal(ONE_ETH * 3n);
      expect((await dao.disputes(1n)).resolved).to.equal(false);
      expect((await dao.disputes(1n)).escrowedAmount).to.equal(ONE_ETH * 3n);
    });
  });
});
