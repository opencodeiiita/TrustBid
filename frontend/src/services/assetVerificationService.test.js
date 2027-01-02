import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MATCH_REASON,
  buildGatewayUrl,
  normalizeCid,
  verifyAssetUniqueness,
} from "./assetVerificationService.js";

// CID fixtures generated with the reference multiformats implementation.
// PAIR is one dag-pb multihash written both ways: CIDv0 and its CIDv1 form.
const PAIR_V0 = "QmXfcW21XtcxCGqh4fanaaHaSZDhvPRVUWYMGvzLdKb6ep";
const PAIR_V1 = "bafybeiekss4hxwy22r7e6kpfn3ymuu67vlctk3pzijklqlcnxflu4vgzou";
const CID_ASSET_A = "bafkreifbp2x55sxjfj5er2zz24ex7ez6xhv3mmyrs7kbgimaguoispmphi";
const CID_ASSET_B = "bafkreieob2jqitprytxfb3hwwlav2kiwhivoiezmu7n7eduh7ww3a7ws4a";
const CID_CERT_ONE = "bafkreihv77y4c6577hbjhcvpresuyfflrlw52q66bg23xhzbgxvrsfdiie";
const CID_CERT_TWO = "bafkreiagkk7bdostsnqwm7r4n7sl2lbmtof6gaqiz5krk34zp45com6xp4";
const CID_SHARED = "bafkreig6ipzeagfsagh34qj7ugthhpjq5v5v5ovxbzzaz7ntjruryxodi4";
const CID_PROPOSED = "bafkreiagqbr56563q5s33u7xv4tghnz6wnerglbs56fp3b44avxvqakyzm";

function makeContract(tokenUris, overrides = {}) {
  return {
    totalMinted: async () => tokenUris.length,
    tokenURI: async (tokenId) => {
      const value = tokenUris[tokenId - 1];
      if (value instanceof Error) {
        throw value;
      }
      return value;
    },
    ...overrides,
  };
}

function makeFetch(metadataByCid) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const cid = url.split("/ipfs/")[1];
    const entry = metadataByCid[cid];
    if (entry === undefined) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (entry instanceof Error) {
      throw entry;
    }
    return { ok: true, status: 200, json: async () => entry };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

describe("normalizeCid", () => {
  it("collapses CIDv0 and CIDv1 of the same multihash to one key", () => {
    const fromV0 = normalizeCid(PAIR_V0);
    const fromV1 = normalizeCid(PAIR_V1);

    assert.equal(fromV0.valid, true);
    assert.equal(fromV1.valid, true);
    assert.equal(fromV0.cid, PAIR_V1);
    assert.equal(fromV1.cid, PAIR_V1);
  });

  it("accepts ipfs:// and gateway URL forms", () => {
    assert.equal(normalizeCid(`ipfs://${CID_ASSET_A}`).cid, CID_ASSET_A);
    assert.equal(normalizeCid(`https://ipfs.io/ipfs/${CID_ASSET_A}`).cid, CID_ASSET_A);
    assert.equal(normalizeCid(`/ipfs/${CID_ASSET_A}?filename=x.json`).cid, CID_ASSET_A);
  });

  it("rejects malformed and empty values", () => {
    assert.equal(normalizeCid("not-a-cid").valid, false);
    assert.equal(normalizeCid("").valid, false);
    assert.equal(normalizeCid(null).valid, false);
    assert.equal(normalizeCid("ipfs://").valid, false);
    assert.equal(normalizeCid("bafkreifbp2x55sxjfj5er2zz24ex7ez6xhv3mmyrs7kbgimaguoispmph").valid, false);
  });
});

describe("buildGatewayUrl", () => {
  it("joins the configured gateway without duplicating slashes", () => {
    assert.equal(buildGatewayUrl("https://gateway.example/ipfs/", "bafyabc"), "https://gateway.example/ipfs/bafyabc");
    assert.equal(buildGatewayUrl("https://gateway.example/ipfs", "bafyabc"), "https://gateway.example/ipfs/bafyabc");
  });
});

describe("verifyAssetUniqueness", () => {
  it("reports nothing to check when no AssetNFT has been minted", async () => {
    const fetchImpl = makeFetch({});
    const result = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      contract: makeContract([]),
      fetchImpl,
    });

    assert.equal(result.duplicateDetected, false);
    assert.equal(result.scanned, true);
    assert.equal(result.incomplete, false);
    assert.equal(result.checkedCount, 0);
    assert.equal(result.safeToTreatAsUnique, true);
    assert.equal(fetchImpl.calls.length, 0);
  });

  it("detects an identical metadata CID without fetching metadata", async () => {
    const fetchImpl = makeFetch({});

    const result = await verifyAssetUniqueness({
      metadataCid: CID_SHARED,
      contract: makeContract([`ipfs://${CID_SHARED}`]),
      fetchImpl,
    });

    assert.equal(result.duplicateDetected, true);
    assert.deepEqual(result.reasons, [MATCH_REASON.METADATA]);
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0].tokenId, 1);
    assert.equal(result.matches[0].reason, MATCH_REASON.METADATA);
    assert.equal(fetchImpl.calls.length, 0);
  });

  it("detects an identical ownership certificate across different metadata records", async () => {
    const fetchImpl = makeFetch({
      [CID_ASSET_A]: {
        name: "Warehouse invoice",
        description: "A registered asset",
        image: "ipfs://image",
        certificate: `ipfs://${CID_CERT_ONE}`,
      },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      certificateCid: CID_CERT_ONE,
      contract: makeContract([`ipfs://${CID_ASSET_A}`]),
      fetchImpl,
    });

    assert.equal(result.duplicateDetected, true);
    assert.deepEqual(result.reasons, [MATCH_REASON.CERTIFICATE]);
    assert.equal(result.matches[0].tokenId, 1);
    assert.equal(result.matches[0].certificateCid, CID_CERT_ONE);
    assert.equal(result.scanned, true);
  });

  it("returns every matching token id and both reasons", async () => {
    const fetchImpl = makeFetch({
      [CID_ASSET_B]: { name: "second", certificate: CID_CERT_ONE },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_SHARED,
      certificateCid: CID_CERT_ONE,
      contract: makeContract([`ipfs://${CID_SHARED}`, `ipfs://${CID_ASSET_B}`, `ipfs://${CID_ASSET_B}`]),
      fetchImpl,
    });

    assert.equal(result.duplicateDetected, true);
    assert.deepEqual(result.matches.map((match) => match.tokenId), [1, 2, 3]);
    assert.deepEqual(result.reasons, [MATCH_REASON.METADATA, MATCH_REASON.CERTIFICATE]);
    // Two tokens share one metadata CID, so the metadata is fetched once.
    assert.equal(fetchImpl.calls.length, 1);
  });

  it("does not flag assets that carry different certificates", async () => {
    const fetchImpl = makeFetch({
      [CID_ASSET_A]: { name: "other", certificate: CID_CERT_TWO },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      certificateCid: CID_CERT_ONE,
      contract: makeContract([`ipfs://${CID_ASSET_A}`]),
      fetchImpl,
    });

    assert.equal(result.duplicateDetected, false);
    assert.deepEqual(result.matches, []);
    assert.equal(result.scanned, true);
    assert.equal(result.safeToTreatAsUnique, true);
  });

  it("handles existing assets that have no ownership certificate", async () => {
    const fetchImpl = makeFetch({
      [CID_ASSET_A]: { name: "no certificate here", image: "ipfs://image" },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      certificateCid: CID_CERT_ONE,
      contract: makeContract([`ipfs://${CID_ASSET_A}`]),
      fetchImpl,
    });

    assert.equal(result.duplicateDetected, false);
    assert.equal(result.incomplete, false);
    assert.equal(result.safeToTreatAsUnique, true);
  });

  it("skips the metadata scan when the proposed asset has no certificate", async () => {
    const fetchImpl = makeFetch({
      [CID_ASSET_A]: { name: "other", certificate: CID_CERT_ONE },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      contract: makeContract([`ipfs://${CID_ASSET_A}`]),
      fetchImpl,
    });

    assert.equal(result.duplicateDetected, false);
    assert.equal(result.scanned, true);
    assert.equal(fetchImpl.calls.length, 0);
  });

  it("compares equivalent CID representations instead of raw strings", async () => {
    const result = await verifyAssetUniqueness({
      metadataCid: PAIR_V1,
      contract: makeContract([`ipfs://${PAIR_V0}`]),
      fetchImpl: makeFetch({}),
    });

    assert.equal(result.duplicateDetected, true);
    assert.equal(result.matches[0].metadataCid, PAIR_V1);
  });

  it("reports an invalid proposed CID as incomplete, never as unique", async () => {
    const result = await verifyAssetUniqueness({
      metadataCid: "not-a-cid",
      contract: makeContract([]),
      fetchImpl: makeFetch({}),
    });

    assert.equal(result.duplicateDetected, false);
    assert.equal(result.scanned, false);
    assert.equal(result.incomplete, true);
    assert.equal(result.safeToTreatAsUnique, false);
    assert.match(result.error.reason, /Invalid proposed metadata CID/);
  });

  it("records a malformed tokenURI as a failed check and stays incomplete", async () => {
    const result = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      certificateCid: CID_CERT_ONE,
      contract: makeContract([`ipfs://${CID_ASSET_A}`, "ipfs://broken-cid"]),
      fetchImpl: makeFetch({ [CID_ASSET_A]: { name: "ok" } }),
    });

    assert.equal(result.checkedCount, 2);
    assert.equal(result.failedCount, 1);
    assert.equal(result.failures[0].tokenId, 2);
    assert.equal(result.scanned, false);
    assert.equal(result.safeToTreatAsUnique, false);
  });

  it("treats unavailable metadata as incomplete", async () => {
    const result = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      certificateCid: CID_CERT_ONE,
      contract: makeContract([`ipfs://${CID_ASSET_A}`]),
      fetchImpl: makeFetch({}),
    });

    assert.equal(result.failedCount, 1);
    assert.equal(result.incomplete, true);
    assert.equal(result.safeToTreatAsUnique, false);
    assert.match(result.failures[0].reason, /Gateway request failed: 404/);
  });

  it("times out a slow gateway request and reports it as incomplete", async () => {
    const hangingFetch = (url, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("The operation was aborted")));
      });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      certificateCid: CID_CERT_ONE,
      contract: makeContract([`ipfs://${CID_ASSET_A}`]),
      fetchImpl: hangingFetch,
      timeoutMs: 10,
    });

    assert.equal(result.incomplete, true);
    assert.equal(result.safeToTreatAsUnique, false);
    assert.match(result.failures[0].reason, /aborted/);
  });

  it("does not exceed the configured concurrency", async () => {
    const tokenUris = [CID_ASSET_A, CID_ASSET_B, CID_SHARED, CID_CERT_ONE, CID_CERT_TWO, CID_PROPOSED];
    const metadataByCid = {};
    for (const cid of tokenUris) {
      metadataByCid[cid] = { name: cid };
    }

    let inFlight = 0;
    let peak = 0;
    const fetchImpl = async (url) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const cid = url.split("/ipfs/")[1];
      inFlight -= 1;
      return { ok: true, status: 200, json: async () => metadataByCid[cid] };
    };

    const scan = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      certificateCid: CID_CERT_ONE,
      contract: makeContract(tokenUris),
      fetchImpl,
      maxConcurrency: 2,
    });

    assert.equal(scan.checkedCount, 6);
    assert.ok(peak <= 2, `peak concurrency was ${peak}`);
    assert.equal(scan.scanned, true);
  });

  it("reports a contract read failure as incomplete", async () => {
    const result = await verifyAssetUniqueness({
      metadataCid: CID_PROPOSED,
      contract: makeContract([], {
        totalMinted: async () => {
          throw new Error("rpc unavailable");
        },
      }),
      fetchImpl: makeFetch({}),
    });

    assert.equal(result.incomplete, true);
    assert.equal(result.safeToTreatAsUnique, false);
    assert.match(result.error.detail, /rpc unavailable/);
  });
});
