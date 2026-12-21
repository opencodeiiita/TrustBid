const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("AssetNFT", function () {
  async function deployAssetNFTFixture() {
    const [deployer, seller, buyer, thirdParty] = await ethers.getSigners();
    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();
    return { nft, deployer, seller, buyer, thirdParty };
  }

  describe("Deployment & ERC-721 Standard Compliance", function () {
    it("Sets collection name, symbol, owner, and zero initial supply", async function () {
      const { nft, deployer } = await loadFixture(deployAssetNFTFixture);

      expect(await nft.name()).to.equal("TrustBid Asset");
      expect(await nft.symbol()).to.equal("TBID");
      expect(await nft.owner()).to.equal(deployer.address);
      expect(await nft.totalMinted()).to.equal(0);
    });

    it("Supports ERC-165, ERC-721, ERC-721Metadata, and ERC-4906 interfaces", async function () {
      const { nft } = await loadFixture(deployAssetNFTFixture);

      expect(await nft.supportsInterface("0x01ffc9a7")).to.equal(true); // ERC165
      expect(await nft.supportsInterface("0x80ac58cd")).to.equal(true); // ERC721
      expect(await nft.supportsInterface("0x5b5e139f")).to.equal(true); // ERC721Metadata
      expect(await nft.supportsInterface("0x49064906")).to.equal(true); // ERC4906
      expect(await nft.supportsInterface("0xffffffff")).to.equal(false);
    });
  });

  describe("Minting, Metadata & Permissionless Access", function () {
    it("Mints an AssetNFT with IPFS metadataURI and emits expected events", async function () {
      const { nft, seller } = await loadFixture(deployAssetNFTFixture);
      const uri = "ipfs://QmExampleCID";

      const returnedTokenId = await nft.connect(seller).mintAsset.staticCall(seller.address, uri);
      expect(returnedTokenId).to.equal(1);

      await expect(nft.connect(seller).mintAsset(seller.address, uri))
        .to.emit(nft, "AssetMinted")
        .withArgs(1, seller.address, uri)
        .and.to.emit(nft, "Transfer")
        .withArgs(ethers.ZeroAddress, seller.address, 1)
        .and.to.emit(nft, "MetadataUpdate")
        .withArgs(1);

      expect(await nft.ownerOf(1)).to.equal(seller.address);
      expect(await nft.balanceOf(seller.address)).to.equal(1);
      expect(await nft.tokenURI(1)).to.equal(uri);
      expect(await nft.totalMinted()).to.equal(1);
    });

    it("Allows any non-owner user to mint without administrator approval", async function () {
      const { nft, deployer, seller, buyer, thirdParty } = await loadFixture(deployAssetNFTFixture);

      expect(seller.address).to.not.equal(deployer.address);
      expect(buyer.address).to.not.equal(deployer.address);
      expect(thirdParty.address).to.not.equal(deployer.address);

      await expect(nft.connect(seller).mintAsset(seller.address, "ipfs://QmWatchMetadata"))
        .to.emit(nft, "AssetMinted")
        .withArgs(1, seller.address, "ipfs://QmWatchMetadata");

      await expect(nft.connect(buyer).mintAsset(buyer.address, "ipfs://QmCarMetadata"))
        .to.emit(nft, "AssetMinted")
        .withArgs(2, buyer.address, "ipfs://QmCarMetadata");

      await expect(
        nft.connect(thirdParty).mintAsset(buyer.address, "https://gateway.pinata.cloud/ipfs/QmArtMetadata")
      )
        .to.emit(nft, "AssetMinted")
        .withArgs(3, buyer.address, "https://gateway.pinata.cloud/ipfs/QmArtMetadata");

      expect(await nft.ownerOf(1)).to.equal(seller.address);
      expect(await nft.ownerOf(2)).to.equal(buyer.address);
      expect(await nft.ownerOf(3)).to.equal(buyer.address);
      expect(await nft.balanceOf(seller.address)).to.equal(1);
      expect(await nft.balanceOf(buyer.address)).to.equal(2);
      expect(await nft.totalMinted()).to.equal(3);
    });

    it("Assigns strictly unique sequential token IDs and preserves distinct token URIs", async function () {
      const { nft, seller, buyer } = await loadFixture(deployAssetNFTFixture);
      const uris = [
        "ipfs://QmFirstAssetCID",
        "ipfs://QmSecondAssetCID",
        "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      ];

      const recipients = [seller.address, buyer.address, seller.address];
      const mintedIds = new Set();

      for (let i = 0; i < uris.length; i++) {
        const expectedId = BigInt(i + 1);
        const simulatedId = await nft.connect(seller).mintAsset.staticCall(recipients[i], uris[i]);
        expect(simulatedId).to.equal(expectedId);
        mintedIds.add(simulatedId);

        await nft.connect(seller).mintAsset(recipients[i], uris[i]);
        expect(await nft.tokenURI(expectedId)).to.equal(uris[i]);
        expect(await nft.ownerOf(expectedId)).to.equal(recipients[i]);
      }

      expect(mintedIds.size).to.equal(uris.length);
      expect(await nft.totalMinted()).to.equal(uris.length);
    });
  });

  describe("Input Validation & Edge Cases", function () {
    it("Reverts when minting to the zero address", async function () {
      const { nft, seller } = await loadFixture(deployAssetNFTFixture);

      await expect(
        nft.connect(seller).mintAsset(ethers.ZeroAddress, "ipfs://QmExampleCID")
      ).to.be.revertedWith("Invalid recipient");
      expect(await nft.totalMinted()).to.equal(0);
    });

    it("Reverts when metadataURI is empty or whitespace-only", async function () {
      const { nft, seller } = await loadFixture(deployAssetNFTFixture);

      await expect(nft.connect(seller).mintAsset(seller.address, "")).to.be.revertedWith(
        "Empty metadataURI"
      );
      await expect(nft.connect(seller).mintAsset(seller.address, "   ")).to.be.revertedWith(
        "Empty metadataURI"
      );
      await expect(nft.connect(seller).mintAsset(seller.address, "\t\n\r")).to.be.revertedWith(
        "Empty metadataURI"
      );
      expect(await nft.totalMinted()).to.equal(0);
    });

    it("Reverts when querying ownerOf or tokenURI for nonexistent tokens", async function () {
      const { nft } = await loadFixture(deployAssetNFTFixture);

      await expect(nft.ownerOf(0))
        .to.be.revertedWithCustomError(nft, "ERC721NonexistentToken")
        .withArgs(0);
      await expect(nft.tokenURI(1))
        .to.be.revertedWithCustomError(nft, "ERC721NonexistentToken")
        .withArgs(1);
    });

    it("Reverts when safely minting to a contract that does not implement IERC721Receiver", async function () {
      const { nft, seller, buyer, thirdParty } = await loadFixture(deployAssetNFTFixture);
      const DisputeDAO = await ethers.getContractFactory("DisputeDAO");
      const nonReceiverContract = await DisputeDAO.deploy([
        seller.address,
        buyer.address,
        thirdParty.address,
      ]);
      await nonReceiverContract.waitForDeployment();
      const targetAddress = await nonReceiverContract.getAddress();

      await expect(nft.connect(seller).mintAsset(targetAddress, "ipfs://QmContractTarget"))
        .to.be.revertedWithCustomError(nft, "ERC721InvalidReceiver")
        .withArgs(targetAddress);
    });
  });

  describe("ERC-721 Transfers & Approvals", function () {
    it("Allows approved address transfer and preserves tokenURI", async function () {
      const { nft, seller, buyer, thirdParty } = await loadFixture(deployAssetNFTFixture);
      const uri = "ipfs://QmRolexWatchCID";

      await nft.connect(seller).mintAsset(seller.address, uri);
      await nft.connect(seller).approve(thirdParty.address, 1);
      expect(await nft.getApproved(1)).to.equal(thirdParty.address);

      await expect(nft.connect(thirdParty).transferFrom(seller.address, buyer.address, 1))
        .to.emit(nft, "Transfer")
        .withArgs(seller.address, buyer.address, 1);

      expect(await nft.ownerOf(1)).to.equal(buyer.address);
      expect(await nft.balanceOf(seller.address)).to.equal(0);
      expect(await nft.balanceOf(buyer.address)).to.equal(1);
      expect(await nft.tokenURI(1)).to.equal(uri);
      expect(await nft.getApproved(1)).to.equal(ethers.ZeroAddress);
    });

    it("Supports operator approval via setApprovalForAll and rejects unauthorized transfers", async function () {
      const { nft, seller, buyer, thirdParty } = await loadFixture(deployAssetNFTFixture);

      await nft.connect(seller).mintAsset(seller.address, "ipfs://QmVintageCarCID");

      await expect(nft.connect(buyer).transferFrom(seller.address, buyer.address, 1))
        .to.be.revertedWithCustomError(nft, "ERC721InsufficientApproval")
        .withArgs(buyer.address, 1);

      await nft.connect(seller).setApprovalForAll(thirdParty.address, true);
      expect(await nft.isApprovedForAll(seller.address, thirdParty.address)).to.equal(true);

      await nft
        .connect(thirdParty)
        ["safeTransferFrom(address,address,uint256)"](seller.address, buyer.address, 1);

      expect(await nft.ownerOf(1)).to.equal(buyer.address);
      expect(await nft.tokenURI(1)).to.equal("ipfs://QmVintageCarCID");
    });
  });
});
