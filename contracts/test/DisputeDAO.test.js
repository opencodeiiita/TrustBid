const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const NONE = 0;
const REFUND_BUYER = 1;
const RELEASE_SELLER = 2;
const SPLIT = 3;

const DAY = 24 * 60 * 60;
const ONE = ethers.parseEther("1");
const CID = "ipfs://QmDummyEvidence";
const AUCTION_ID = 7;

describe("DisputeDAO", function () {
  async function deploy(jurorCount) {
    const signers = await ethers.getSigners();
    const [buyer, seller, outsider] = signers;
    const jurors = signers.slice(3, 3 + jurorCount);
    const DisputeDAO = await ethers.getContractFactory("DisputeDAO");
    const dao = await DisputeDAO.deploy(jurors.map((j) => j.address));
    await dao.waitForDeployment();
    return { DisputeDAO, dao, buyer, seller, outsider, jurors };
  }

  const three = () => deploy(3);
  const four = () => deploy(4);
  const five = () => deploy(5);
  const fixtures = { 3: three, 4: four, 5: five };

  async function open(ctx, { value = ONE } = {}) {
    const id = await ctx.dao.nextDisputeId();
    await ctx.dao.connect(ctx.buyer).openDispute(AUCTION_ID, ctx.seller.address, CID, { value });
    return id;
  }

  async function vote(ctx, id, choices) {
    for (let i = 0; i < choices.length; i++) {
      await ctx.dao.connect(ctx.jurors[i]).castVote(id, choices[i]);
    }
  }

  async function tally(ctx, id) {
    const d = await ctx.dao.disputes(id);
    return [d.votesForBuyer, d.votesForSeller, d.votesForSplit];
  }

  async function payouts(ctx, id) {
    return [
      await ctx.dao.pendingDisputePayouts(id, ctx.buyer.address),
      await ctx.dao.pendingDisputePayouts(id, ctx.seller.address),
    ];
  }

  describe("juror registration", function () {
    it("Initializes eligible jurors", async function () {
      const ctx = await loadFixture(three);
      for (const juror of ctx.jurors) {
        expect(await ctx.dao.isJuror(juror.address)).to.equal(true);
      }
      expect(await ctx.dao.isJuror(ctx.outsider.address)).to.equal(false);
    });

    for (const count of [3, 4, 5]) {
      it(`records ${count} jurors`, async function () {
        const ctx = await loadFixture(fixtures[count]);
        expect(await ctx.dao.jurorCount()).to.equal(count);
      });
    }

    for (const count of [0, 2, 6]) {
      it(`rejects ${count} jurors`, async function () {
        const { DisputeDAO } = await loadFixture(three);
        const signers = await ethers.getSigners();
        const list = signers.slice(0, count).map((s) => s.address);
        await expect(DisputeDAO.deploy(list)).to.be.revertedWithCustomError(DisputeDAO, "InvalidJurorCount");
      });
    }

    it("rejects a duplicate juror", async function () {
      const { DisputeDAO, jurors } = await loadFixture(three);
      const list = [jurors[0].address, jurors[1].address, jurors[0].address];
      await expect(DisputeDAO.deploy(list)).to.be.revertedWithCustomError(DisputeDAO, "DuplicateJuror");
    });

    it("rejects the zero address", async function () {
      const { DisputeDAO, jurors } = await loadFixture(three);
      const list = [jurors[0].address, ethers.ZeroAddress, jurors[1].address];
      await expect(DisputeDAO.deploy(list)).to.be.revertedWithCustomError(DisputeDAO, "InvalidJuror");
    });
  });

  describe("openDispute", function () {
    it("starts IDs at 0, accepts auction 0 and stores every field", async function () {
      const ctx = await loadFixture(three);
      const dao = ctx.dao.connect(ctx.buyer);
      const seller = ctx.seller.address;
      expect(await dao.nextDisputeId()).to.equal(0);
      expect(await dao.openDispute.staticCall(0, seller, CID, { value: ONE })).to.equal(0);

      const tx = await dao.openDispute(0, seller, CID, { value: ONE });
      await expect(tx).to.emit(ctx.dao, "DisputeOpened").withArgs(0, 0, ctx.buyer.address, CID);
      await expect(tx).to.changeEtherBalances([ctx.buyer, ctx.dao], [-ONE, ONE]);

      const block = await ethers.provider.getBlock((await tx.wait()).blockNumber);
      const d = await dao.disputes(0);
      expect(d.auctionId).to.equal(0);
      expect(d.buyer).to.equal(ctx.buyer.address);
      expect(d.seller).to.equal(seller);
      expect(d.escrowedAmount).to.equal(ONE);
      expect(d.evidenceCID).to.equal(CID);
      expect(await tally(ctx, 0)).to.deep.equal([0n, 0n, 0n]);
      expect(d.deadline).to.equal(block.timestamp + DAY);
      expect(d.resolved).to.equal(false);
      expect(await dao.VOTING_DURATION()).to.equal(DAY);
      expect(await dao.nextDisputeId()).to.equal(1);
    });

    it("rejects zero escrow, an invalid seller and blank evidence", async function () {
      const ctx = await loadFixture(three);
      const dao = ctx.dao.connect(ctx.buyer);
      const seller = ctx.seller.address;
      const value = ONE;

      await expect(dao.openDispute(1, seller, CID)).to.be.revertedWithCustomError(dao, "EmptyEscrow");
      await expect(dao.openDispute(1, ethers.ZeroAddress, CID, { value })).to.be.revertedWithCustomError(dao, "InvalidSeller");
      await expect(dao.openDispute(1, ctx.buyer.address, CID, { value })).to.be.revertedWithCustomError(dao, "InvalidSeller");
      for (const blank of ["", " ", "    ", "\t", "\n", "\v\f\r", " \t \n "]) {
        await expect(dao.openDispute(1, seller, blank, { value })).to.be.revertedWithCustomError(dao, "EmptyEvidence");
      }
      expect(await dao.nextDisputeId()).to.equal(0);
    });

    it("keeps evidence with surrounding whitespace unchanged", async function () {
      const ctx = await loadFixture(three);
      await ctx.dao.openDispute(1, ctx.seller.address, "  Qm x  ", { value: 1 });
      expect((await ctx.dao.disputes(0)).evidenceCID).to.equal("  Qm x  ");
    });

    it("treats the characters on either side of the whitespace range as text", async function () {
      const ctx = await loadFixture(three);
      for (const cid of ["\b", "\u000e"]) {
        await expect(ctx.dao.openDispute(1, ctx.seller.address, cid, { value: 1 })).to.emit(ctx.dao, "DisputeOpened");
      }
    });

    it("keeps separate records for the same parties and auction", async function () {
      const ctx = await loadFixture(three);
      const first = await open(ctx, { value: 5n });
      const second = await open(ctx, { value: 9n });
      expect([first, second]).to.deep.equal([0n, 1n]);
      expect((await ctx.dao.disputes(first)).escrowedAmount).to.equal(5);
      expect((await ctx.dao.disputes(second)).escrowedAmount).to.equal(9);
    });
  });

  describe("castVote", function () {
    it("counts each outcome, stores the vote and emits", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      for (const [i, choice] of [REFUND_BUYER, RELEASE_SELLER, SPLIT].entries()) {
        const juror = ctx.jurors[i];
        await expect(ctx.dao.connect(juror).castVote(id, choice))
          .to.emit(ctx.dao, "VoteCast")
          .withArgs(id, juror.address, choice);
        expect(await ctx.dao.jurorVotes(id, juror.address)).to.equal(choice);
      }
      expect(await tally(ctx, id)).to.deep.equal([1n, 1n, 1n]);
    });

    it("rejects non-jurors, including the buyer and seller", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      for (const account of [ctx.buyer, ctx.seller, ctx.outsider]) {
        await expect(ctx.dao.connect(account).castVote(id, REFUND_BUYER)).to.be.revertedWithCustomError(ctx.dao, "NotJuror");
      }
      expect(await tally(ctx, id)).to.deep.equal([0n, 0n, 0n]);
    });

    it("rejects NONE and values outside the enum", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      const dao = ctx.dao.connect(ctx.jurors[0]);
      await expect(dao.castVote(id, NONE)).to.be.revertedWithCustomError(dao, "InvalidVoteChoice");
      await expect(dao.castVote(id, 4)).to.be.reverted;
      expect(await tally(ctx, id)).to.deep.equal([0n, 0n, 0n]);
    });

    it("does not let a juror vote twice or change a vote", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      await vote(ctx, id, [REFUND_BUYER]);
      const dao = ctx.dao.connect(ctx.jurors[0]);
      for (const choice of [REFUND_BUYER, RELEASE_SELLER]) {
        await expect(dao.castVote(id, choice)).to.be.revertedWithCustomError(dao, "AlreadyVoted");
      }
      expect(await dao.jurorVotes(id, ctx.jurors[0].address)).to.equal(REFUND_BUYER);
      expect(await tally(ctx, id)).to.deep.equal([1n, 0n, 0n]);
    });

    it("rejects a missing dispute and a resolved one", async function () {
      const ctx = await loadFixture(three);
      const dao = ctx.dao.connect(ctx.jurors[2]);
      await expect(dao.castVote(0, REFUND_BUYER)).to.be.revertedWithCustomError(dao, "DisputeNotFound");

      const id = await open(ctx);
      await vote(ctx, id, [REFUND_BUYER, REFUND_BUYER]);
      await ctx.dao.resolveDispute(id);
      await expect(dao.castVote(id, REFUND_BUYER)).to.be.revertedWithCustomError(dao, "DisputeAlreadyResolved");
    });

    it("accepts a vote one second before the deadline", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      const { deadline } = await ctx.dao.disputes(id);

      await time.setNextBlockTimestamp(deadline - 1n);
      const receipt = await (await ctx.dao.connect(ctx.jurors[0]).castVote(id, SPLIT)).wait();
      expect((await ethers.provider.getBlock(receipt.blockNumber)).timestamp).to.equal(deadline - 1n);
    });

    it("rejects a vote at exactly the deadline", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      const { deadline } = await ctx.dao.disputes(id);

      await time.setNextBlockTimestamp(deadline);
      await expect(ctx.dao.connect(ctx.jurors[0]).castVote(id, SPLIT)).to.be.revertedWithCustomError(ctx.dao, "VotingClosed");
      expect(await tally(ctx, id)).to.deep.equal([0n, 0n, 0n]);
    });

    it("keeps votes independent between disputes", async function () {
      const ctx = await loadFixture(three);
      const first = await open(ctx);
      const second = await open(ctx);
      await vote(ctx, first, [REFUND_BUYER]);
      await vote(ctx, second, [RELEASE_SELLER]);
      expect(await tally(ctx, first)).to.deep.equal([1n, 0n, 0n]);
      expect(await tally(ctx, second)).to.deep.equal([0n, 1n, 0n]);
    });
  });

  describe("strict majority", function () {
    const thresholds = { 3: 2, 4: 3, 5: 3 };

    for (const count of [3, 4, 5]) {
      for (const choice of [REFUND_BUYER, RELEASE_SELLER, SPLIT]) {
        it(`${count} jurors need ${thresholds[count]} votes for outcome ${choice}`, async function () {
          const ctx = await loadFixture(fixtures[count]);
          const id = await open(ctx);
          const needed = thresholds[count];
          await vote(ctx, id, Array(needed - 1).fill(choice));
          await expect(ctx.dao.resolveDispute(id)).to.be.revertedWithCustomError(ctx.dao, "NoMajorityYet");

          await ctx.dao.connect(ctx.jurors[needed - 1]).castVote(id, choice);
          await expect(ctx.dao.resolveDispute(id)).to.emit(ctx.dao, "DisputeResolved").withArgs(id, choice);
        });
      }
    }

    it("does not accept exactly half of four jurors", async function () {
      const ctx = await loadFixture(four);
      const id = await open(ctx);
      await vote(ctx, id, [RELEASE_SELLER, RELEASE_SELLER, SPLIT, SPLIT]);
      await expect(ctx.dao.resolveDispute(id)).to.be.revertedWithCustomError(ctx.dao, "NoMajorityYet");
    });

    it("does not accept a plurality, or a majority of only those who voted", async function () {
      const ctx = await loadFixture(five);
      const plurality = await open(ctx);
      await vote(ctx, plurality, [RELEASE_SELLER, RELEASE_SELLER, REFUND_BUYER, SPLIT]);
      await expect(ctx.dao.resolveDispute(plurality)).to.be.revertedWithCustomError(ctx.dao, "NoMajorityYet");

      const turnout = await open(ctx);
      await vote(ctx, turnout, [RELEASE_SELLER, RELEASE_SELLER]);
      await expect(ctx.dao.resolveDispute(turnout)).to.be.revertedWithCustomError(ctx.dao, "NoMajorityYet");
    });
  });

  describe("resolveDispute", function () {
    const odd = ONE + 1n;
    const cases = [
      ["refunds the buyer", REFUND_BUYER, [odd, 0n]],
      ["releases to the seller", RELEASE_SELLER, [0n, odd]],
      ["splits with the odd wei to the buyer", SPLIT, [ONE / 2n + 1n, ONE / 2n]],
    ];

    for (const [name, choice, expected] of cases) {
      it(`${name} without moving ETH`, async function () {
        const ctx = await loadFixture(three);
        const id = await open(ctx, { value: odd });
        await vote(ctx, id, [choice, choice]);

        const tx = await ctx.dao.connect(ctx.outsider).resolveDispute(id);
        await expect(tx).to.emit(ctx.dao, "DisputeResolved").withArgs(id, choice);
        await expect(tx).to.changeEtherBalances([ctx.dao, ctx.buyer, ctx.seller], [0n, 0n, 0n]);

        expect(await payouts(ctx, id)).to.deep.equal(expected);
        const d = await ctx.dao.disputes(id);
        expect(d.resolved).to.equal(true);
        expect(d.escrowedAmount).to.equal(odd);
      });
    }

    it("gives a single wei split to the buyer", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx, { value: 1n });
      await vote(ctx, id, [SPLIT, SPLIT]);
      await ctx.dao.resolveDispute(id);
      expect(await payouts(ctx, id)).to.deep.equal([1n, 0n]);
    });

    it("honours a majority after the deadline", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      await vote(ctx, id, [RELEASE_SELLER, RELEASE_SELLER]);
      await time.increase(10 * DAY);
      await expect(ctx.dao.resolveDispute(id)).to.emit(ctx.dao, "DisputeResolved").withArgs(id, RELEASE_SELLER);
      expect(await payouts(ctx, id)).to.deep.equal([0n, ONE]);
    });

    it("cannot fall back one second early, but can at the deadline", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      const { deadline } = await ctx.dao.disputes(id);

      await time.setNextBlockTimestamp(deadline - 1n);
      await expect(ctx.dao.resolveDispute(id)).to.be.revertedWithCustomError(ctx.dao, "NoMajorityYet");

      await time.setNextBlockTimestamp(deadline);
      await expect(ctx.dao.connect(ctx.outsider).resolveDispute(id)).to.emit(ctx.dao, "DisputeResolved").withArgs(id, NONE);
      expect(await payouts(ctx, id)).to.deep.equal([ONE, 0n]);
    });

    it("refunds the buyer when the vote is tied at the deadline", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      await vote(ctx, id, [REFUND_BUYER, RELEASE_SELLER, SPLIT]);
      await time.increase(DAY);
      await expect(ctx.dao.resolveDispute(id)).to.emit(ctx.dao, "DisputeResolved").withArgs(id, NONE);
      expect(await payouts(ctx, id)).to.deep.equal([ONE, 0n]);
    });

    it("rejects a missing dispute and a second resolution", async function () {
      const ctx = await loadFixture(three);
      await expect(ctx.dao.resolveDispute(0)).to.be.revertedWithCustomError(ctx.dao, "DisputeNotFound");

      const id = await open(ctx);
      await time.increase(DAY);
      await ctx.dao.resolveDispute(id);
      await expect(ctx.dao.resolveDispute(id)).to.be.revertedWithCustomError(ctx.dao, "DisputeAlreadyResolved");
    });
  });

  describe("withdrawDisputePayout", function () {
    it("pays each side of a split once and emits", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx, { value: ONE + 1n });
      await vote(ctx, id, [SPLIT, SPLIT]);
      await ctx.dao.resolveDispute(id);

      for (const [account, amount] of [[ctx.buyer, ONE / 2n + 1n], [ctx.seller, ONE / 2n]]) {
        const dao = ctx.dao.connect(account);
        const tx = await dao.withdrawDisputePayout(id);
        await expect(tx).to.emit(ctx.dao, "DisputePayoutWithdrawn").withArgs(id, account.address, amount);
        await expect(tx).to.changeEtherBalances([account, ctx.dao], [amount, -amount]);
        await expect(dao.withdrawDisputePayout(id)).to.be.revertedWithCustomError(dao, "NothingToWithdraw");
      }
      expect(await ethers.provider.getBalance(ctx.dao)).to.equal(0);
    });

    it("rejects claims before resolution and from anyone not owed", async function () {
      const ctx = await loadFixture(three);
      const id = await open(ctx);
      const asBuyer = ctx.dao.connect(ctx.buyer);
      await expect(asBuyer.withdrawDisputePayout(id)).to.be.revertedWithCustomError(ctx.dao, "NothingToWithdraw");
      await expect(asBuyer.withdrawDisputePayout(99)).to.be.revertedWithCustomError(ctx.dao, "NothingToWithdraw");

      await vote(ctx, id, [RELEASE_SELLER, RELEASE_SELLER]);
      await ctx.dao.resolveDispute(id);
      for (const account of [ctx.buyer, ctx.outsider, ctx.jurors[0]]) {
        await expect(ctx.dao.connect(account).withdrawDisputePayout(id)).to.be.revertedWithCustomError(ctx.dao, "NothingToWithdraw");
      }
      expect(await payouts(ctx, id)).to.deep.equal([0n, ONE]);
    });
  });

  describe("hostile recipients and accounting", function () {
    async function withAttacker() {
      const ctx = await deploy(3);
      const Attacker = await ethers.getContractFactory("DisputeAttacker");
      const attacker = await Attacker.deploy(ctx.dao);
      await attacker.waitForDeployment();
      return { ...ctx, attacker };
    }

    async function openAsAttacker(ctx) {
      const id = await ctx.dao.nextDisputeId();
      await ctx.attacker.open(AUCTION_ID, ctx.seller.address, CID, { value: ONE });
      return id;
    }

    it("keeps the balance claimable when the transfer fails", async function () {
      const ctx = await loadFixture(withAttacker);
      const id = await openAsAttacker(ctx);
      await vote(ctx, id, [REFUND_BUYER, REFUND_BUYER]);
      await ctx.dao.resolveDispute(id);
      await ctx.attacker.setRejectPayments(true);

      await expect(ctx.attacker.withdraw(id)).to.be.revertedWithCustomError(ctx.dao, "TransferFailed");
      expect(await ctx.dao.pendingDisputePayouts(id, ctx.attacker)).to.equal(ONE);

      await ctx.attacker.setRejectPayments(false);
      await expect(ctx.attacker.withdraw(id)).to.changeEtherBalances([ctx.attacker, ctx.dao], [ONE, -ONE]);
    });

    it("lets the seller be paid when the buyer refuses ETH", async function () {
      const ctx = await loadFixture(withAttacker);
      const id = await openAsAttacker(ctx);
      await ctx.attacker.setRejectPayments(true);
      await vote(ctx, id, [SPLIT, SPLIT]);
      await ctx.dao.resolveDispute(id);

      await expect(ctx.attacker.withdraw(id)).to.be.revertedWithCustomError(ctx.dao, "TransferFailed");
      await expect(ctx.dao.connect(ctx.seller).withdrawDisputePayout(id)).to.changeEtherBalance(ctx.seller, ONE / 2n);
      expect(await ctx.dao.pendingDisputePayouts(id, ctx.attacker)).to.equal(ONE / 2n);
    });

    // Resolves a dispute for the attacker, then has it call back into the DAO while being paid.
    async function reenter(functionName, target) {
      const ctx = await loadFixture(withAttacker);
      const paid = await openAsAttacker(ctx);
      const other = await openAsAttacker(ctx);
      await time.increase(DAY);
      await ctx.dao.resolveDispute(paid);
      if (functionName === "withdrawDisputePayout") await ctx.dao.resolveDispute(other);

      const id = target === "same" ? paid : other;
      await ctx.attacker.setReentryCall(ctx.dao.interface.encodeFunctionData(functionName, [id]));
      await expect(ctx.attacker.withdraw(paid)).to.changeEtherBalances([ctx.attacker, ctx.dao], [ONE, -ONE]);

      expect(await ctx.attacker.reentrySucceeded()).to.equal(false);
      const guard = ctx.dao.interface.getError("ReentrancyGuardReentrantCall");
      expect(await ctx.attacker.reentryError()).to.equal(guard.selector);
      return { ctx, other };
    }

    it("blocks a re-entrant withdrawal of the same dispute", async function () {
      await reenter("withdrawDisputePayout", "same");
    });

    it("blocks a re-entrant withdrawal of another dispute", async function () {
      const { ctx, other } = await reenter("withdrawDisputePayout", "other");
      expect(await ctx.dao.pendingDisputePayouts(other, ctx.attacker)).to.equal(ONE);
    });

    it("blocks resolving from inside a payout", async function () {
      const { ctx, other } = await reenter("resolveDispute", "other");
      expect((await ctx.dao.disputes(other)).resolved).to.equal(false);
    });

    it("keeps every wei accounted for across several disputes", async function () {
      const ctx = await loadFixture(three);
      const a = await open(ctx, { value: 101n });
      const b = await open(ctx, { value: 200n });
      const c = await open(ctx, { value: 300n });
      const balance = () => ethers.provider.getBalance(ctx.dao);
      expect(await balance()).to.equal(601);

      await vote(ctx, a, [SPLIT, SPLIT]);
      await vote(ctx, b, [RELEASE_SELLER, RELEASE_SELLER]);
      await vote(ctx, c, [REFUND_BUYER]);
      await ctx.dao.resolveDispute(a);
      await ctx.dao.resolveDispute(b);
      expect(await balance()).to.equal(601);

      await ctx.dao.connect(ctx.seller).withdrawDisputePayout(a);
      expect(await balance()).to.equal(551);
      expect(await payouts(ctx, a)).to.deep.equal([51n, 0n]);
      expect(await payouts(ctx, b)).to.deep.equal([0n, 200n]);
      expect((await ctx.dao.disputes(c)).resolved).to.equal(false);
      expect(await tally(ctx, c)).to.deep.equal([1n, 0n, 0n]);

      await ctx.dao.connect(ctx.buyer).withdrawDisputePayout(a);
      await ctx.dao.connect(ctx.seller).withdrawDisputePayout(b);
      // Only the unresolved dispute's escrow is left.
      expect(await balance()).to.equal(300);
    });
  });

  describe("gas", function () {
    it("reports gas for the four operations", async function () {
      const ctx = await loadFixture(three);
      const gasOf = async (tx) => (await (await tx).wait()).gasUsed;
      const openOnce = () => ctx.dao.connect(ctx.buyer).openDispute(AUCTION_ID, ctx.seller.address, CID, { value: ONE });
      const voteAs = (i, id, choice) => ctx.dao.connect(ctx.jurors[i]).castVote(id, choice);

      const rows = {};
      rows["openDispute (first)"] = await gasOf(openOnce());
      rows["openDispute (later)"] = await gasOf(openOnce());
      rows["castVote (first for an outcome)"] = await gasOf(voteAs(0, 0, SPLIT));
      rows["castVote (second for an outcome)"] = await gasOf(voteAs(1, 0, SPLIT));
      rows["resolveDispute (split, two payees)"] = await gasOf(ctx.dao.resolveDispute(0));
      await time.increase(DAY);
      rows["resolveDispute (expired, one payee)"] = await gasOf(ctx.dao.resolveDispute(1));
      rows["withdrawDisputePayout"] = await gasOf(ctx.dao.connect(ctx.seller).withdrawDisputePayout(0));

      for (const [name, gas] of Object.entries(rows)) console.log(`        ${name}: ${gas} gas`);
    });
  });
});
