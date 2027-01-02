import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CID } from "multiformats/cid";
import { base32 } from "multiformats/bases/base32";

import {
  AssetVerificationError,
  DUPLICATE_REASON,
  VERDICT,
  VERIFICATION_ERROR,
  extractCertificateCid,
  isValidCid,
  normalizeCid,
  normalizeGatewayUrl,
  verifyAssetUniqueness,
} from "./assetVerificationService.js";

// Real CIDs taken from the backend Pinata tests, used as stand-in document CIDs.
const CID_A_V0 = "QmPYAnGkq1HKViTxe8Eq8b7vR5mB9jifMt3Wzd8EyjgJmN";
const CID_B_V0 = "Qmdn5StHBkkpLU5YkUkexFDTX5qUvzaF2aHbVz2hopJ17r";
const CID_C_V0 = "QmbDS2quFkebxjfHrPq6ECb4F3HiskzAEixcm7bsu5xGt7";
const CID_D_V0 = "QmPcR73ERFjqb58fVaxqSPSJyDVdk8Rwvv2W2PSPgRbNf9";
const CID_E_V0 = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";

/** Canonical (CIDv1 base32) form of a CIDv0 string. */
function toV1(cidV0) {
  return CID.parse(cidV0).toV1().toString(base32);
}

const CID_A = toV1(CID_A_V0);
const CID_B = toV1(CID_B_V0);
const CID_C = toV1(CID_C_V0);
const CID_D = toV1(CID_D_V0);
const CID_E = toV1(CID_E_V0);

const TEST_GATEWAY = "https://ipfs.test/ipfs/";

/**
 * Minimal AssetNFT stand-in: only the two read methods the service may call.
 */
function createMockContract({ totalMinted = 0, tokenUris = {}, tokenUriError = {} } = {}) {
  const calls = [];
  return {
    calls,
    async totalMinted() {
      calls.push({ method: "totalMinted" });
      return totalMinted;
    },
    async tokenURI(tokenId) {
      const id = Number(tokenId);
      calls.push({ method: "tokenURI", id });
      if (tokenUriError[id]) {
        throw tokenUriError[id];
      }
      return tokenUris[id];
    },
  };
}

/**
 * Mock gateway: routes maps a full URL to a JSON body, a status object, or a function.
 */
function createMockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const route = routes[url];

    if (route === undefined) {
      return new Response("not found", { status: 404 });
    }
    if (typeof route === "function") {
      return route(url, init);
    }
    if (route.status && route.status !== 200) {
      return new Response(route.body ?? "error", { status: route.status });
    }
    return new Response(typeof route.body === "string" ? route.body : JSON.stringify(route.body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  return { fetchImpl, calls, urls: () => calls.map((call) => call.url) };
}

/** A fetch route that never answers and only rejects once the request is aborted. */
function timeoutRoute(_url, init) {
  return new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      reject(error);
    });
  });
}

function metadataFor({ name = "Asset", certificate = null } = {}) {
  return { name, description: `${name} description`, image: `ipfs://${CID_D}`, certificate };
}

describe("CID parsing and normalisation", () => {
  it("normalises CIDv0 base58, CIDv1 base32, uppercase and ipfs:// forms to one value", () => {
    const canonical = normalizeCid(CID_A_V0);

    assert.equal(canonical, CID_A);
    assert.equal(normalizeCid(CID_A), CID_A);
    assert.equal(normalizeCid(CID_A.toUpperCase()), CID_A);
    assert.equal(normalizeCid(`ipfs://${CID_A_V0}`), CID_A);
    assert.equal(normalizeCid(`ipfs://${CID_A}`), CID_A);
    assert.equal(normalizeCid(`ipfs://ipfs/${CID_A_V0}`), CID_A);
    assert.equal(normalizeCid(`  ${CID_A_V0}  `), CID_A);
    assert.equal(normalizeCid(`ipfs://${CID_A}/metadata.json`), CID_A);
  });

  it("extracts the CID from a gateway style URL without trusting its host", () => {
    assert.equal(normalizeCid(`https://gateway.example/ipfs/${CID_A_V0}?filename=x`), CID_A);
    assert.equal(normalizeCid(`https://gateway.example/ipfs/${CID_A}`), CID_A);
    assert.equal(normalizeCid("https://example.com/metadata.json"), null);
  });

  it("rejects malformed and spoofed CID strings", () => {
    const invalidInputs = [
      "",
      "   ",
      null,
      undefined,
      12345,
      "not-a-cid",
      "QmA1Uk71s6xV1T8P3fP4Y9rS4bN7cM1eD5zH6jL8xP4gT3",
      "baaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "ipfs://",
      "ipfs://not-a-cid",
    ];

    for (const input of invalidInputs) {
      assert.equal(normalizeCid(input), null, `expected null for ${String(input)}`);
      assert.equal(isValidCid(input), false);
    }
  });

  it("reads the ownership certificate CID out of metadata, treating missing values as absent", () => {
    assert.deepEqual(extractCertificateCid({ certificate: `ipfs://${CID_B_V0}` }), {
      present: true,
      invalid: false,
      cid: CID_B,
      raw: `ipfs://${CID_B_V0}`,
    });
    assert.equal(extractCertificateCid({ certificate: null }).present, false);
    assert.equal(extractCertificateCid({}).present, false);
    assert.equal(extractCertificateCid(null).present, false);
    assert.equal(extractCertificateCid({ certificate: "  " }).present, false);
    assert.equal(extractCertificateCid({ certificate: "not-a-cid" }).invalid, true);
  });

  it("normalises the gateway to a base URL and rejects unsupported schemes", () => {
    assert.equal(normalizeGatewayUrl("https://ipfs.test/ipfs"), "https://ipfs.test/ipfs/");
    assert.equal(normalizeGatewayUrl("https://ipfs.test/ipfs/"), "https://ipfs.test/ipfs/");
    assert.equal(normalizeGatewayUrl("http://localhost:8080"), "http://localhost:8080/");

    for (const bad of ["", "   ", "not a url", "ftp://ipfs.test", null]) {
      assert.throws(
        () => normalizeGatewayUrl(bad),
        (error) => error instanceof AssetVerificationError && error.code === VERIFICATION_ERROR.INVALID_GATEWAY
      );
    }
  });
});

describe("verifyAssetUniqueness: duplicate detection", () => {
  it("detects an identical metadata CID", async () => {
    const contract = createMockContract({
      totalMinted: 3,
      tokenUris: {
        1: `ipfs://${CID_B}`,
        2: `ipfs://${CID_A}`,
        3: `ipfs://${CID_C}`,
      },
    });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: `ipfs://${CID_D}` }) },
      [`${TEST_GATEWAY}${CID_B}`]: { body: metadataFor({ certificate: null }) },
      [`${TEST_GATEWAY}${CID_C}`]: { body: metadataFor({ certificate: null }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_A_V0,
      certificateCid: `ipfs://${CID_D_V0}`,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, true);
    assert.equal(result.verdict, VERDICT.DUPLICATE);
    assert.equal(result.scanComplete, true);
    assert.equal(result.reason, DUPLICATE_REASON.METADATA_AND_CERTIFICATE_CID);
    assert.deepEqual(result.matchingTokenIds, [2]);
    assert.deepEqual(result.matchingMetadataCids, [CID_A]);
    assert.deepEqual(result.matchingCertificateCids, [CID_D]);
    assert.deepEqual(result.matches, [
      { tokenId: 2, metadataCid: CID_A, certificateCid: CID_D, matchedOn: ["metadataCid", "certificateCid"] },
    ]);
    assert.equal(result.scannedTokenCount, 3);
    assert.equal(result.verifiedTokenCount, 3);
    assert.equal(result.failedTokenCount, 0);
  });

  it("detects an identical ownership certificate across different metadata records", async () => {
    const contract = createMockContract({
      totalMinted: 2,
      tokenUris: { 1: `ipfs://${CID_A}`, 2: `ipfs://${CID_B}` },
    });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ name: "Watch", certificate: `ipfs://${CID_C}` }) },
      [`${TEST_GATEWAY}${CID_B}`]: { body: metadataFor({ name: "Watch again", certificate: `ipfs://${CID_C}` }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: `ipfs://${CID_D}`,
      certificateCid: CID_C_V0,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, true);
    assert.equal(result.reason, DUPLICATE_REASON.CERTIFICATE_CID);
    assert.deepEqual(result.matchingTokenIds, [1, 2]);
    assert.deepEqual(result.matchingMetadataCids, []);
    assert.deepEqual(result.matchingCertificateCids, [CID_C]);
    assert.equal(result.matches[0].matchedOn.includes("metadataCid"), false);
  });

  it("reports every matching token when several NFTs share a certificate", async () => {
    const contract = createMockContract({
      totalMinted: 4,
      tokenUris: {
        1: `ipfs://${CID_A}`,
        2: `ipfs://${CID_B}`,
        3: `ipfs://${CID_C}`,
        4: `ipfs://${CID_D}`,
      },
    });
    const sharedCertificate = `ipfs://${CID_C_V0}`;
    const { fetchImpl, calls } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: sharedCertificate }) },
      [`${TEST_GATEWAY}${CID_B}`]: { body: metadataFor({ certificate: null }) },
      [`${TEST_GATEWAY}${CID_C}`]: { body: metadataFor({ certificate: sharedCertificate }) },
      [`${TEST_GATEWAY}${CID_D}`]: { body: metadataFor({ certificate: `ipfs://${CID_A_V0}` }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_E_V0,
      certificateCid: sharedCertificate,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, true);
    assert.deepEqual(result.matchingTokenIds, [1, 3]);
    assert.deepEqual(result.matchingCertificateCids, [CID_C]);
    assert.equal(result.scannedTokenCount, 4);
    assert.equal(calls.length, 4);
  });

  it("detects equivalence between different supported CID representations", async () => {
    const contract = createMockContract({
      totalMinted: 1,
      tokenUris: { 1: `ipfs://${CID_A.toUpperCase()}` },
    });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: `ipfs://${CID_B_V0}` }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_A_V0,
      certificateCid: CID_B.toUpperCase(),
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, true);
    assert.deepEqual(result.matchingTokenIds, [1]);
    assert.deepEqual(result.matchingMetadataCids, [CID_A]);
  });

  it("returns unique when assets, certificates and metadata all differ", async () => {
    const contract = createMockContract({
      totalMinted: 2,
      tokenUris: { 1: `ipfs://${CID_A}`, 2: `ipfs://${CID_B}` },
    });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: `ipfs://${CID_C_V0}` }) },
      [`${TEST_GATEWAY}${CID_B}`]: { body: metadataFor({ certificate: `ipfs://${CID_D_V0}` }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_C,
      certificateCid: CID_B,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.verdict, VERDICT.UNIQUE);
    assert.equal(result.scanComplete, true);
    assert.equal(result.reason, null);
    assert.deepEqual(result.matchingTokenIds, []);
    assert.deepEqual(result.matches, []);
    assert.equal(result.checks.metadata, "complete");
    assert.equal(result.checks.certificate, "complete");
  });

  it("never treats an identical image alone as a duplicate", async () => {
    const contract = createMockContract({ totalMinted: 1, tokenUris: { 1: `ipfs://${CID_A}` } });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: {
        body: { name: "Same photo", description: "different asset", image: `ipfs://${CID_D}`, certificate: `ipfs://${CID_C}` },
      },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_B,
      certificateCid: CID_B_V0,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.verdict, VERDICT.UNIQUE);
  });
});

describe("verifyAssetUniqueness: missing and partial data", () => {
  it("handles a contract with no minted NFTs", async () => {
    const contract = createMockContract({ totalMinted: 0 });
    const { fetchImpl, calls } = createMockFetch({});

    const result = await verifyAssetUniqueness({
      metadataCid: CID_A,
      certificateCid: CID_B,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.verdict, VERDICT.UNIQUE);
    assert.equal(result.isDuplicate, false);
    assert.equal(result.scanComplete, true);
    assert.equal(result.scannedTokenCount, 0);
    assert.equal(result.verifiedTokenCount, 0);
    assert.equal(calls.length, 0);
    assert.deepEqual(
      contract.calls.filter((call) => call.method === "tokenURI"),
      []
    );
  });

  it("handles existing NFTs that have no ownership certificate", async () => {
    const contract = createMockContract({
      totalMinted: 2,
      tokenUris: { 1: `ipfs://${CID_A}`, 2: `ipfs://${CID_B}` },
    });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: null }) },
      [`${TEST_GATEWAY}${CID_B}`]: { body: metadataFor({ certificate: undefined }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_C,
      certificateCid: CID_D,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.verdict, VERDICT.UNIQUE);
    assert.equal(result.checks.certificate, "complete");
    assert.equal(result.failedTokenCount, 0);
  });

  it("skips the certificate comparison when the proposed asset has no certificate", async () => {
    const contract = createMockContract({ totalMinted: 1, tokenUris: { 1: `ipfs://${CID_A}` } });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: `ipfs://${CID_B_V0}` }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_C,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.verdict, VERDICT.UNIQUE);
    assert.equal(result.checks.certificate, "skipped_no_proposed_certificate");
    assert.equal(result.proposed.certificateCid, null);
  });
});

describe("verifyAssetUniqueness: failures and incomplete scans", () => {
  it("rejects an invalid proposed metadata CID", async () => {
    const contract = createMockContract({ totalMinted: 1 });

    await assert.rejects(
      () => verifyAssetUniqueness({ metadataCid: "not-a-cid", assetNftContract: contract }),
      (error) => error instanceof AssetVerificationError && error.code === VERIFICATION_ERROR.INVALID_METADATA_CID
    );

    await assert.rejects(
      () => verifyAssetUniqueness({ assetNftContract: contract }),
      (error) => error.code === VERIFICATION_ERROR.INVALID_METADATA_CID
    );
  });

  it("rejects an invalid proposed certificate CID", async () => {
    const contract = createMockContract({ totalMinted: 1 });

    await assert.rejects(
      () => verifyAssetUniqueness({ metadataCid: CID_A, certificateCid: "ipfs://nope", assetNftContract: contract }),
      (error) => error.code === VERIFICATION_ERROR.INVALID_CERTIFICATE_CID
    );
  });

  it("rejects a contract that does not expose the AssetNFT read methods", async () => {
    await assert.rejects(
      () => verifyAssetUniqueness({ metadataCid: CID_A, assetNftContract: {} }),
      (error) => error.code === VERIFICATION_ERROR.INVALID_CONTRACT
    );
    await assert.rejects(
      () => verifyAssetUniqueness({ metadataCid: CID_A }),
      (error) => error.code === VERIFICATION_ERROR.INVALID_CONTRACT
    );
  });

  it("raises SCAN_FAILED when totalMinted() cannot be read", async () => {
    const contract = {
      async totalMinted() {
        throw new Error("execution reverted");
      },
      async tokenURI() {
        return `ipfs://${CID_A}`;
      },
    };

    await assert.rejects(
      () => verifyAssetUniqueness({ metadataCid: CID_A, assetNftContract: contract, gateway: TEST_GATEWAY }),
      (error) => error.code === VERIFICATION_ERROR.SCAN_FAILED
    );
  });

  it("reports unavailable metadata as an incomplete scan, never as unique", async () => {
    const contract = createMockContract({ totalMinted: 2, tokenUris: { 1: `ipfs://${CID_A}`, 2: `ipfs://${CID_B}` } });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { status: 500, body: "gateway exploded" },
      [`${TEST_GATEWAY}${CID_B}`]: { body: metadataFor({ certificate: `ipfs://${CID_A_V0}` }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_C,
      certificateCid: CID_D,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.verdict, VERDICT.INCONCLUSIVE);
    assert.notEqual(result.verdict, VERDICT.UNIQUE);
    assert.equal(result.scanComplete, false);
    assert.equal(result.failedTokenCount, 1);
    assert.equal(result.failures[0].tokenId, 1);
    assert.equal(result.failures[0].stage, "metadata");
    assert.equal(result.failures[0].code, VERIFICATION_ERROR.GATEWAY_HTTP_ERROR);
    assert.equal(result.checks.certificate, "incomplete");
  });

  it("reports a gateway timeout as an incomplete scan", async () => {
    const contract = createMockContract({ totalMinted: 1, tokenUris: { 1: `ipfs://${CID_A}` } });
    const { fetchImpl } = createMockFetch({ [`${TEST_GATEWAY}${CID_A}`]: timeoutRoute });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_C,
      certificateCid: CID_D,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
      timeoutMs: 20,
    });

    assert.equal(result.verdict, VERDICT.INCONCLUSIVE);
    assert.equal(result.scanComplete, false);
    assert.equal(result.failures[0].code, VERIFICATION_ERROR.GATEWAY_TIMEOUT);
    assert.match(result.failures[0].message, /timed out/);
  });

  it("keeps scanning after one NFT fails and still reports a duplicate found elsewhere", async () => {
    const contract = createMockContract({
      totalMinted: 3,
      tokenUris: { 1: `ipfs://${CID_A}`, 2: `ipfs://${CID_B}`, 3: `ipfs://${CID_C}` },
    });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { status: 503, body: "unavailable" },
      [`${TEST_GATEWAY}${CID_B}`]: timeoutRoute,
      [`${TEST_GATEWAY}${CID_C}`]: { body: metadataFor({ certificate: `ipfs://${CID_D_V0}` }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_C_V0,
      certificateCid: CID_D,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
      timeoutMs: 20,
    });

    assert.equal(result.isDuplicate, true);
    assert.equal(result.verdict, VERDICT.DUPLICATE);
    assert.deepEqual(result.matchingTokenIds, [3]);
    assert.equal(result.scanComplete, false);
    assert.equal(result.failedTokenCount, 2);
    assert.equal(result.verifiedTokenCount, 1);
  });

  it("records an invalid certificate reference inside metadata as a failure", async () => {
    const contract = createMockContract({ totalMinted: 1, tokenUris: { 1: `ipfs://${CID_A}` } });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: "https://example.com/cert.pdf" }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_B,
      certificateCid: CID_C,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.verdict, VERDICT.INCONCLUSIVE);
    assert.equal(result.failures[0].stage, "certificate");
    assert.equal(result.failures[0].code, VERIFICATION_ERROR.INVALID_CERTIFICATE_CID_IN_METADATA);
  });

  it("records a tokenURI that is not an IPFS reference without fetching it", async () => {
    const contract = createMockContract({
      totalMinted: 2,
      tokenUris: { 1: "https://evil.example/metadata.json", 2: "not-a-cid" },
    });
    const { fetchImpl, calls } = createMockFetch({});

    const result = await verifyAssetUniqueness({
      metadataCid: CID_A,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.verdict, VERDICT.INCONCLUSIVE);
    assert.equal(result.scanComplete, false);
    assert.equal(calls.length, 0);
    assert.deepEqual(
      result.failures.map((failure) => failure.code).sort(),
      [VERIFICATION_ERROR.INVALID_TOKEN_URI_CID, VERIFICATION_ERROR.UNSUPPORTED_METADATA_URI].sort()
    );
  });

  it("records a tokenURI() call that reverts", async () => {
    const contract = createMockContract({
      totalMinted: 2,
      tokenUris: { 1: `ipfs://${CID_A}` },
      tokenUriError: { 2: new Error("ERC721NonexistentToken") },
    });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: `ipfs://${CID_A_V0}` }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_C,
      certificateCid: CID_B,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(result.verdict, VERDICT.INCONCLUSIVE);
    assert.equal(result.failures[0].tokenId, 2);
    assert.equal(result.failures[0].stage, "tokenURI");
  });

  it("marks a truncated scan as incomplete", async () => {
    const contract = createMockContract({
      totalMinted: 3,
      tokenUris: { 1: `ipfs://${CID_A}`, 2: `ipfs://${CID_B}`, 3: `ipfs://${CID_C}` },
    });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor() },
      [`${TEST_GATEWAY}${CID_B}`]: { body: metadataFor() },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_D,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
      maxTokenScan: 2,
    });

    assert.equal(result.truncated, true);
    assert.equal(result.scannedTokenCount, 2);
    assert.equal(result.scanComplete, false);
    assert.equal(result.verdict, VERDICT.INCONCLUSIVE);
  });
});

describe("verifyAssetUniqueness: efficiency and safety", () => {
  it("fetches identical metadata CIDs only once", async () => {
    const contract = createMockContract({
      totalMinted: 4,
      tokenUris: {
        1: `ipfs://${CID_A}`,
        2: `ipfs://${CID_A}`,
        3: `ipfs://${CID_A_V0}`,
        4: `ipfs://${CID_B}`,
      },
    });
    const { fetchImpl, calls } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: `ipfs://${CID_C_V0}` }) },
      [`${TEST_GATEWAY}${CID_B}`]: { body: metadataFor({ certificate: null }) },
    });

    const result = await verifyAssetUniqueness({
      metadataCid: CID_D,
      certificateCid: CID_C,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((call) => call.url).sort(), [
      `${TEST_GATEWAY}${CID_A}`,
      `${TEST_GATEWAY}${CID_B}`,
    ]);
    assert.equal(result.verifiedTokenCount, 4);
    assert.deepEqual(result.matchingTokenIds, [1, 2, 3]);
  });

  it("bounds the number of gateway requests in flight", async () => {
    const total = 6;
    const tokenUris = {};
    const routes = {};
    const cids = [CID_A, CID_B, CID_C, CID_D, toV1("QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG"), toV1("QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o")];

    cids.forEach((cid, index) => {
      tokenUris[index + 1] = `ipfs://${cid}`;
      routes[`${TEST_GATEWAY}${cid}`] = async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return new Response(JSON.stringify(metadataFor({ certificate: null })), { status: 200 });
      };
    });

    let inFlight = 0;
    let maxInFlight = 0;

    const contract = createMockContract({ totalMinted: total, tokenUris });
    const { fetchImpl } = createMockFetch(routes);

    const result = await verifyAssetUniqueness({
      metadataCid: toV1("QmZtmD2qt6fJot32nabSP3CUjicnypEBz7bHVDhPQt9aAy"),
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
      concurrency: 2,
    });

    assert.equal(result.scannedTokenCount, total);
    assert.ok(maxInFlight <= 2, `expected at most 2 concurrent requests, saw ${maxInFlight}`);
    assert.ok(maxInFlight > 1, "expected the scan to use the allowed concurrency");
  });

  it("never fetches arbitrary URLs found inside NFT metadata", async () => {
    const contract = createMockContract({ totalMinted: 1, tokenUris: { 1: `ipfs://${CID_A}` } });
    const { fetchImpl, urls } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: {
        body: {
          name: "Asset",
          description: "metadata pointing at third party hosts",
          image: "https://evil.example/photo.png",
          certificate: "https://evil.example/certificate.pdf",
          inspectionReport: "https://evil.example/report.pdf",
        },
      },
    });

    await verifyAssetUniqueness({
      metadataCid: CID_B,
      certificateCid: CID_C,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.deepEqual(urls(), [`${TEST_GATEWAY}${CID_A}`]);
    assert.equal(urls().some((url) => url.includes("evil.example")), false);
  });

  it("resolves a gateway style tokenURI through the configured trusted gateway", async () => {
    const contract = createMockContract({
      totalMinted: 1,
      tokenUris: { 1: `https://some-other-gateway.example/ipfs/${CID_A_V0}` },
    });
    const { fetchImpl, urls } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: null }) },
    });

    await verifyAssetUniqueness({
      metadataCid: CID_A,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    assert.deepEqual(urls(), [`${TEST_GATEWAY}${CID_A}`]);
    assert.equal(urls().some((url) => url.includes("some-other-gateway")), false);
  });

  it("starts token IDs at 1 and only reads the contract", async () => {
    const contract = createMockContract({
      totalMinted: 3,
      tokenUris: { 1: `ipfs://${CID_A}`, 2: `ipfs://${CID_B}`, 3: `ipfs://${CID_C}` },
    });
    const { fetchImpl } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor() },
      [`${TEST_GATEWAY}${CID_B}`]: { body: metadataFor() },
      [`${TEST_GATEWAY}${CID_C}`]: { body: metadataFor() },
    });

    await verifyAssetUniqueness({
      metadataCid: CID_D,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
    });

    const tokenUriCalls = contract.calls.filter((call) => call.method === "tokenURI").map((call) => call.id);
    assert.deepEqual(tokenUriCalls.sort((a, b) => a - b), [1, 2, 3]);
    assert.deepEqual(
      [...new Set(contract.calls.map((call) => call.method))].sort(),
      ["tokenURI", "totalMinted"]
    );
  });

  it("reuses an injected metadata cache across verifications", async () => {
    const contract = createMockContract({ totalMinted: 1, tokenUris: { 1: `ipfs://${CID_A}` } });
    const { fetchImpl, calls } = createMockFetch({
      [`${TEST_GATEWAY}${CID_A}`]: { body: metadataFor({ certificate: `ipfs://${CID_D_V0}` }) },
    });
    const cache = new Map();

    const first = await verifyAssetUniqueness({
      metadataCid: CID_B,
      certificateCid: CID_C,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
      metadataCache: cache,
    });
    const second = await verifyAssetUniqueness({
      metadataCid: CID_B,
      certificateCid: CID_C,
      assetNftContract: contract,
      gateway: TEST_GATEWAY,
      fetchImpl,
      metadataCache: cache,
    });

    assert.equal(calls.length, 1);
    assert.equal(first.isDuplicate, false);
    assert.equal(second.isDuplicate, false);
    assert.equal(second.verdict, VERDICT.UNIQUE);
  });
});
