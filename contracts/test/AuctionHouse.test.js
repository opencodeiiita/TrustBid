const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("AuctionHouse Security & Lifecycle", function () {
  const STARTING_PRICE = ethers.parseEther("1.0");
  const MIN_DEPOSIT = ethers.parseEther("0.5");
  const COMMIT_DURATION = 3600; // 1 hour
  const REVEAL_DURATION = 3600; // 1 hour
  const METADATA_CID = "ipfs://QmTrustBidAsset123";

  function computeCommitment(bidAmountWei, secret, bidderAddress) {
    return ethers.solidityPackedKeccak256(
      ["uint256", "string", "address"],
      [bidAmountWei, secret, bidderAddress]
    );
  }

  async function deployFixture() {
    const [seller, bob, charlie, david] = await ethers.getSigners();

    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();

    const AuctionHouse = await ethers.getContractFactory("AuctionHouse");
    const auctionHouse = await AuctionHouse.deploy();
    await auctionHouse.waitForDeployment();

    await nft.mintAsset(seller.address, METADATA_CID);
    const tokenId = 1;
    await nft.connect(seller).approve(await auctionHouse.getAddress(), tokenId);

    return { nft, auctionHouse, seller, bob, charlie, david, tokenId };
  }

  async function createStandardAuction(auctionHouse, seller, nft, tokenId) {
    const tx = await auctionHouse
      .connect(seller)
      .createAuction(
        await nft.getAddress(),
        tokenId,
        STARTING_PRICE,
        MIN_DEPOSIT,
        COMMIT_DURATION,
        REVEAL_DURATION,
        METADATA_CID
      );
    await tx.wait();
    return 1;
  }

  it("Deploys AuctionHouse with 0 initial auctions", async function () {
    const { auctionHouse } = await deployFixture();
    expect(await auctionHouse.getAuctionCount()).to.equal(0);
  });

  it("Happy path: create -> commit (2+ bidders) -> reveal -> settle -> withdraw", async function () {
    const { nft, auctionHouse, seller, bob, charlie, david, tokenId } = await deployFixture();

    await expect(
      auctionHouse
        .connect(seller)
        .createAuction(
          await nft.getAddress(),
          tokenId,
          STARTING_PRICE,
          MIN_DEPOSIT,
          COMMIT_DURATION,
          REVEAL_DURATION,
          METADATA_CID
        )
    ).to.emit(auctionHouse, "AuctionCreated");

    expect(await nft.ownerOf(tokenId)).to.equal(await auctionHouse.getAddress());
    expect(await auctionHouse.getPhase(1)).to.equal(0); // Phase.COMMIT

    const bobBid = ethers.parseEther("1.5");
    const charlieBid = ethers.parseEther("2.5");
    const davidBid = ethers.parseEther("2.0");

    await expect(
      auctionHouse.connect(bob).commitBid(1, computeCommitment(bobBid, "bobSecret", bob.address), {
        value: MIN_DEPOSIT,
      })
    ).to.emit(auctionHouse, "BidCommitted");

    await auctionHouse.connect(charlie).commitBid(1, computeCommitment(charlieBid, "charlieSecret", charlie.address), {
      value: charlieBid,
    });

    await auctionHouse.connect(david).commitBid(1, computeCommitment(davidBid, "davidSecret", david.address), {
      value: MIN_DEPOSIT,
    });

    // Advance into REVEAL phase
    await time.increase(COMMIT_DURATION);
    expect(await auctionHouse.getPhase(1)).to.equal(1); // Phase.REVEAL

    await expect(
      auctionHouse.connect(bob).revealBid(1, bobBid, "bobSecret", { value: bobBid - MIN_DEPOSIT })
    ).to.emit(auctionHouse, "BidRevealed");

    await auctionHouse.connect(charlie).revealBid(1, charlieBid, "charlieSecret");
    await auctionHouse.connect(david).revealBid(1, davidBid, "davidSecret", { value: davidBid - MIN_DEPOSIT });

    // Advance past REVEAL phase
    await time.increase(REVEAL_DURATION);
    expect(await auctionHouse.getPhase(1)).to.equal(2); // Phase.ENDED

    await expect(auctionHouse.connect(david).settleAuction(1))
      .to.emit(auctionHouse, "WinnerSelected")
      .withArgs(1, charlie.address, charlieBid)
      .and.to.emit(auctionHouse, "PaymentReleased")
      .withArgs(1, seller.address, charlieBid)
      .and.to.emit(auctionHouse, "AssetTransferred");

    expect(await nft.ownerOf(tokenId)).to.equal(charlie.address);
    expect(await auctionHouse.getPhase(1)).to.equal(3); // Phase.SETTLED
    expect(await auctionHouse.pendingReturns(1, seller.address)).to.equal(charlieBid);

    // Seller withdraws proceeds via pull-pattern pendingReturns
    await expect(auctionHouse.connect(seller).withdrawRefund(1))
      .to.emit(auctionHouse, "DepositRefunded")
      .withArgs(1, seller.address, charlieBid);
    expect(await auctionHouse.pendingReturns(1, seller.address)).to.equal(0);

    // Outbid bidders withdraw their refunds
    expect(await auctionHouse.pendingReturns(1, bob.address)).to.equal(bobBid);
    expect(await auctionHouse.pendingReturns(1, david.address)).to.equal(davidBid);

    await expect(auctionHouse.connect(bob).withdrawRefund(1))
      .to.emit(auctionHouse, "DepositRefunded")
      .withArgs(1, bob.address, bobBid);

    await expect(auctionHouse.connect(david).withdrawRefund(1))
      .to.emit(auctionHouse, "DepositRefunded")
      .withArgs(1, david.address, davidBid);

    expect(await auctionHouse.pendingReturns(1, bob.address)).to.equal(0);
    expect(await auctionHouse.pendingReturns(1, david.address)).to.equal(0);
  });

  it("Reverts on wrong secret or wrong amount during reveal", async function () {
    const { nft, auctionHouse, seller, bob, tokenId } = await deployFixture();
    await createStandardAuction(auctionHouse, seller, nft, tokenId);

    const bobBid = ethers.parseEther("1.5");
    await auctionHouse
      .connect(bob)
      .commitBid(1, computeCommitment(bobBid, "correctSecret", bob.address), { value: bobBid });

    await time.increase(COMMIT_DURATION);

    await expect(
      auctionHouse.connect(bob).revealBid(1, bobBid, "wrongSecret")
    ).to.be.revertedWith("Invalid reveal");

    await expect(
      auctionHouse.connect(bob).revealBid(1, ethers.parseEther("2.0"), "correctSecret")
    ).to.be.revertedWith("Invalid reveal");
  });

  it("Reverts on commit after window and reveal before or after window", async function () {
    const { nft, auctionHouse, seller, bob, charlie, tokenId } = await deployFixture();
    await createStandardAuction(auctionHouse, seller, nft, tokenId);

    const bobBid = ethers.parseEther("1.5");
    await auctionHouse
      .connect(bob)
      .commitBid(1, computeCommitment(bobBid, "sec", bob.address), { value: bobBid });

    // Reveal before window
    await expect(
      auctionHouse.connect(bob).revealBid(1, bobBid, "sec")
    ).to.be.revertedWith("Not in reveal phase");

    // Advance to REVEAL phase -> commit should revert
    await time.increase(COMMIT_DURATION);
    await expect(
      auctionHouse
        .connect(charlie)
        .commitBid(1, computeCommitment(bobBid, "sec2", charlie.address), { value: MIN_DEPOSIT })
    ).to.be.revertedWith("Not in commit phase");

    // Advance past REVEAL phase -> reveal should revert
    await time.increase(REVEAL_DURATION);
    await expect(
      auctionHouse.connect(bob).revealBid(1, bobBid, "sec")
    ).to.be.revertedWith("Not in reveal phase");
  });

  it("Slashes non-revealer deposit once and reverts on second slash", async function () {
    const { nft, auctionHouse, seller, bob, tokenId } = await deployFixture();
    await createStandardAuction(auctionHouse, seller, nft, tokenId);

    const bobBid = ethers.parseEther("1.5");
    await auctionHouse
      .connect(bob)
      .commitBid(1, computeCommitment(bobBid, "sec", bob.address), { value: MIN_DEPOSIT });

    await time.increase(COMMIT_DURATION + REVEAL_DURATION);

    const tx = await auctionHouse.connect(bob).slashUnrevealed(1, bob.address);
    await expect(tx).to.emit(auctionHouse, "DepositSlashed").withArgs(1, bob.address, MIN_DEPOSIT);
    expect(await auctionHouse.pendingReturns(1, seller.address)).to.equal(MIN_DEPOSIT);

    await expect(auctionHouse.connect(seller).withdrawRefund(1))
      .to.emit(auctionHouse, "DepositRefunded")
      .withArgs(1, seller.address, MIN_DEPOSIT);

    await expect(
      auctionHouse.connect(bob).slashUnrevealed(1, bob.address)
    ).to.be.revertedWith("Already slashed");
  });

  it("Returns NFT to seller on no-bid auction", async function () {
    const { nft, auctionHouse, seller, tokenId } = await deployFixture();
    await createStandardAuction(auctionHouse, seller, nft, tokenId);

    await time.increase(COMMIT_DURATION + REVEAL_DURATION);

    await expect(auctionHouse.connect(seller).settleAuction(1))
      .to.emit(auctionHouse, "AssetTransferred")
      .withArgs(1, await auctionHouse.getAddress(), seller.address, tokenId);

    expect(await nft.ownerOf(tokenId)).to.equal(seller.address);
  });

  it("Reverts on double settle and double withdraw", async function () {
    const { nft, auctionHouse, seller, bob, charlie, tokenId } = await deployFixture();
    await createStandardAuction(auctionHouse, seller, nft, tokenId);

    const bobBid = ethers.parseEther("1.2");
    const charlieBid = ethers.parseEther("2.0");

    await auctionHouse.connect(bob).commitBid(1, computeCommitment(bobBid, "b", bob.address), { value: bobBid });
    await auctionHouse.connect(charlie).commitBid(1, computeCommitment(charlieBid, "c", charlie.address), { value: charlieBid });

    await time.increase(COMMIT_DURATION);
    await auctionHouse.connect(bob).revealBid(1, bobBid, "b");
    await auctionHouse.connect(charlie).revealBid(1, charlieBid, "c");

    await time.increase(REVEAL_DURATION);
    await auctionHouse.settleAuction(1);

    await expect(auctionHouse.settleAuction(1)).to.be.revertedWith("Auction already settled or inactive");

    await auctionHouse.connect(bob).withdrawRefund(1);
    await expect(auctionHouse.connect(bob).withdrawRefund(1)).to.be.revertedWith("No refund available");
  });

  it("Blocks reentrancy on withdrawRefund and settleAuction", async function () {
    const { nft, auctionHouse, seller, bob, charlie, tokenId } = await deployFixture();
    const Attacker = await ethers.getContractFactory("ReentrantAttacker");
    const attacker = await Attacker.deploy(await auctionHouse.getAddress());
    await attacker.waitForDeployment();
    const attackerAddr = await attacker.getAddress();

    // 1. Reentrancy attempt on withdrawRefund
    await createStandardAuction(auctionHouse, seller, nft, tokenId);
    const attackerBid = ethers.parseEther("1.1");
    const charlieBid = ethers.parseEther("2.0");

    await attacker.commit(1, computeCommitment(attackerBid, "atk", attackerAddr), { value: attackerBid });
    await auctionHouse.connect(charlie).commitBid(1, computeCommitment(charlieBid, "c", charlie.address), { value: charlieBid });

    await time.increase(COMMIT_DURATION);
    await attacker.reveal(1, attackerBid, "atk");
    await auctionHouse.connect(charlie).revealBid(1, charlieBid, "c");

    await time.increase(REVEAL_DURATION);
    await auctionHouse.settleAuction(1);

    await attacker.attackWithdraw(1);
    expect(await attacker.reentrancyBlocked()).to.equal(true);
    expect(await auctionHouse.pendingReturns(1, attackerAddr)).to.equal(0);

    // 2. Reentrancy attempt on settleAuction (attacker as seller receiving payout)
    await nft.mintAsset(attackerAddr, METADATA_CID);
    const tokenId2 = 2;
    await attacker.createAsSeller(
      await nft.getAddress(),
      tokenId2,
      STARTING_PRICE,
      MIN_DEPOSIT,
      COMMIT_DURATION,
      REVEAL_DURATION,
      METADATA_CID
    );

    await auctionHouse.connect(bob).commitBid(2, computeCommitment(attackerBid, "bob2", bob.address), { value: attackerBid });
    await time.increase(COMMIT_DURATION);
    await auctionHouse.connect(bob).revealBid(2, attackerBid, "bob2");

    await time.increase(REVEAL_DURATION);
    await attacker.triggerSettleAttack(2);
    expect(await auctionHouse.getPhase(2)).to.equal(3); // Phase.SETTLED
    expect(await auctionHouse.pendingReturns(2, attackerAddr)).to.equal(attackerBid);

    // Reentrancy attempt when seller (attacker) pulls settled payout via withdrawRefund
    await attacker.attackWithdraw(2);
    expect(await attacker.reentrancyBlocked()).to.equal(true);
    expect(await auctionHouse.pendingReturns(2, attackerAddr)).to.equal(0);
  });

  it("Equal bids: first valid reveal wins and second bidder gets refund", async function () {
    const { nft, auctionHouse, seller, bob, charlie, tokenId } = await deployFixture();
    await createStandardAuction(auctionHouse, seller, nft, tokenId);

    const equalBid = ethers.parseEther("1.5");
    await auctionHouse.connect(bob).commitBid(1, computeCommitment(equalBid, "b", bob.address), { value: equalBid });
    await auctionHouse.connect(charlie).commitBid(1, computeCommitment(equalBid, "c", charlie.address), { value: equalBid });

    await time.increase(COMMIT_DURATION);
    await auctionHouse.connect(bob).revealBid(1, equalBid, "b");
    await auctionHouse.connect(charlie).revealBid(1, equalBid, "c");

    await time.increase(REVEAL_DURATION);
    await expect(auctionHouse.settleAuction(1))
      .to.emit(auctionHouse, "WinnerSelected")
      .withArgs(1, bob.address, equalBid);

    expect(await nft.ownerOf(tokenId)).to.equal(bob.address);
    expect(await auctionHouse.pendingReturns(1, charlie.address)).to.equal(equalBid);
  });

  it("commitBid rejects zero and below-minDeposit deposits", async function () {
    const { nft, auctionHouse, seller, bob, tokenId } = await deployFixture();
    await createStandardAuction(auctionHouse, seller, nft, tokenId);

    const commitment = computeCommitment(ethers.parseEther("1.5"), "sec", bob.address);

    await expect(
      auctionHouse.connect(bob).commitBid(1, commitment, { value: 0 })
    ).to.be.revertedWith("Deposit below minimum");

    await expect(
      auctionHouse.connect(bob).commitBid(1, commitment, { value: MIN_DEPOSIT - 1n })
    ).to.be.revertedWith("Deposit below minimum");
  });

  it("Outbid bidder can withdraw their full refund", async function () {
    const { nft, auctionHouse, seller, bob, charlie, tokenId } = await deployFixture();
    await createStandardAuction(auctionHouse, seller, nft, tokenId);

    const bobBid = ethers.parseEther("1.2");
    const charlieBid = ethers.parseEther("2.0");

    await auctionHouse.connect(bob).commitBid(1, computeCommitment(bobBid, "b", bob.address), { value: bobBid });
    await auctionHouse.connect(charlie).commitBid(1, computeCommitment(charlieBid, "c", charlie.address), { value: charlieBid });

    await time.increase(COMMIT_DURATION);
    await auctionHouse.connect(bob).revealBid(1, bobBid, "b");
    await auctionHouse.connect(charlie).revealBid(1, charlieBid, "c");

    expect(await auctionHouse.pendingReturns(1, bob.address)).to.equal(bobBid);
    await expect(auctionHouse.connect(bob).withdrawRefund(1))
      .to.emit(auctionHouse, "DepositRefunded")
      .withArgs(1, bob.address, bobBid);
    expect(await auctionHouse.pendingReturns(1, bob.address)).to.equal(0);
  });
});
