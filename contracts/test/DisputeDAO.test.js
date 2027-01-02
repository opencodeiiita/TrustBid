const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const DAY = 24 * 60 * 60;
const CID = "ipfs://QmTrustBidDisputeEvidenceBundle";

const Choice = {
  NONE: 0,
  REFUND_BUYER: 1,
  RELEASE_SELLER: 2,
  SPLIT_FIFTY_FIFTY: 3,
};

async function deployWith(jurorCount) {
  const signers = await ethers.getSigners();
  const jurors = signers.slice(1, 1 + jurorCount);
  const buyer = signers[8];
  const seller = signers[9];
  const stranger = signers[10];
  const other = signers[11];

  const DisputeDAO = await ethers.getContractFactory("DisputeDAO");
  const dao = await DisputeDAO.deploy(jurors.map((j) => j.address));
  await dao.waitForDeployment();

  return { dao, jurors, buyer, seller, stranger, other };
}

const fixture3 = () => deployWith(3);
const fixture4 = () => deployWith(4);
const fixture5 = () => deployWith(5);

async function openDispute(dao, buyer, seller, opts = {}) {
  const disputeId = await dao.nextDisputeId();
  const auctionId = opts.auctionId === undefined ? 0n : opts.auctionId;
  const value = opts.value === undefined ? ethers.parseEther("1") : opts.value;
  const cid = opts.cid === undefined ? CID : opts.cid;
  const tx = await dao.connect(buyer).openDispute(auctionId, seller, cid, { value });
  const receipt = await tx.wait();
  return { disputeId, tx, receipt };
}

async function vote(dao, juror, disputeId, choice) {
  const tx = await dao.connect(juror).castVote(disputeId, choice);
  const receipt = await tx.wait();
  return { tx, receipt };
}

async function deadlineOf(dao, disputeId) {
  const dispute = await dao.disputes(disputeId);
  return dispute.deadline;
}

describe("DisputeDAO", function () {
  it("Initializes eligible jurors", async function () {
    const [, j1, j2, j3] = await ethers.getSigners();
    const DisputeDAO = await ethers.getContractFactory("DisputeDAO");
    const dao = await DisputeDAO.deploy([j1.address, j2.address, j3.address]);
    await dao.waitForDeployment();

    expect(await dao.isJuror(j1.address)).to.equal(true);
    expect(await dao.isJuror(j2.address)).to.equal(true);
    expect(await dao.isJuror(j3.address)).to.equal(true);
  });

  describe("Juror registration and constructor validation", function () {
    for (const count of [3, 4, 5]) {
      it(`initializes with ${count} jurors and records the panel`, async function () {
        const { dao, jurors } = await loadFixture(deployWith.bind(null, count));

        expect(await dao.jurorCount()).to.equal(BigInt(count));
        for (const juror of jurors) {
          expect(await dao.isJuror(juror.address)).to.equal(true);
        }
        expect(await dao.isJuror(ethers.ZeroAddress)).to.equal(false);
      });
    }

    it("rejects fewer than 3 jurors", async function () {
      const [, j1, j2] = await ethers.getSigners();
      const DisputeDAO = await ethers.getContractFactory("DisputeDAO");

      await expect(DisputeDAO.deploy([])).to.be.revertedWithCustomError(DisputeDAO, "InvalidJurorCount").withArgs(0);
      await expect(DisputeDAO.deploy([j1.address])).to.be.revertedWithCustomError(DisputeDAO, "InvalidJurorCount").withArgs(1);
      await expect(DisputeDAO.deploy([j1.address, j2.address]))
        .to.be.revertedWithCustomError(DisputeDAO, "InvalidJurorCount")
        .withArgs(2);
    });

    it("rejects more than 5 jurors", async function () {
      const signers = await ethers.getSigners();
      const six = signers.slice(1, 7).map((s) => s.address);
      const DisputeDAO = await ethers.getContractFactory("DisputeDAO");

      await expect(DisputeDAO.deploy(six)).to.be.revertedWithCustomError(DisputeDAO, "InvalidJurorCount").withArgs(6);
    });

    it("rejects duplicate juror addresses", async function () {
      const [, j1, j2] = await ethers.getSigners();
      const DisputeDAO = await ethers.getContractFactory("DisputeDAO");

      await expect(DisputeDAO.deploy([j1.address, j2.address, j1.address]))
        .to.be.revertedWithCustomError(DisputeDAO, "DuplicateJuror")
        .withArgs(j1.address);
    });

    it("rejects zero-address jurors", async function () {
      const [, j1, j2] = await ethers.getSigners();
      const DisputeDAO = await ethers.getContractFactory("DisputeDAO");

      await expect(DisputeDAO.deploy([j1.address, ethers.ZeroAddress, j2.address]))
        .to.be.revertedWithCustomError(DisputeDAO, "ZeroAddressJuror");
    });

    it("calculates the strict majority threshold from the juror count", async function () {
      for (const [count, expected] of [
        [3, 2n],
        [4, 3n],
        [5, 3n],
      ]) {
        const { dao } = await loadFixture(deployWith.bind(null, count));
        expect(await dao.requiredMajority()).to.equal(expected);
      }
    });

    it("exposes a fixed 24 hour voting duration", async function () {
      const { dao } = await loadFixture(fixture3);
      expect(await dao.VOTING_DURATION()).to.equal(BigInt(DAY));
    });

    it("has no way to change the juror panel after deployment", async function () {
      const { dao } = await loadFixture(fixture3);

      const stateChanging = dao.interface.fragments
        .filter((f) => f.type === "function" && f.stateMutability !== "view" && f.stateMutability !== "pure")
        .map((f) => f.name)
        .sort();

      expect(stateChanging).to.deep.equal(["castVote", "openDispute", "resolveDispute", "withdrawDisputePayout"]);
    });
  });

  describe("Dispute creation and escrow", function () {
    it("assigns dispute IDs from 0 and increments them", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);

      const first = await openDispute(dao, buyer, seller.address);
      expect(first.disputeId).to.equal(0n);
      expect(await dao.nextDisputeId()).to.equal(1n);

      const second = await openDispute(dao, buyer, seller.address);
      const third = await openDispute(dao, buyer, seller.address);
      expect(second.disputeId).to.equal(1n);
      expect(third.disputeId).to.equal(2n);
    });

    it("accepts auction ID 0 as a valid reference", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);

      const { disputeId } = await openDispute(dao, buyer, seller.address, { auctionId: 0n });
      const dispute = await dao.disputes(disputeId);
      expect(dispute.auctionId).to.equal(0n);
    });

    it("initializes every dispute field and the voting deadline", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);
      const escrow = ethers.parseEther("2.5");

      const { disputeId, receipt } = await openDispute(dao, buyer, seller.address, {
        auctionId: 42n,
        value: escrow,
      });

      const dispute = await dao.disputes(disputeId);
      const block = await ethers.provider.getBlock(receipt.blockNumber);

      expect(dispute.auctionId).to.equal(42n);
      expect(dispute.buyer).to.equal(buyer.address);
      expect(dispute.seller).to.equal(seller.address);
      expect(dispute.escrowedAmount).to.equal(escrow);
      expect(dispute.evidenceCID).to.equal(CID);
      expect(dispute.votesForBuyer).to.equal(0n);
      expect(dispute.votesForSeller).to.equal(0n);
      expect(dispute.votesForSplit).to.equal(0n);
      expect(dispute.deadline).to.equal(BigInt(block.timestamp) + BigInt(DAY));
      expect(dispute.resolved).to.equal(false);
      expect(await ethers.provider.getBalance(await dao.getAddress())).to.equal(escrow);
    });

    it("emits DisputeOpened with the recorded values", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);
      const escrow = ethers.parseEther("0.75");

      const tx = await dao.connect(buyer).openDispute(7n, seller.address, CID, { value: escrow });
      await expect(tx).to.emit(dao, "DisputeOpened").withArgs(0n, 7n, buyer.address, CID);
    });

    it("returns the new dispute ID from a static call", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);
      await openDispute(dao, buyer, seller.address);

      const nextId = await dao.connect(buyer).openDispute.staticCall(1n, seller.address, CID, {
        value: ethers.parseEther("0.1"),
      });
      expect(nextId).to.equal(1n);
    });

    it("rejects a zero escrow amount", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);

      await expect(
        dao.connect(buyer).openDispute(0n, seller.address, CID, { value: 0n })
      ).to.be.revertedWithCustomError(dao, "ZeroEscrowAmount");
      expect(await dao.nextDisputeId()).to.equal(0n);
    });

    it("rejects a zero seller address", async function () {
      const { dao, buyer } = await loadFixture(fixture3);

      await expect(
        dao.connect(buyer).openDispute(0n, ethers.ZeroAddress, CID, { value: ethers.parseEther("1") })
      ).to.be.revertedWithCustomError(dao, "ZeroAddressSeller");
    });

    it("rejects a dispute where the buyer names themselves as seller", async function () {
      const { dao, buyer } = await loadFixture(fixture3);

      await expect(
        dao.connect(buyer).openDispute(0n, buyer.address, CID, { value: ethers.parseEther("1") })
      ).to.be.revertedWithCustomError(dao, "BuyerIsSeller");
    });

    it("rejects empty and whitespace-only evidence CIDs", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);
      const value = ethers.parseEther("1");

      for (const cid of ["", " ", "   ", "\t", "\n", "\r\n", " \t\n\r "]) {
        await expect(
          dao.connect(buyer).openDispute(0n, seller.address, cid, { value })
        ).to.be.revertedWithCustomError(dao, "EmptyEvidenceCID");
      }
    });

    it("accepts a CID with leading or trailing whitespace around real content", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);

      const { disputeId } = await openDispute(dao, buyer, seller.address, { cid: "  ipfs://QmAbc  " });
      expect((await dao.disputes(disputeId)).evidenceCID).to.equal("  ipfs://QmAbc  ");
    });

    it("keeps independent escrow records across multiple disputes", async function () {
      const { dao, buyer, seller, other } = await loadFixture(fixture3);
      const first = ethers.parseEther("1");
      const second = ethers.parseEther("3");

      const a = await openDispute(dao, buyer, seller.address, { value: first });
      const b = await openDispute(dao, other, seller.address, { value: second });

      expect((await dao.disputes(a.disputeId)).escrowedAmount).to.equal(first);
      expect((await dao.disputes(b.disputeId)).escrowedAmount).to.equal(second);
      expect((await dao.disputes(a.disputeId)).buyer).to.equal(buyer.address);
      expect((await dao.disputes(b.disputeId)).buyer).to.equal(other.address);
      expect(await ethers.provider.getBalance(await dao.getAddress())).to.equal(first + second);
    });

    it("records repeated disputes for the same auction without overwriting", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);

      const a = await openDispute(dao, buyer, seller.address, { auctionId: 5n, value: 1000n });
      const b = await openDispute(dao, buyer, seller.address, { auctionId: 5n, value: 2000n });

      expect(a.disputeId).to.not.equal(b.disputeId);
      expect((await dao.disputes(a.disputeId)).escrowedAmount).to.equal(1000n);
      expect((await dao.disputes(b.disputeId)).escrowedAmount).to.equal(2000n);
    });
  });

  describe("Voting security and vote recording", function () {
    it("records a vote for each supported outcome", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);

      const a = await openDispute(dao, buyer, seller.address);
      await vote(dao, jurors[0], a.disputeId, Choice.REFUND_BUYER);
      let d = await dao.disputes(a.disputeId);
      expect(d.votesForBuyer).to.equal(1n);
      expect(d.votesForSeller).to.equal(0n);
      expect(d.votesForSplit).to.equal(0n);

      const b = await openDispute(dao, buyer, seller.address);
      await vote(dao, jurors[1], b.disputeId, Choice.RELEASE_SELLER);
      d = await dao.disputes(b.disputeId);
      expect(d.votesForBuyer).to.equal(0n);
      expect(d.votesForSeller).to.equal(1n);
      expect(d.votesForSplit).to.equal(0n);

      const c = await openDispute(dao, buyer, seller.address);
      await vote(dao, jurors[2], c.disputeId, Choice.SPLIT_FIFTY_FIFTY);
      d = await dao.disputes(c.disputeId);
      expect(d.votesForBuyer).to.equal(0n);
      expect(d.votesForSeller).to.equal(0n);
      expect(d.votesForSplit).to.equal(1n);
    });

    it("stores the juror's choice and emits VoteCast", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);

      const tx = await dao.connect(jurors[0]).castVote(disputeId, Choice.RELEASE_SELLER);
      await expect(tx).to.emit(dao, "VoteCast").withArgs(disputeId, jurors[0].address, Choice.RELEASE_SELLER);
      expect(await dao.jurorVotes(disputeId, jurors[0].address)).to.equal(Choice.RELEASE_SELLER);
    });

    it("rejects votes from non-jurors", async function () {
      const { dao, buyer, seller, stranger } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);

      await expect(dao.connect(stranger).castVote(disputeId, Choice.REFUND_BUYER))
        .to.be.revertedWithCustomError(dao, "NotJuror")
        .withArgs(stranger.address);
    });

    it("rejects a second vote from the same juror and leaves the counters untouched", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await expect(dao.connect(jurors[0]).castVote(disputeId, Choice.RELEASE_SELLER))
        .to.be.revertedWithCustomError(dao, "AlreadyVoted")
        .withArgs(disputeId, jurors[0].address);

      const dispute = await dao.disputes(disputeId);
      expect(dispute.votesForBuyer).to.equal(1n);
      expect(dispute.votesForSeller).to.equal(0n);
      expect(await dao.jurorVotes(disputeId, jurors[0].address)).to.equal(Choice.REFUND_BUYER);
    });

    it("rejects VoteChoice.NONE and out-of-range choices", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);

      await expect(dao.connect(jurors[0]).castVote(disputeId, Choice.NONE)).to.be.revertedWithCustomError(
        dao,
        "InvalidVoteChoice"
      );
      await expect(dao.connect(jurors[0]).castVote(disputeId, 4)).to.be.reverted;
      expect(await dao.jurorVotes(disputeId, jurors[0].address)).to.equal(Choice.NONE);
    });

    it("rejects votes on disputes that do not exist", async function () {
      const { dao, jurors } = await loadFixture(fixture3);

      await expect(dao.connect(jurors[0]).castVote(0n, Choice.REFUND_BUYER))
        .to.be.revertedWithCustomError(dao, "DisputeDoesNotExist")
        .withArgs(0n);
    });

    it("rejects votes on a dispute that has already been resolved", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);
      await dao.connect(seller).resolveDispute(disputeId);

      await expect(dao.connect(jurors[2]).castVote(disputeId, Choice.REFUND_BUYER))
        .to.be.revertedWithCustomError(dao, "DisputeAlreadyResolved")
        .withArgs(disputeId);
    });

    it("accepts a vote one second before the deadline and rejects the exact deadline", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);
      const deadline = await deadlineOf(dao, disputeId);

      await time.setNextBlockTimestamp(deadline - 1n);
      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      expect((await dao.disputes(disputeId)).votesForBuyer).to.equal(1n);

      await time.setNextBlockTimestamp(deadline);
      await expect(dao.connect(jurors[1]).castVote(disputeId, Choice.REFUND_BUYER))
        .to.be.revertedWithCustomError(dao, "VotingClosed")
        .withArgs(deadline);

      await time.setNextBlockTimestamp(deadline + 1n);
      await expect(dao.connect(jurors[1]).castVote(disputeId, Choice.REFUND_BUYER))
        .to.be.revertedWithCustomError(dao, "VotingClosed")
        .withArgs(deadline);

      expect((await dao.disputes(disputeId)).votesForBuyer).to.equal(1n);
    });

    it("lets a juror vote independently on different disputes", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);

      const a = await openDispute(dao, buyer, seller.address);
      const b = await openDispute(dao, buyer, seller.address);

      await vote(dao, jurors[0], a.disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[0], b.disputeId, Choice.RELEASE_SELLER);

      expect(await dao.jurorVotes(a.disputeId, jurors[0].address)).to.equal(Choice.REFUND_BUYER);
      expect(await dao.jurorVotes(b.disputeId, jurors[0].address)).to.equal(Choice.RELEASE_SELLER);

      const disputeA = await dao.disputes(a.disputeId);
      const disputeB = await dao.disputes(b.disputeId);
      expect(disputeA.votesForBuyer).to.equal(1n);
      expect(disputeA.votesForSeller).to.equal(0n);
      expect(disputeB.votesForBuyer).to.equal(0n);
      expect(disputeB.votesForSeller).to.equal(1n);
    });

    it("never records more votes than there are jurors", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture5);
      const { disputeId } = await openDispute(dao, buyer, seller.address);

      for (let i = 0; i < jurors.length; i++) {
        await vote(dao, jurors[i], disputeId, Choice.REFUND_BUYER);
      }

      const dispute = await dao.disputes(disputeId);
      const total = dispute.votesForBuyer + dispute.votesForSeller + dispute.votesForSplit;
      expect(total).to.equal(await dao.jurorCount());
      expect(total).to.equal(5n);

      await expect(dao.connect(jurors[0]).castVote(disputeId, Choice.REFUND_BUYER)).to.be.revertedWithCustomError(
        dao,
        "AlreadyVoted"
      );
      expect(
        (await dao.disputes(disputeId)).votesForBuyer +
          (await dao.disputes(disputeId)).votesForSeller +
          (await dao.disputes(disputeId)).votesForSplit
      ).to.equal(5n);
    });
  });

  describe("Resolution and escrow distribution", function () {
    it("refunds the buyer in full on REFUND_BUYER", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const escrow = ethers.parseEther("2");
      const { disputeId } = await openDispute(dao, buyer, seller.address, { value: escrow });

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);

      const tx = await dao.connect(seller).resolveDispute(disputeId);
      await expect(tx).to.emit(dao, "DisputeResolved").withArgs(disputeId, Choice.REFUND_BUYER);

      const dispute = await dao.disputes(disputeId);
      expect(dispute.resolved).to.equal(true);
      expect(dispute.escrowedAmount).to.equal(escrow);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(escrow);
      expect(await dao.pendingDisputePayouts(disputeId, seller.address)).to.equal(0n);
    });

    it("pays the seller in full on RELEASE_SELLER", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const escrow = ethers.parseEther("1.25");
      const { disputeId } = await openDispute(dao, buyer, seller.address, { value: escrow });

      await vote(dao, jurors[0], disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[2], disputeId, Choice.RELEASE_SELLER);
      await dao.connect(buyer).resolveDispute(disputeId);

      expect(await dao.pendingDisputePayouts(disputeId, seller.address)).to.equal(escrow);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(0n);
    });

    it("splits the escrow evenly on SPLIT_FIFTY_FIFTY", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const escrow = ethers.parseEther("3");
      const { disputeId } = await openDispute(dao, buyer, seller.address, { value: escrow });

      await vote(dao, jurors[0], disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await vote(dao, jurors[1], disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await dao.connect(buyer).resolveDispute(disputeId);

      const buyerShare = await dao.pendingDisputePayouts(disputeId, buyer.address);
      const sellerShare = await dao.pendingDisputePayouts(disputeId, seller.address);
      expect(buyerShare).to.equal(escrow / 2n);
      expect(sellerShare).to.equal(escrow / 2n);
      expect(buyerShare + sellerShare).to.equal(escrow);
    });

    it("gives the leftover wei to the buyer on an odd split without losing funds", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address, { value: 1001n });

      await vote(dao, jurors[0], disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await vote(dao, jurors[1], disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await dao.connect(buyer).resolveDispute(disputeId);

      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(501n);
      expect(await dao.pendingDisputePayouts(disputeId, seller.address)).to.equal(500n);
      expect(await ethers.provider.getBalance(await dao.getAddress())).to.equal(1001n);
    });

    it("resolves with a strict majority before the deadline, from any account", async function () {
      const { dao, jurors, buyer, seller, stranger } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);
      const deadline = await deadlineOf(dao, disputeId);

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);

      expect(BigInt(await time.latest())).to.be.lessThan(deadline);
      await expect(dao.connect(stranger).resolveDispute(disputeId))
        .to.emit(dao, "DisputeResolved")
        .withArgs(disputeId, Choice.REFUND_BUYER);
    });

    it("still resolves by strict majority after the deadline", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);
      const deadline = await deadlineOf(dao, disputeId);

      await vote(dao, jurors[0], disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[1], disputeId, Choice.RELEASE_SELLER);

      await time.setNextBlockTimestamp(deadline + BigInt(DAY));
      await expect(dao.connect(seller).resolveDispute(disputeId))
        .to.emit(dao, "DisputeResolved")
        .withArgs(disputeId, Choice.RELEASE_SELLER);

      expect(await dao.pendingDisputePayouts(disputeId, seller.address)).to.equal(ethers.parseEther("1"));
    });

    it("rejects resolution without a strict majority before the deadline", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);

      await expect(dao.connect(buyer).resolveDispute(disputeId))
        .to.be.revertedWithCustomError(dao, "NoStrictMajority")
        .withArgs(disputeId);

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await expect(dao.connect(buyer).resolveDispute(disputeId)).to.be.revertedWithCustomError(
        dao,
        "NoStrictMajority"
      );

      const dispute = await dao.disputes(disputeId);
      expect(dispute.resolved).to.equal(false);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(0n);
    });

    it("does not treat exactly half the jurors as a majority", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture4);
      const { disputeId } = await openDispute(dao, buyer, seller.address);
      const deadline = await deadlineOf(dao, disputeId);

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);

      expect(await dao.requiredMajority()).to.equal(3n);
      await expect(dao.connect(buyer).resolveDispute(disputeId)).to.be.revertedWithCustomError(
        dao,
        "NoStrictMajority"
      );

      await time.setNextBlockTimestamp(deadline);
      await expect(dao.connect(buyer).resolveDispute(disputeId))
        .to.emit(dao, "DisputeResolved")
        .withArgs(disputeId, Choice.NONE);
    });

    it("does not treat a plurality as a majority", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture5);
      const { disputeId } = await openDispute(dao, buyer, seller.address);
      const deadline = await deadlineOf(dao, disputeId);

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[2], disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[3], disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[4], disputeId, Choice.SPLIT_FIFTY_FIFTY);

      await expect(dao.connect(buyer).resolveDispute(disputeId)).to.be.revertedWithCustomError(
        dao,
        "NoStrictMajority"
      );

      await time.setNextBlockTimestamp(deadline + 1n);
      await expect(dao.connect(buyer).resolveDispute(disputeId))
        .to.emit(dao, "DisputeResolved")
        .withArgs(disputeId, Choice.NONE);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(ethers.parseEther("1"));
    });

    it("resolves with the required majority for 3, 4 and 5 jurors", async function () {
      for (const [count, needed] of [
        [3, 2],
        [4, 3],
        [5, 3],
      ]) {
        const { dao, jurors, buyer, seller } = await loadFixture(deployWith.bind(null, count));
        const { disputeId } = await openDispute(dao, buyer, seller.address);

        for (let i = 0; i < needed; i++) {
          await vote(dao, jurors[i], disputeId, Choice.RELEASE_SELLER);
        }

        await expect(dao.connect(buyer).resolveDispute(disputeId))
          .to.emit(dao, "DisputeResolved")
          .withArgs(disputeId, Choice.RELEASE_SELLER);
      }
    });

    it("falls back to a buyer refund with VoteChoice.NONE when nobody votes", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);
      const escrow = ethers.parseEther("4");
      const { disputeId } = await openDispute(dao, buyer, seller.address, { value: escrow });
      const deadline = await deadlineOf(dao, disputeId);

      await expect(dao.connect(buyer).resolveDispute(disputeId)).to.be.revertedWithCustomError(
        dao,
        "NoStrictMajority"
      );

      await time.setNextBlockTimestamp(deadline);
      const tx = await dao.connect(seller).resolveDispute(disputeId);
      await expect(tx).to.emit(dao, "DisputeResolved").withArgs(disputeId, Choice.NONE);

      const dispute = await dao.disputes(disputeId);
      expect(dispute.resolved).to.equal(true);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(escrow);
      expect(await dao.pendingDisputePayouts(disputeId, seller.address)).to.equal(0n);
    });

    it("falls back to a buyer refund when the vote is tied", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture4);
      const escrow = ethers.parseEther("2");
      const { disputeId } = await openDispute(dao, buyer, seller.address, { value: escrow });
      const deadline = await deadlineOf(dao, disputeId);

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[2], disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[3], disputeId, Choice.RELEASE_SELLER);

      await time.setNextBlockTimestamp(deadline + 60n);
      await expect(dao.connect(buyer).resolveDispute(disputeId))
        .to.emit(dao, "DisputeResolved")
        .withArgs(disputeId, Choice.NONE);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(escrow);
    });

    it("rejects resolving the same dispute twice", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);
      await dao.connect(buyer).resolveDispute(disputeId);

      await expect(dao.connect(buyer).resolveDispute(disputeId))
        .to.be.revertedWithCustomError(dao, "DisputeAlreadyResolved")
        .withArgs(disputeId);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(ethers.parseEther("1"));
    });

    it("rejects resolving a dispute that does not exist", async function () {
      const { dao, buyer } = await loadFixture(fixture3);

      await expect(dao.connect(buyer).resolveDispute(99n))
        .to.be.revertedWithCustomError(dao, "DisputeDoesNotExist")
        .withArgs(99n);
    });
  });

  describe("Pull-payment withdrawals", function () {
    it("lets the buyer withdraw a refund", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const escrow = ethers.parseEther("1.5");
      const { disputeId } = await openDispute(dao, buyer, seller.address, { value: escrow });
      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);
      await dao.connect(buyer).resolveDispute(disputeId);

      const before = await ethers.provider.getBalance(buyer.address);
      const tx = await dao.connect(buyer).withdrawDisputePayout(disputeId);
      const receipt = await tx.wait();
      const after = await ethers.provider.getBalance(buyer.address);

      await expect(tx).to.emit(dao, "PayoutWithdrawn").withArgs(disputeId, buyer.address, escrow);
      expect(after - before).to.equal(escrow - receipt.fee);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(0n);
      expect(await ethers.provider.getBalance(await dao.getAddress())).to.equal(0n);
    });

    it("lets the seller withdraw a release and both sides withdraw a split", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);

      const released = await openDispute(dao, buyer, seller.address, { value: ethers.parseEther("1") });
      await vote(dao, jurors[0], released.disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[1], released.disputeId, Choice.RELEASE_SELLER);
      await dao.connect(buyer).resolveDispute(released.disputeId);

      await expect(dao.connect(seller).withdrawDisputePayout(released.disputeId))
        .to.emit(dao, "PayoutWithdrawn")
        .withArgs(released.disputeId, seller.address, ethers.parseEther("1"));

      const split = await openDispute(dao, buyer, seller.address, { value: 1001n });
      await vote(dao, jurors[0], split.disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await vote(dao, jurors[1], split.disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await dao.connect(buyer).resolveDispute(split.disputeId);

      await expect(dao.connect(buyer).withdrawDisputePayout(split.disputeId))
        .to.emit(dao, "PayoutWithdrawn")
        .withArgs(split.disputeId, buyer.address, 501n);
      await expect(dao.connect(seller).withdrawDisputePayout(split.disputeId))
        .to.emit(dao, "PayoutWithdrawn")
        .withArgs(split.disputeId, seller.address, 500n);
    });

    it("rejects withdrawals from accounts with no allocation", async function () {
      const { dao, jurors, buyer, seller, stranger } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);
      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);
      await dao.connect(buyer).resolveDispute(disputeId);

      await expect(dao.connect(stranger).withdrawDisputePayout(disputeId))
        .to.be.revertedWithCustomError(dao, "NoPayoutDue")
        .withArgs(disputeId, stranger.address);
      await expect(dao.connect(seller).withdrawDisputePayout(disputeId))
        .to.be.revertedWithCustomError(dao, "NoPayoutDue")
        .withArgs(disputeId, seller.address);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(ethers.parseEther("1"));
    });

    it("rejects a withdrawal before the payout has been allocated", async function () {
      const { dao, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);

      await expect(dao.connect(buyer).withdrawDisputePayout(disputeId)).to.be.revertedWithCustomError(
        dao,
        "NoPayoutDue"
      );
    });

    it("rejects a second withdrawal of the same payout", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const { disputeId } = await openDispute(dao, buyer, seller.address);
      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);
      await dao.connect(buyer).resolveDispute(disputeId);

      await dao.connect(buyer).withdrawDisputePayout(disputeId);
      await expect(dao.connect(buyer).withdrawDisputePayout(disputeId))
        .to.be.revertedWithCustomError(dao, "NoPayoutDue")
        .withArgs(disputeId, buyer.address);
    });
  });

  describe("Adversarial and accounting scenarios", function () {
    async function deployRecipient(dao) {
      const Recipient = await ethers.getContractFactory("DisputeTestRecipient");
      const recipient = await Recipient.deploy(await dao.getAddress());
      await recipient.waitForDeployment();
      return recipient;
    }

    it("blocks a reentrant withdrawal and pays the claim only once", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const recipient = await deployRecipient(dao);
      const escrow = ethers.parseEther("1");

      await buyer.sendTransaction({ to: await recipient.getAddress(), value: escrow });
      const disputeId = await dao.nextDisputeId();
      await recipient.openDispute(0n, seller.address, CID, { value: escrow });

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);
      await dao.connect(buyer).resolveDispute(disputeId);

      await recipient.setReentryDisputeId(disputeId);
      await recipient.setMode(2); // REENTER_WITHDRAW

      const before = await ethers.provider.getBalance(await recipient.getAddress());
      await recipient.withdraw(disputeId);
      const after = await ethers.provider.getBalance(await recipient.getAddress());

      expect(after - before).to.equal(escrow);
      expect(await recipient.reentryAttempts()).to.equal(1n);
      expect(await recipient.reentrySucceeded()).to.equal(false);
      expect(await dao.pendingDisputePayouts(disputeId, await recipient.getAddress())).to.equal(0n);
      expect(await ethers.provider.getBalance(await dao.getAddress())).to.equal(0n);
    });

    it("blocks a reentrant attempt to drain a different dispute, then pays it normally", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const recipient = await deployRecipient(dao);
      const escrow = ethers.parseEther("1");

      await buyer.sendTransaction({ to: await recipient.getAddress(), value: escrow * 2n });

      const first = await dao.nextDisputeId();
      await recipient.openDispute(0n, seller.address, CID, { value: escrow });
      const second = await dao.nextDisputeId();
      await recipient.openDispute(1n, seller.address, CID, { value: escrow });

      for (const id of [first, second]) {
        await vote(dao, jurors[0], id, Choice.REFUND_BUYER);
        await vote(dao, jurors[1], id, Choice.REFUND_BUYER);
        await dao.connect(buyer).resolveDispute(id);
      }

      await recipient.setReentryDisputeId(second);
      await recipient.setMode(2); // REENTER_WITHDRAW
      await recipient.withdraw(first);

      expect(await recipient.reentrySucceeded()).to.equal(false);
      expect(await dao.pendingDisputePayouts(second, await recipient.getAddress())).to.equal(escrow);

      await recipient.setMode(0); // NORMAL
      const before = await ethers.provider.getBalance(await recipient.getAddress());
      await recipient.withdraw(second);
      expect((await ethers.provider.getBalance(await recipient.getAddress())) - before).to.equal(escrow);
    });

    it("blocks a reentrant resolution attempt during a withdrawal", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const recipient = await deployRecipient(dao);
      const escrow = ethers.parseEther("1");

      await buyer.sendTransaction({ to: await recipient.getAddress(), value: escrow });
      const disputeId = await dao.nextDisputeId();
      await recipient.openDispute(0n, seller.address, CID, { value: escrow });
      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], disputeId, Choice.REFUND_BUYER);
      await dao.connect(buyer).resolveDispute(disputeId);

      await recipient.setReentryDisputeId(disputeId);
      await recipient.setMode(3); // REENTER_RESOLVE
      await recipient.withdraw(disputeId);

      expect(await recipient.reentrySucceeded()).to.equal(false);
      expect(await recipient.reentryAttempts()).to.equal(1n);
    });

    it("keeps a reverting recipient's claim intact and lets other beneficiaries withdraw", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const recipient = await deployRecipient(dao);
      const escrow = ethers.parseEther("2");

      const disputeId = await dao.nextDisputeId();
      await dao.connect(buyer).openDispute(0n, await recipient.getAddress(), CID, { value: escrow });
      await vote(dao, jurors[0], disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await vote(dao, jurors[1], disputeId, Choice.SPLIT_FIFTY_FIFTY);

      await recipient.setMode(1); // REVERT
      await expect(dao.connect(buyer).resolveDispute(disputeId))
        .to.emit(dao, "DisputeResolved")
        .withArgs(disputeId, Choice.SPLIT_FIFTY_FIFTY);

      await expect(dao.connect(buyer).withdrawDisputePayout(disputeId))
        .to.emit(dao, "PayoutWithdrawn")
        .withArgs(disputeId, buyer.address, escrow / 2n);

      await expect(recipient.withdraw(disputeId)).to.be.revertedWithCustomError(dao, "PayoutTransferFailed");
      expect(await recipient.claimable(disputeId)).to.equal(escrow / 2n);

      await recipient.setMode(0); // NORMAL
      const before = await ethers.provider.getBalance(await recipient.getAddress());
      await recipient.withdraw(disputeId);
      expect((await ethers.provider.getBalance(await recipient.getAddress())) - before).to.equal(escrow / 2n);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(0n);
    });

    it("leaves existing records unchanged when a transaction fails", async function () {
      const { dao, jurors, buyer, seller, stranger } = await loadFixture(fixture3);
      const escrow = ethers.parseEther("1");
      const { disputeId } = await openDispute(dao, buyer, seller.address, { value: escrow });

      await vote(dao, jurors[0], disputeId, Choice.REFUND_BUYER);

      const before = await dao.disputes(disputeId);
      const beforeJurorVote = await dao.jurorVotes(disputeId, jurors[0].address);

      await expect(dao.connect(stranger).castVote(disputeId, Choice.RELEASE_SELLER)).to.be.revertedWithCustomError(
        dao,
        "NotJuror"
      );
      await expect(dao.connect(jurors[0]).castVote(disputeId, Choice.RELEASE_SELLER)).to.be.revertedWithCustomError(
        dao,
        "AlreadyVoted"
      );
      await expect(dao.connect(buyer).resolveDispute(disputeId)).to.be.revertedWithCustomError(
        dao,
        "NoStrictMajority"
      );
      await expect(dao.connect(buyer).withdrawDisputePayout(disputeId)).to.be.revertedWithCustomError(
        dao,
        "NoPayoutDue"
      );
      await expect(
        dao.connect(buyer).openDispute(1n, seller.address, CID, { value: 0n })
      ).to.be.revertedWithCustomError(dao, "ZeroEscrowAmount");

      const after = await dao.disputes(disputeId);
      expect(after.votesForBuyer).to.equal(before.votesForBuyer);
      expect(after.votesForSeller).to.equal(before.votesForSeller);
      expect(after.votesForSplit).to.equal(before.votesForSplit);
      expect(after.resolved).to.equal(false);
      expect(after.deadline).to.equal(before.deadline);
      expect(after.escrowedAmount).to.equal(before.escrowedAmount);
      expect(await dao.jurorVotes(disputeId, jurors[0].address)).to.equal(beforeJurorVote);
      expect(await dao.pendingDisputePayouts(disputeId, buyer.address)).to.equal(0n);
      expect(await dao.nextDisputeId()).to.equal(1n);
      expect(await ethers.provider.getBalance(await dao.getAddress())).to.equal(escrow);
    });

    it("keeps simultaneous disputes fully independent", async function () {
      const { dao, jurors, buyer, seller, other } = await loadFixture(fixture3);

      const a = await openDispute(dao, buyer, seller.address, { value: 1000n });
      const b = await openDispute(dao, other, buyer.address, { value: 2000n });
      const c = await openDispute(dao, buyer, seller.address, { value: 3000n });

      await vote(dao, jurors[0], a.disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], a.disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[0], b.disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[1], b.disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[0], c.disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await vote(dao, jurors[1], c.disputeId, Choice.SPLIT_FIFTY_FIFTY);

      await dao.connect(buyer).resolveDispute(a.disputeId);
      await dao.connect(buyer).resolveDispute(b.disputeId);
      await dao.connect(buyer).resolveDispute(c.disputeId);

      expect(await dao.pendingDisputePayouts(a.disputeId, buyer.address)).to.equal(1000n);
      expect(await dao.pendingDisputePayouts(b.disputeId, buyer.address)).to.equal(2000n);
      expect(await dao.pendingDisputePayouts(c.disputeId, buyer.address)).to.equal(1500n);
      expect(await dao.pendingDisputePayouts(c.disputeId, seller.address)).to.equal(1500n);

      await dao.connect(buyer).withdrawDisputePayout(a.disputeId);

      expect(await dao.pendingDisputePayouts(b.disputeId, buyer.address)).to.equal(2000n);
      expect(await dao.pendingDisputePayouts(c.disputeId, buyer.address)).to.equal(1500n);
      expect(await ethers.provider.getBalance(await dao.getAddress())).to.equal(5000n);
    });

    it("accounts for every deposited wei across creation, resolution and withdrawal", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const daoAddress = await dao.getAddress();
      const deposits = [ethers.parseEther("1"), ethers.parseEther("2"), 777n];

      const a = await openDispute(dao, buyer, seller.address, { value: deposits[0] });
      const b = await openDispute(dao, buyer, seller.address, { value: deposits[1] });
      const c = await openDispute(dao, buyer, seller.address, { value: deposits[2] });

      const total = deposits.reduce((sum, value) => sum + value, 0n);
      expect(await ethers.provider.getBalance(daoAddress)).to.equal(total);

      await vote(dao, jurors[0], a.disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[1], a.disputeId, Choice.REFUND_BUYER);
      await vote(dao, jurors[0], b.disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[1], b.disputeId, Choice.RELEASE_SELLER);
      await vote(dao, jurors[0], c.disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await vote(dao, jurors[1], c.disputeId, Choice.SPLIT_FIFTY_FIFTY);

      await dao.connect(buyer).resolveDispute(a.disputeId);
      await dao.connect(buyer).resolveDispute(b.disputeId);
      await dao.connect(buyer).resolveDispute(c.disputeId);

      const claimable =
        (await dao.pendingDisputePayouts(a.disputeId, buyer.address)) +
        (await dao.pendingDisputePayouts(b.disputeId, seller.address)) +
        (await dao.pendingDisputePayouts(c.disputeId, buyer.address)) +
        (await dao.pendingDisputePayouts(c.disputeId, seller.address));
      expect(claimable).to.equal(total);
      expect(await ethers.provider.getBalance(daoAddress)).to.equal(total);

      await dao.connect(buyer).withdrawDisputePayout(a.disputeId);
      await dao.connect(seller).withdrawDisputePayout(b.disputeId);
      await dao.connect(buyer).withdrawDisputePayout(c.disputeId);
      await dao.connect(seller).withdrawDisputePayout(c.disputeId);

      expect(await ethers.provider.getBalance(daoAddress)).to.equal(0n);
    });
  });

  describe("Gas measurements", function () {
    it("reports gas for the required operations", async function () {
      const { dao, jurors, buyer, seller } = await loadFixture(fixture3);
      const rows = [];

      const opened = await openDispute(dao, buyer, seller.address, { value: ethers.parseEther("1") });
      rows.push(["openDispute", opened.receipt.gasUsed]);

      const firstVote = await vote(dao, jurors[0], opened.disputeId, Choice.REFUND_BUYER);
      rows.push(["castVote (1st vote)", firstVote.receipt.gasUsed]);

      const majorityVote = await vote(dao, jurors[1], opened.disputeId, Choice.REFUND_BUYER);
      rows.push(["castVote (reaches majority)", majorityVote.receipt.gasUsed]);

      const refund = await (await dao.connect(buyer).resolveDispute(opened.disputeId)).wait();
      rows.push(["resolveDispute (REFUND_BUYER)", refund.gasUsed]);

      const split = await openDispute(dao, buyer, seller.address, { value: ethers.parseEther("1") });
      await vote(dao, jurors[0], split.disputeId, Choice.SPLIT_FIFTY_FIFTY);
      await vote(dao, jurors[1], split.disputeId, Choice.SPLIT_FIFTY_FIFTY);
      const splitResolve = await (await dao.connect(buyer).resolveDispute(split.disputeId)).wait();
      rows.push(["resolveDispute (SPLIT_FIFTY_FIFTY)", splitResolve.gasUsed]);

      const expired = await openDispute(dao, buyer, seller.address, { value: ethers.parseEther("1") });
      const deadline = await deadlineOf(dao, expired.disputeId);
      await time.setNextBlockTimestamp(deadline);
      const fallback = await (await dao.connect(buyer).resolveDispute(expired.disputeId)).wait();
      rows.push(["resolveDispute (expiry fallback)", fallback.gasUsed]);

      const withdraw = await (await dao.connect(buyer).withdrawDisputePayout(opened.disputeId)).wait();
      rows.push(["withdrawDisputePayout", withdraw.gasUsed]);

      console.log("\n    DisputeDAO gas (solidity 0.8.24, optimizer on, runs 200, evmVersion cancun)");
      console.log("    ------------------------------------------------------------------");
      for (const [label, gas] of rows) {
        console.log(`    ${label.padEnd(36)} ${gas.toString().padStart(8)} gas`);
      }
      console.log("    ------------------------------------------------------------------\n");

      for (const [, gas] of rows) {
        expect(gas).to.be.greaterThan(0n);
      }
    });
  });
});
