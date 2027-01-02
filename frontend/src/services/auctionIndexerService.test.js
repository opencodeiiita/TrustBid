import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  fetchAuctionPage,
  filterAuctionsByPhase,
  formatAuctionRecord,
  mergeAuctionRecords,
  readBlockchainConfig,
} from "./auctionIndexerService.js";

const VALID_ADDR = "0x1111111111111111111111111111111111111111";
const SELLER = "0x2222222222222222222222222222222222222222";
const NFT = "0x3333333333333333333333333333333333333333";
const CID = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";

function makeRawAuction(id, overrides = {}) {
  return {
    auctionId: BigInt(id),
    seller: SELLER,
    nftAddress: NFT,
    tokenId: BigInt(id) + 1n,
    metadataCID: CID,
    startingPrice: 123456789012345678912n,
    minDeposit: 100000000000000000n,
    commitDeadline: 1800003600n,
    revealDeadline: 1800005400n,
    highestBidder: "0x0000000000000000000000000000000000000000",
    highestBid: 0n,
    status: 0n,
    ...overrides,
  };
}

function makeMockContract(items, phaseMap = {}) {
  return {
    getAuctionCount: async () => BigInt(items.length),
    auctions: async (id) => items[Number(id)],
    getPhase: async (id) => BigInt(phaseMap[Number(id)] ?? 0),
  };
}

describe("auctionIndexerService", () => {
  it("validates VITE_RPC_URL, VITE_CONTRACT_ADDRESS, and VITE_CHAIN_ID", () => {
    assert.equal(readBlockchainConfig({}).ok, false);
    assert.equal(
      readBlockchainConfig({
        VITE_RPC_URL: "http://127.0.0.1:8545",
        VITE_CONTRACT_ADDRESS: "0x0000000000000000000000000000000000000000",
        VITE_CHAIN_ID: "31337",
      }).ok,
      false
    );
    const valid = readBlockchainConfig({
      VITE_RPC_URL: "http://127.0.0.1:8545",
      VITE_CONTRACT_ADDRESS: VALID_ADDR,
      VITE_CHAIN_ID: "31337",
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.chainId, 31337n);
  });

  it("retrieves auction ID 0 and preserves large Wei precision", async () => {
    const raw = [makeRawAuction(0)];
    const contract = makeMockContract(raw, { 0: 0 });
    const ipfs = {
      fetchMetadata: async () => ({
        metadata: { name: "Auction Zero", description: "First", image: "https://gw/0.png" },
        error: null,
      }),
    };

    const page = await fetchAuctionPage(contract, ipfs, { offset: 0n, limit: 6n });
    assert.equal(page.total, 1n);
    assert.equal(page.nextOffset, null);
    assert.equal(page.auctions.length, 1);
    assert.equal(page.auctions[0].auctionId, "0");
    assert.equal(page.auctions[0].tokenId, "1");
    assert.equal(page.auctions[0].startingPriceWei, "123456789012345678912");
    assert.equal(page.auctions[0].startPrice, "123.456789012345678912 ETH");
    assert.equal(page.auctions[0].minDeposit, "0.1 ETH");
    assert.equal(page.auctions[0].phase, "COMMIT");
    assert.equal(page.auctions[0].title, "Auction Zero");
  });

  it("paginates cleanly and prevents duplicate cards on refresh", async () => {
    const raw = [0, 1, 2, 3].map((i) => makeRawAuction(i));
    const contract = makeMockContract(raw, { 0: 0, 1: 1, 2: 2, 3: 3 });

    const page1 = await fetchAuctionPage(contract, null, { offset: 0n, limit: 2n });
    assert.equal(page1.auctions.length, 2);
    assert.equal(page1.nextOffset, 2n);

    const page2 = await fetchAuctionPage(contract, null, { offset: page1.nextOffset, limit: 2n });
    assert.equal(page2.auctions.length, 2);
    assert.equal(page2.nextOffset, null);

    const merged = mergeAuctionRecords(page1.auctions, page2.auctions);
    assert.deepEqual(
      merged.map((a) => a.auctionId),
      ["0", "1", "2", "3"]
    );

    const refreshed = mergeAuctionRecords(merged, page1.auctions);
    assert.equal(refreshed.length, 4);
  });

  it("keeps status DISPUTED separate from phase enum and filters accurately", () => {
    const auctions = [
      formatAuctionRecord({ ...makeRawAuction(0), phase: "COMMIT" }),
      formatAuctionRecord({ ...makeRawAuction(1), phase: "REVEAL" }),
      formatAuctionRecord({ ...makeRawAuction(2), phase: "ENDED" }),
      formatAuctionRecord({ ...makeRawAuction(3, { status: 1n }), phase: "SETTLED" }),
      formatAuctionRecord({ ...makeRawAuction(4, { status: 3n }), phase: "COMMIT" }),
    ];

    assert.equal(filterAuctionsByPhase(auctions, "ALL").length, 5);
    assert.deepEqual(filterAuctionsByPhase(auctions, "COMMIT").map((a) => a.auctionId), ["0"]);
    assert.deepEqual(filterAuctionsByPhase(auctions, "REVEAL").map((a) => a.auctionId), ["1"]);
    assert.deepEqual(filterAuctionsByPhase(auctions, "ENDED").map((a) => a.auctionId), ["2"]);
    assert.deepEqual(filterAuctionsByPhase(auctions, "SETTLED").map((a) => a.auctionId), ["3"]);
    assert.deepEqual(filterAuctionsByPhase(auctions, "DISPUTED").map((a) => a.auctionId), ["4"]);
  });

  it("handles empty auction list and propagates RPC failures", async () => {
    const emptyPage = await fetchAuctionPage(makeMockContract([]), null, { offset: 0n, limit: 6n });
    assert.equal(emptyPage.total, 0n);
    assert.equal(emptyPage.auctions.length, 0);
    assert.equal(emptyPage.nextOffset, null);

    const failingContract = {
      getAuctionCount: async () => {
        throw new Error("RPC down");
      },
    };
    await assert.rejects(
      () => fetchAuctionPage(failingContract, null, { offset: 0n, limit: 6n }),
      /RPC down/
    );
  });
});
