const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("AuctionHouse Security & Lifecycle", function () {
  const STARTING_PRICE = ethers.parseEther("1.0");
  const MIN_DEPOSIT = ethers.parseEther("0.1");
  const COMMIT_DURATION = 3600;
  const REVEAL_DURATION = 1800;
  const METADATA_CID = "QmVintageWatchAuctionCID001";
  const TOKEN_URI = "ipfs://QmVintageWatchAuctionCID001";

  async function deployFixture() {
    const [deployer, seller, otherUser, bidder] = await ethers.getSigners();

    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();

    const AuctionHouse = await ethers.getContractFactory("AuctionHouse");
    const auctionHouse = await AuctionHouse.deploy();
    await auctionHouse.waitForDeployment();

    await nft.connect(seller).mintAsset(seller.address, TOKEN_URI);

    return { nft, auctionHouse, deployer, seller, otherUser, bidder };
  }

  describe("Deployment", function () {
    it("Deploys AuctionHouse with zero auctions", async function () {
      const { auctionHouse } = await deployFixture();
      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await auctionHouse.nextAuctionId()).to.equal(0);
    });
  });

  describe("createAuction - Happy Path & Escrow", function () {
    it("Creates an auction, transfers NFT into escrow, initializes state and deadlines, and emits AuctionCreated", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();
      const houseAddr = await auctionHouse.getAddress();

      await nft.connect(seller).approve(houseAddr, 1);

      const expectedId = await auctionHouse
        .connect(seller)
        .createAuction.staticCall(
          nftAddr,
          1,
          STARTING_PRICE,
          MIN_DEPOSIT,
          COMMIT_DURATION,
          REVEAL_DURATION,
          METADATA_CID
        );
      expect(expectedId).to.equal(1);

      const tx = await auctionHouse
        .connect(seller)
        .createAuction(
          nftAddr,
          1,
          STARTING_PRICE,
          MIN_DEPOSIT,
          COMMIT_DURATION,
          REVEAL_DURATION,
          METADATA_CID
        );
      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt.blockNumber);
      const expectedCommitDeadline = BigInt(block.timestamp) + BigInt(COMMIT_DURATION);
      const expectedRevealDeadline = expectedCommitDeadline + BigInt(REVEAL_DURATION);

      await expect(tx)
        .to.emit(auctionHouse, "AuctionCreated")
        .withArgs(
          1,
          seller.address,
          nftAddr,
          1,
          STARTING_PRICE,
          expectedCommitDeadline,
          expectedRevealDeadline,
          METADATA_CID
        );

      expect(await nft.ownerOf(1)).to.equal(houseAddr);
      expect(await auctionHouse.getAuctionCount()).to.equal(1);

      const auction = await auctionHouse.auctions(1);
      expect(auction.auctionId).to.equal(1);
      expect(auction.seller).to.equal(seller.address);
      expect(auction.nftAddress).to.equal(nftAddr);
      expect(auction.tokenId).to.equal(1);
      expect(auction.metadataCID).to.equal(METADATA_CID);
      expect(auction.startingPrice).to.equal(STARTING_PRICE);
      expect(auction.minDeposit).to.equal(MIN_DEPOSIT);
      expect(auction.commitDeadline).to.equal(expectedCommitDeadline);
      expect(auction.revealDeadline).to.equal(expectedRevealDeadline);
      expect(auction.highestBidder).to.equal(ethers.ZeroAddress);
      expect(auction.highestBid).to.equal(0);
      expect(auction.status).to.equal(0); // AuctionStatus.ACTIVE

      expect(await auctionHouse.getPhase(1)).to.equal(0); // Phase.COMMIT
    });

    it("Allows creating an auction using setApprovalForAll operator approval", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();
      const houseAddr = await auctionHouse.getAddress();

      await nft.connect(seller).setApprovalForAll(houseAddr, true);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddr,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.emit(auctionHouse, "AuctionCreated");

      expect(await nft.ownerOf(1)).to.equal(houseAddr);
      expect(await auctionHouse.getAuctionCount()).to.equal(1);
    });

    it("Creates multiple auctions with unique sequential IDs and permissionless access", async function () {
      const { nft, auctionHouse, seller, otherUser } = await deployFixture();
      const nftAddr = await nft.getAddress();
      const houseAddr = await auctionHouse.getAddress();

      await nft.connect(otherUser).mintAsset(otherUser.address, "ipfs://QmItem2");
      await nft.connect(seller).mintAsset(seller.address, "ipfs://QmItem3");

      await nft.connect(seller).approve(houseAddr, 1);
      await nft.connect(otherUser).approve(houseAddr, 2);
      await nft.connect(seller).approve(houseAddr, 3);

      await auctionHouse
        .connect(seller)
        .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, "QmItem1");
      await auctionHouse
        .connect(otherUser)
        .createAuction(nftAddr, 2, ethers.parseEther("2"), ethers.parseEther("0.2"), 1200, 900, "QmItem2");
      await auctionHouse
        .connect(seller)
        .createAuction(nftAddr, 3, ethers.parseEther("0.5"), ethers.parseEther("0.05"), 300, 300, "QmItem3");

      expect(await auctionHouse.getAuctionCount()).to.equal(3);
      expect((await auctionHouse.auctions(1)).seller).to.equal(seller.address);
      expect((await auctionHouse.auctions(2)).seller).to.equal(otherUser.address);
      expect((await auctionHouse.auctions(3)).seller).to.equal(seller.address);
      expect(await nft.ownerOf(1)).to.equal(houseAddr);
      expect(await nft.ownerOf(2)).to.equal(houseAddr);
      expect(await nft.ownerOf(3)).to.equal(houseAddr);
    });

    it("Transitions getPhase accurately from COMMIT to REVEAL to ENDED", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();
      const houseAddr = await auctionHouse.getAddress();

      await nft.connect(seller).approve(houseAddr, 1);
      await auctionHouse
        .connect(seller)
        .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, REVEAL_DURATION, METADATA_CID);

      expect(await auctionHouse.getPhase(1)).to.equal(0); // COMMIT

      await time.increase(COMMIT_DURATION);
      expect(await auctionHouse.getPhase(1)).to.equal(1); // REVEAL

      await time.increase(REVEAL_DURATION);
      expect(await auctionHouse.getPhase(1)).to.equal(2); // ENDED
    });
  });

  describe("createAuction - Validation, Escrow Protection & Reentrancy", function () {
    it("Reverts with InvalidNFTAddress for zero address, EOA, and non-ERC721 contracts", async function () {
      const { auctionHouse, seller } = await deployFixture();

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(ethers.ZeroAddress, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidNFTAddress");

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(seller.address, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidNFTAddress");

      const Empty = await ethers.getContractFactory("MockEmptyContract");
      const empty = await Empty.deploy();
      await empty.waitForDeployment();

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(await empty.getAddress(), 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.reverted;

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
    });

    it("Reverts on zero startingPrice, minDeposit, commitDuration, or revealDuration", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();
      await nft.connect(seller).approve(await auctionHouse.getAddress(), 1);

      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, 0, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidStartingPrice");

      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, STARTING_PRICE, 0, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidMinDeposit");

      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 0, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidCommitDuration");

      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 0, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidRevealDuration");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await nft.ownerOf(1)).to.equal(seller.address);
    });

    it("Reverts with EmptyMetadataCID for empty or whitespace-only CID", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();
      await nft.connect(seller).approve(await auctionHouse.getAddress(), 1);

      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, "")
      ).to.be.revertedWithCustomError(auctionHouse, "EmptyMetadataCID");

      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, "   \t\n\r ")
      ).to.be.revertedWithCustomError(auctionHouse, "EmptyMetadataCID");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
    });

    it("Reverts with NotNFTOwner when caller does not own the NFT", async function () {
      const { nft, auctionHouse, seller, otherUser } = await deployFixture();
      const nftAddr = await nft.getAddress();
      await nft.connect(seller).approve(await auctionHouse.getAddress(), 1);

      await expect(
        auctionHouse
          .connect(otherUser)
          .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NotNFTOwner");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await nft.ownerOf(1)).to.equal(seller.address);
    });

    it("Reverts with NFTNotApproved when AuctionHouse is not approved", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await nft.ownerOf(1)).to.equal(seller.address);
    });

    it("Prevents the same NFT from being listed in multiple active auctions simultaneously", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();
      await nft.connect(seller).approve(await auctionHouse.getAddress(), 1);

      await auctionHouse
        .connect(seller)
        .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTAlreadyInEscrow");

      expect(await auctionHouse.getAuctionCount()).to.equal(1);
    });

    it("Reverts cleanly with EscrowTransferFailed when transferFrom does not move custody", async function () {
      const { auctionHouse, seller } = await deployFixture();
      const MockNoOp = await ethers.getContractFactory("MockNoOpERC721");
      const mockNft = await MockNoOp.deploy();
      await mockNft.waitForDeployment();
      const mockAddr = await mockNft.getAddress();

      await mockNft.mint(seller.address, 1);
      await mockNft.connect(seller).approve(await auctionHouse.getAddress(), 1);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(mockAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "EscrowTransferFailed");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await mockNft.ownerOf(1)).to.equal(seller.address);
    });

    it("Blocks reentrancy attacks during transferFrom via ReentrancyGuard", async function () {
      const { auctionHouse, seller } = await deployFixture();
      const houseAddr = await auctionHouse.getAddress();

      const MockReentrant = await ethers.getContractFactory("MockReentrantERC721");
      const reentrantNft = await MockReentrant.deploy(houseAddr);
      await reentrantNft.waitForDeployment();
      const reentrantAddr = await reentrantNft.getAddress();

      await reentrantNft.mint(seller.address, 1);
      await reentrantNft.connect(seller).approve(houseAddr, 1);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(reentrantAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "ReentrancyGuardReentrantCall");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await reentrantNft.ownerOf(1)).to.equal(seller.address);
    });

    it("Reverts when querying getPhase for a non-existent auction", async function () {
      const { auctionHouse } = await deployFixture();
      await expect(auctionHouse.getPhase(999)).to.be.revertedWith("Auction does not exist");
    });

    it("Reverts on deadline overflow", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();
      await nft.connect(seller).approve(await auctionHouse.getAddress(), 1);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, ethers.MaxUint256, 600, METADATA_CID)
      ).to.be.reverted;

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await nft.ownerOf(1)).to.equal(seller.address);
    });

    it("Reverts on second-stage revealDeadline overflow without leaving partial state", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();
      await nft.connect(seller).approve(await auctionHouse.getAddress(), 1);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, ethers.MaxUint256, METADATA_CID)
      ).to.be.reverted;

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await nft.ownerOf(1)).to.equal(seller.address);
    });

    it("Reverts when listing a non-existent token ID and leaves state clean", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(nftAddr, 999, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(nft, "ERC721NonexistentToken");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
    });

    it("Accepts minimal valid positive boundary values (1 wei, 1 second)", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();
      const houseAddr = await auctionHouse.getAddress();
      await nft.connect(seller).approve(houseAddr, 1);

      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, 1, 1, 1, 1, "a")
      ).to.emit(auctionHouse, "AuctionCreated");

      const auction = await auctionHouse.auctions(1);
      expect(auction.startingPrice).to.equal(1);
      expect(auction.minDeposit).to.equal(1);
      expect(auction.revealDeadline - auction.commitDeadline).to.equal(1);
      expect(await nft.ownerOf(1)).to.equal(houseAddr);
    });

    it("Allows another caller to list a different NFT contract with the same tokenId", async function () {
      const { nft, auctionHouse, seller, otherUser } = await deployFixture();
      const AssetNFT = await ethers.getContractFactory("AssetNFT");
      const secondNft = await AssetNFT.deploy();
      await secondNft.waitForDeployment();
      await secondNft.connect(otherUser).mintAsset(otherUser.address, "ipfs://QmSecondCollection1");

      const houseAddr = await auctionHouse.getAddress();
      await nft.connect(seller).approve(houseAddr, 1);
      await secondNft.connect(otherUser).approve(houseAddr, 1);

      await auctionHouse
        .connect(seller)
        .createAuction(await nft.getAddress(), 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, "QmCol1");
      await auctionHouse
        .connect(otherUser)
        .createAuction(await secondNft.getAddress(), 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, "QmCol2");

      expect(await auctionHouse.getAuctionCount()).to.equal(2);
      expect((await auctionHouse.auctions(1)).nftAddress).to.equal(await nft.getAddress());
      expect((await auctionHouse.auctions(2)).nftAddress).to.equal(await secondNft.getAddress());
    });

    it("Prevents a third party from re-listing an already escrowed NFT", async function () {
      const { nft, auctionHouse, seller, otherUser } = await deployFixture();
      const nftAddr = await nft.getAddress();
      await nft.connect(seller).approve(await auctionHouse.getAddress(), 1);

      await auctionHouse
        .connect(seller)
        .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID);

      await expect(
        auctionHouse
          .connect(otherUser)
          .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTAlreadyInEscrow");
    });

    it("Keeps failed attempts from advancing nextAuctionId before a valid creation", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const nftAddr = await nft.getAddress();

      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");

      await nft.connect(seller).approve(await auctionHouse.getAddress(), 1);
      await auctionHouse
        .connect(seller)
        .createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID);

      expect(await auctionHouse.getAuctionCount()).to.equal(1);
      expect((await auctionHouse.auctions(1)).auctionId).to.equal(1);
    });

    it("Reverts with NFTNotApproved when approved to another address or after approval revocation", async function () {
      const { nft, auctionHouse, seller, otherUser } = await deployFixture();
      const nftAddr = await nft.getAddress();
      const houseAddr = await auctionHouse.getAddress();

      await nft.connect(seller).approve(otherUser.address, 1);
      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");

      await nft.connect(seller).setApprovalForAll(houseAddr, true);
      await nft.connect(seller).setApprovalForAll(houseAddr, false);
      await expect(
        auctionHouse.connect(seller).createAuction(nftAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
    });

    it("Reverts with EscrowTransferFailed when a malicious NFT redirects transferFrom to wrong recipient", async function () {
      const { auctionHouse, seller, otherUser } = await deployFixture();
      const houseAddr = await auctionHouse.getAddress();

      const MockRedirect = await ethers.getContractFactory("MockRedirectERC721");
      const redirectNft = await MockRedirect.deploy(otherUser.address);
      await redirectNft.waitForDeployment();
      const redirectAddr = await redirectNft.getAddress();

      await redirectNft.mint(seller.address, 1);
      await redirectNft.connect(seller).approve(houseAddr, 1);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(redirectAddr, 1, STARTING_PRICE, MIN_DEPOSIT, 600, 600, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "EscrowTransferFailed");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await redirectNft.ownerOf(1)).to.equal(seller.address);
    });
  });

  // Pending (out of scope for issue #132):
  // - 3-bidder commit-reveal lifecycle
  // - Tampered reveal rejection & non-revealer deposit slashing
  // - Zero-bid fallback & settlement / pull-payment refund withdrawal
});
