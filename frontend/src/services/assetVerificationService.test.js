import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_IPFS_GATEWAY,
  DUPLICATE_REASONS,
  areEquivalentIpfsCids,
  buildIpfsGatewayUrl,
  getTrustedIpfsGateway,
  isValidIpfsCid,
  normalizeIpfsCid,
  parseIpfsReference,
  verifyAssetRegistration,
} from "./assetVerificationService.js";

// Valid multiformats test fixtures (CIDv0 and exact CIDv1 equivalents).
const META_PROPOSED = {
  v0: "QmPNpN17ZaDxnzBLV7W4sRUvmVKyUViRy7d8sJityQSELc",
  v1: "bafybeiapnhbx6ey4jlfdfjq6g7rdlwlak44ucp3aeyk6j2duznv44dws3u",
  upper: "BAFYBEIAPNHBX6EY4JLFDFJQ6G7RDLWLAK44UCP3AEYK6J2DUZNV44DWS3U",
  b58: "zdj7WWU4jSBR3hZfhVGDrTgjoKVPhXRC38ZqS2fY77Znr18WY",
  b16: "f017012200f69c37f131c4aca32a61e37e235d9605739413f602615e4e874cb6bce0ed2dd",
  b36: "k2jmtxrqxug4oy96c95v2maj0eczxfkum0n5o4js7iajcezs1c670t7h",
};

const META_EXISTING_1 = {
  v0: "QmegEKsEFtJHSgMGqpqnTmMdVYZzsn8Vn8VFr8Vxw4vqFT",
  v1: "bafybeihsx4evxgfkihtglkfafw66ntbpmnwc4iio43dzekbxf57e4xnb7y",
};

const META_EXISTING_2 = {
  v0: "QmUbwzXgi6aRwGRVUM4JHWketXQhTSVWtaDAvr3b2i4HKv",
  v1: "bafybeic5cfqdmb2vjkpk2yfeztrx2o5hmklnjqnq6fbvsxfqvraizbacwe",
};

const META_EXISTING_3 = {
  v0: "QmXtHQRwFxdrfVktLXNzGDjL83bK2QiXX7Dwru5RQ79wH3",
  v1: "bafybeien2ow4t2c4awzoup7kk5pheghao2dgt4kshsopv4cm4r4cqe3ahi",
};

const CERT_ALPHA = {
  v0: "QmNhaHkx1yV7TxyaubZUDh6BgS2gpQRxXTtzPkGoUuk2tZ",
  v1: "bafybeiaflqzrgrojzhqignkg4s55ib4ahw3gy2sa7t3jybi4r42skw7mvi",
  upper: "BAFYBEIAFLQZRGROJZHQIGNKG4S55IB4AHW3GY2SA7T3JYBI4R42SKW7MVI",
  b58: "zdj7WVnpfC1sSxiLgHWeLX664vkJeE8Xwr6PnJX4YfUJMJw4V",
};

const CERT_BETA = {
  v0: "QmWH5URrQXvv5AaFese7WRJZ8v8G9AE2pZ3vFZMWae8Hav",
  v1: "bafybeidv6mwfeanmpokpwnh22nfvsntomjytpyqidpvslfsrabemkmdvg4",
};

const IMG_SHARED = {
  v0: "QmRpSW1pvfMBRekfNHAM1sDHsCBGVvek8CbyvftNaewLMA",
  v1: "bafybeibtwgco5hfx7nar2zy4kp2f3eg6dihzkbeiweu342mmd4lsfd3slu",
};

// Structurally invalid CIDs that superficially match naive regexes.
const SPOOF_CID_V0 = "QmA1Uk71s6xV1T8P3fP4Y9rS4bN7cM1eD5zH6jL8xP4gT3";
const SPOOF_CID_V1 = "baaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function createMockAssetNftContract(tokenUrisById) {
  const calls = { totalMinted: 0, tokenURI: [] };
  const total = BigInt(tokenUrisById.length);

  return {
    calls,
    async totalMinted() {
      calls.totalMinted += 1;
      return total;
    },
    async tokenURI(tokenId) {
      calls.tokenURI.push(tokenId);
      const index = Number(tokenId) - 1;
      if (index < 0 || index >= tokenUrisById.length) {
        throw new Error(`ERC721NonexistentToken(${tokenId})`);
      }
      const entry = tokenUrisById[index];
      if (entry instanceof Error) {
        throw entry;
      }
      return entry;
    },
  };
}

function createGatewayFetchMock(metadataByCanonicalCid, options = {}) {
  const requests = [];
  let inFlight = 0;
  let maxInFlight = 0;

  async function fetchFn(url, init = {}) {
    requests.push({ url, init });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);

    try {
      if (options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }

      if (typeof options.onRequest === "function") {
        const custom = await options.onRequest(url, init, requests.length);
        if (custom !== undefined) {
          return custom;
        }
      }

      const marker = "/ipfs/";
      const idx = url.indexOf(marker);
      const key = idx === -1 ? "" : url.slice(idx + marker.length);

      if (!Object.prototype.hasOwnProperty.call(metadataByCanonicalCid, key)) {
        return new Response("Not Found", { status: 404 });
      }

      const entry = metadataByCanonicalCid[key];
      if (entry instanceof Error) {
        throw entry;
      }
      if (typeof entry === "function") {
        return await entry(url, init);
      }
      if (typeof entry === "string") {
        return new Response(entry, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(entry), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } finally {
      inFlight -= 1;
    }
  }

  return {
    fetchFn,
    requests,
    getMaxInFlight: () => maxInFlight,
  };
}

describe("CID parsing, validation, normalization, and gateway helpers", () => {
  it("normalizes equivalent CIDv0, CIDv1 encodings, and IPFS URI forms consistently", () => {
    const variants = [
      META_PROPOSED.v0,
      META_PROPOSED.v1,
      META_PROPOSED.upper,
      META_PROPOSED.b58,
      META_PROPOSED.b16,
      META_PROPOSED.b36,
      `ipfs://${META_PROPOSED.v0}`,
      `IPFS://${META_PROPOSED.upper}`,
      `ipfs://ipfs/${META_PROPOSED.v0}`,
      `/ipfs/${META_PROPOSED.v0}`,
      `/IPFS/${META_PROPOSED.v1}/`,
      `  ipfs/${META_PROPOSED.b58}  `,
    ];

    for (const variant of variants) {
      assert.equal(isValidIpfsCid(variant), true, `Expected valid: ${variant}`);
      assert.equal(normalizeIpfsCid(variant), META_PROPOSED.v1);
      assert.equal(areEquivalentIpfsCids(variant, META_PROPOSED.v0), true);
    }
  });

  it("preserves safe subpaths while normalizing directory CIDs", () => {
    const a = parseIpfsReference(`ipfs://${META_PROPOSED.v0}/certificate.pdf`);
    const b = parseIpfsReference(`/ipfs/${META_PROPOSED.upper}/certificate.pdf/`);
    const c = parseIpfsReference(`ipfs://${META_PROPOSED.v1}/other.pdf`);

    assert.equal(a.valid, true);
    assert.equal(b.valid, true);
    assert.equal(c.valid, true);
    assert.equal(a.canonicalKey, `${META_PROPOSED.v1}/certificate.pdf`);
    assert.equal(a.canonicalKey, b.canonicalKey);
    assert.notEqual(a.canonicalKey, c.canonicalKey);
  });

  it("rejects spoofed CIDs, arbitrary URLs, traversal paths, and non-string inputs", () => {
    const invalidInputs = [
      "",
      "   ",
      null,
      undefined,
      123,
      SPOOF_CID_V0,
      SPOOF_CID_V1,
      "https://evil.example.com/metadata.json",
      "http://169.254.169.254/latest/meta-data",
      "javascript:alert(1)",
      `ipfs://${META_PROPOSED.v0}/../secret.json`,
      `ipfs://${META_PROPOSED.v0}?token=abc`,
      `ipfs://${META_PROPOSED.v0}#frag`,
      `ipfs://${META_PROPOSED.v0}\\win\\path`,
    ];

    for (const bad of invalidInputs) {
      assert.equal(isValidIpfsCid(bad), false, `Expected invalid: ${String(bad)}`);
      assert.equal(normalizeIpfsCid(bad), null);
    }
  });

  it("validates and normalizes configurable trusted IPFS gateways", () => {
    assert.equal(getTrustedIpfsGateway().baseUrl, DEFAULT_IPFS_GATEWAY);
    assert.equal(
      getTrustedIpfsGateway("https://ipfs.example.org/ipfs/").baseUrl,
      "https://ipfs.example.org"
    );
    assert.equal(
      buildIpfsGatewayUrl(`ipfs://${META_PROPOSED.v0}`, "https://custom.gateway/ipfs"),
      `https://custom.gateway/ipfs/${META_PROPOSED.v1}`
    );

    assert.equal(getTrustedIpfsGateway("ftp://bad.gateway").valid, false);
    assert.equal(getTrustedIpfsGateway("https://user:pass@gateway.test").valid, false);
    assert.equal(getTrustedIpfsGateway("not a url").valid, false);
  });
});

describe("verifyAssetRegistration", () => {
  it("handles zero previously minted AssetNFTs without unnecessary contract or IPFS calls", async () => {
    const contract = createMockAssetNftContract([]);
    let fetchCalled = false;

    const result = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      fetchFn: async () => {
        fetchCalled = true;
        return new Response("{}");
      },
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.scanComplete, true);
    assert.equal(result.isVerifiedUnique, true);
    assert.equal(result.advisoryOnly, true);
    assert.equal(result.totalMinted, 0);
    assert.equal(result.scannedTokens, 0);
    assert.equal(result.failedTokens, 0);
    assert.deepEqual(result.matchingTokenIds, []);
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.errors, []);
    assert.equal(contract.calls.totalMinted, 1);
    assert.deepEqual(contract.calls.tokenURI, []);
    assert.equal(fetchCalled, false);
  });

  it("detects identical metadata CID matches using 1-based token IDs", async () => {
    const contract = createMockAssetNftContract([
      `ipfs://${META_EXISTING_1.v0}`,
      `ipfs://${META_PROPOSED.v0}`,
    ]);
    const gateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Rolex Submariner 1968",
        description: "Vintage watch",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
        inspectionReport: null,
      },
      [META_EXISTING_1.v1]: {
        name: "Other Asset",
        description: "Different watch",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_BETA.v0}`,
        inspectionReport: null,
      },
    });

    const result = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      fetchFn: gateway.fetchFn,
    });

    assert.equal(result.isDuplicate, true);
    assert.equal(result.scanComplete, true);
    assert.equal(result.isVerifiedUnique, false);
    assert.deepEqual(result.matchingTokenIds, [2]);
    assert.deepEqual(result.reasons, [DUPLICATE_REASONS.METADATA_CID_MATCH]);
    assert.deepEqual(result.matchingCids.metadataCids, [META_PROPOSED.v1]);
    assert.deepEqual(contract.calls.tokenURI, [1, 2]);
  });

  it("detects identical ownership certificate CIDs across different metadata JSON records", async () => {
    const contract = createMockAssetNftContract([
      `ipfs://${META_EXISTING_1.v0}`,
      `ipfs://${META_EXISTING_2.v0}`,
    ]);
    const gateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Proposed Listing",
        description: "Re-listed luxury timepiece",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
        inspectionReport: null,
      },
      [META_EXISTING_1.v1]: {
        name: "Earlier Listing",
        description: "Original description",
        image: `ipfs://${META_EXISTING_3.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
        inspectionReport: null,
      },
      [META_EXISTING_2.v1]: {
        name: "Unrelated Listing",
        description: "Different cert",
        image: `ipfs://${META_EXISTING_3.v0}`,
        certificate: `ipfs://${CERT_BETA.v0}`,
        inspectionReport: null,
      },
    });

    const result = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      fetchFn: gateway.fetchFn,
    });

    assert.equal(result.isDuplicate, true);
    assert.equal(result.scanComplete, true);
    assert.equal(result.isVerifiedUnique, false);
    assert.deepEqual(result.matchingTokenIds, [1]);
    assert.deepEqual(result.reasons, [DUPLICATE_REASONS.CERTIFICATE_CID_MATCH]);
    assert.deepEqual(result.matchingCids.certificateCids, [CERT_ALPHA.v1]);
    assert.equal(result.matches[0].metadataCid, META_EXISTING_1.v1);
  });

  it("detects multiple matching AssetNFTs across both metadata and certificate matches", async () => {
    const contract = createMockAssetNftContract([
      `ipfs://${META_EXISTING_1.v0}`,
      `ipfs://${META_PROPOSED.v0}`,
      `ipfs://${META_EXISTING_2.v0}`,
      `ipfs://${META_EXISTING_3.v0}`,
    ]);
    const gateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Proposed Asset",
        description: "Asset A",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
        inspectionReport: null,
      },
      [META_EXISTING_1.v1]: {
        name: "Different Metadata Same Cert 1",
        description: "Asset B",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
        inspectionReport: null,
      },
      [META_EXISTING_2.v1]: {
        name: "Unique Asset",
        description: "Asset C",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_BETA.v0}`,
        inspectionReport: null,
      },
      [META_EXISTING_3.v1]: {
        name: "Different Metadata Same Cert 2",
        description: "Asset D",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
        inspectionReport: null,
      },
    });

    const result = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      fetchFn: gateway.fetchFn,
    });

    assert.equal(result.isDuplicate, true);
    assert.equal(result.scanComplete, true);
    assert.deepEqual(result.matchingTokenIds, [1, 2, 4]);
    assert.deepEqual(result.reasons.sort(), [
      DUPLICATE_REASONS.CERTIFICATE_CID_MATCH,
      DUPLICATE_REASONS.METADATA_CID_MATCH,
    ]);
    assert.deepEqual(result.matchingCids.metadataCids, [META_PROPOSED.v1]);
    assert.deepEqual(result.matchingCids.certificateCids, [CERT_ALPHA.v1]);
  });

  it("reports unique when different assets have different certificates, even with identical image CIDs", async () => {
    const contract = createMockAssetNftContract([
      `ipfs://${META_EXISTING_1.v0}`,
      `ipfs://${META_EXISTING_2.v0}`,
    ]);
    const gateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Watch Edition #2",
        description: "Same stock photo, distinct certificate",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
        inspectionReport: null,
      },
      [META_EXISTING_1.v1]: {
        name: "Watch Edition #1",
        description: "Same stock photo, different certificate",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_BETA.v0}`,
        inspectionReport: null,
      },
      [META_EXISTING_2.v1]: {
        name: "Watch Edition #0",
        description: "No cert",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: null,
        inspectionReport: null,
      },
    });

    const result = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      fetchFn: gateway.fetchFn,
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.scanComplete, true);
    assert.equal(result.isVerifiedUnique, true);
    assert.deepEqual(result.matchingTokenIds, []);
    assert.deepEqual(result.reasons, []);
  });

  it("handles assets without optional ownership certificates gracefully", async () => {
    const contract = createMockAssetNftContract([
      `ipfs://${META_EXISTING_1.v0}`,
      `ipfs://${META_EXISTING_2.v0}`,
    ]);
    const gateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Collectible Card",
        description: "No certificate attached",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: null,
        inspectionReport: null,
      },
      [META_EXISTING_1.v1]: {
        name: "Existing Asset Without Cert",
        description: "Omitted certificate key",
        image: `ipfs://${IMG_SHARED.v0}`,
      },
      [META_EXISTING_2.v1]: {
        name: "Existing Asset With Empty Cert",
        description: "Blank string certificate",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: "   ",
      },
    });

    const result = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      fetchFn: gateway.fetchFn,
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.scanComplete, true);
    assert.equal(result.isVerifiedUnique, true);
    assert.equal(result.scannedTokens, 2);
    // Proposed had no certificate, so unnecessary existing metadata fetches were skipped.
    assert.equal(gateway.requests.length, 1);

    // Also verify when proposed HAS a certificate and existing tokens omit certificates.
    const resultWithProposedCert = await verifyAssetRegistration(META_EXISTING_3.v0, contract, {
      fetchFn: createGatewayFetchMock({
        [META_EXISTING_3.v1]: {
          name: "Proposed With Cert",
          description: "Has cert",
          image: `ipfs://${IMG_SHARED.v0}`,
          certificate: `ipfs://${CERT_ALPHA.v0}`,
        },
        [META_EXISTING_1.v1]: {
          name: "Existing Without Cert",
          description: "Omitted",
          image: `ipfs://${IMG_SHARED.v0}`,
        },
        [META_EXISTING_2.v1]: {
          name: "Existing With Null Cert",
          description: "Null",
          image: `ipfs://${IMG_SHARED.v0}`,
          certificate: null,
        },
      }).fetchFn,
    });

    assert.equal(resultWithProposedCert.isDuplicate, false);
    assert.equal(resultWithProposedCert.scanComplete, true);
    assert.equal(resultWithProposedCert.isVerifiedUnique, true);
  });

  it("matches equivalent supported CID representations across metadata and certificates", async () => {
    const contract = createMockAssetNftContract([
      `/ipfs/${META_PROPOSED.upper}`,
      META_EXISTING_1.v1,
    ]);
    const gateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Proposed Asset",
        description: "CIDv0 and CIDv1 variant test",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: CERT_ALPHA.b58,
      },
      [META_EXISTING_1.v1]: {
        name: "Existing Asset",
        description: "Uppercase base32 certificate",
        image: `ipfs://${IMG_SHARED.v1}`,
        certificate: `/ipfs/${CERT_ALPHA.upper}`,
      },
    });

    const result = await verifyAssetRegistration(`ipfs://${META_PROPOSED.b36}`, contract, {
      fetchFn: gateway.fetchFn,
    });

    assert.equal(result.isDuplicate, true);
    assert.equal(result.scanComplete, true);
    assert.deepEqual(result.matchingTokenIds, [1, 2]);
    assert.deepEqual(result.reasons.sort(), [
      DUPLICATE_REASONS.CERTIFICATE_CID_MATCH,
      DUPLICATE_REASONS.METADATA_CID_MATCH,
    ]);
    assert.deepEqual(result.matchingCids.metadataCids, [META_PROPOSED.v1]);
    assert.deepEqual(result.matchingCids.certificateCids, [CERT_ALPHA.v1]);
  });

  it("never blindly fetches arbitrary URLs inside tokenURI or metadata and reports invalid CIDs safely", async () => {
    const contract = createMockAssetNftContract([
      "https://evil.example.com/steal-ip.json",
      `ipfs://${META_EXISTING_1.v0}`,
      `ipfs://${SPOOF_CID_V0}`,
    ]);
    const gateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Proposed",
        description: "Valid proposed asset",
        image: "https://untrusted.example.com/image.png",
        certificate: `ipfs://${CERT_ALPHA.v0}`,
      },
      [META_EXISTING_1.v1]: {
        name: "Token With Malicious Cert URL",
        description: "Attempts SSRF/arbitrary URL in certificate",
        image: "https://attacker.example.com/photo.jpg",
        certificate: "https://attacker.example.com/cert.pdf",
      },
    });

    const result = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      gatewayUrl: "https://trusted.gateway.example/ipfs/",
      fetchFn: gateway.fetchFn,
    });

    assert.equal(result.scanComplete, false);
    assert.equal(result.isVerifiedUnique, false);
    assert.equal(result.isDuplicate, false);
    assert.equal(result.failedTokens, 3);
    assert.ok(result.errors.some((e) => e.code === "INVALID_TOKEN_URI" && e.tokenId === 1));
    assert.ok(result.errors.some((e) => e.code === "INVALID_CERTIFICATE_CID" && e.tokenId === 2));
    assert.ok(result.errors.some((e) => e.code === "INVALID_TOKEN_URI" && e.tokenId === 3));

    for (const req of gateway.requests) {
      assert.ok(
        req.url.startsWith("https://trusted.gateway.example/ipfs/"),
        `Unexpected request URL: ${req.url}`
      );
    }

    const invalidProposed = await verifyAssetRegistration(SPOOF_CID_V1, contract, {
      fetchFn: gateway.fetchFn,
    });
    assert.equal(invalidProposed.scanComplete, false);
    assert.equal(invalidProposed.isVerifiedUnique, false);
    assert.equal(invalidProposed.errors[0].code, "INVALID_PROPOSED_CID");
  });

  it("handles unavailable metadata, invalid JSON, and partial retrieval failures without hiding duplicates or claiming uniqueness", async () => {
    const contract = createMockAssetNftContract([
      `ipfs://${META_EXISTING_1.v0}`, // 404 unavailable
      `ipfs://${META_EXISTING_2.v0}`, // invalid JSON
      `ipfs://${META_EXISTING_3.v0}`, // valid match
      new Error("RPC node transient error"), // tokenURI failure
    ]);
    const gateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Proposed",
        description: "Test partial failures",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
      },
      // META_EXISTING_1 intentionally missing -> 404
      [META_EXISTING_2.v1]: "{not-valid-json",
      [META_EXISTING_3.v1]: {
        name: "Matching Token #3",
        description: "Still detected despite other token failures",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
      },
    });

    const result = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      fetchFn: gateway.fetchFn,
    });

    assert.equal(result.isDuplicate, true);
    assert.deepEqual(result.matchingTokenIds, [3]);
    assert.equal(result.scanComplete, false);
    assert.equal(result.isVerifiedUnique, false);
    assert.equal(result.failedTokens, 3);
    assert.ok(result.errors.some((e) => e.tokenId === 1 && e.code === "GATEWAY_HTTP_ERROR"));
    assert.ok(result.errors.some((e) => e.tokenId === 2 && e.code === "INVALID_METADATA_JSON"));
    assert.ok(result.errors.some((e) => e.tokenId === 4 && e.code === "TOKEN_URI_CALL_FAILED"));
  });

  it("handles gateway timeouts (including stalled response bodies) and marks incomplete scans as non-unique", async () => {
    const contract = createMockAssetNftContract([`ipfs://${META_EXISTING_1.v0}`]);
    const gateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Proposed",
        description: "Valid",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
      },
      [META_EXISTING_1.v1]: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        }),
    });

    const timeoutResult = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      timeoutMs: 20,
      fetchFn: gateway.fetchFn,
    });

    assert.equal(timeoutResult.isDuplicate, false);
    assert.equal(timeoutResult.scanComplete, false);
    assert.equal(timeoutResult.isVerifiedUnique, false);
    assert.equal(timeoutResult.failedTokens, 1);
    assert.equal(timeoutResult.errors[0].code, "GATEWAY_TIMEOUT");

    // Also test stalled response body after 200 OK headers.
    const stalledBodyGateway = createGatewayFetchMock({
      [META_PROPOSED.v1]: {
        name: "Proposed",
        description: "Valid",
        image: `ipfs://${IMG_SHARED.v0}`,
        certificate: `ipfs://${CERT_ALPHA.v0}`,
      },
      [META_EXISTING_1.v1]: () => ({
        ok: true,
        status: 200,
        text: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve("{}"), 200);
          }),
      }),
    });

    const stalledResult = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      timeoutMs: 20,
      fetchFn: stalledBodyGateway.fetchFn,
    });

    assert.equal(stalledResult.scanComplete, false);
    assert.equal(stalledResult.isVerifiedUnique, false);
    assert.equal(stalledResult.errors[0].code, "GATEWAY_TIMEOUT");
  });

  it("deduplicates repeated metadata CID requests and enforces bounded concurrency", async () => {
    // 6 minted tokens: tokens 1-3 share META_EXISTING_1 in different CID representations,
    // tokens 4-5 share META_EXISTING_2, token 6 is META_EXISTING_3.
    const contract = createMockAssetNftContract([
      `ipfs://${META_EXISTING_1.v0}`,
      `ipfs://${META_EXISTING_1.v1}`,
      `/ipfs/${META_EXISTING_1.v0}`,
      `ipfs://${META_EXISTING_2.v0}`,
      `ipfs://${META_EXISTING_2.v1}`,
      `ipfs://${META_EXISTING_3.v0}`,
    ]);

    const gateway = createGatewayFetchMock(
      {
        [META_PROPOSED.v1]: {
          name: "Proposed",
          description: "Dedup test",
          image: `ipfs://${IMG_SHARED.v0}`,
          certificate: `ipfs://${CERT_ALPHA.v0}`,
        },
        [META_EXISTING_1.v1]: {
          name: "Shared Metadata 1",
          description: "Shared across 3 tokens",
          image: `ipfs://${IMG_SHARED.v0}`,
          certificate: `ipfs://${CERT_ALPHA.v0}`,
        },
        [META_EXISTING_2.v1]: {
          name: "Shared Metadata 2",
          description: "Shared across 2 tokens",
          image: `ipfs://${IMG_SHARED.v0}`,
          certificate: `ipfs://${CERT_BETA.v0}`,
        },
        [META_EXISTING_3.v1]: {
          name: "Unique Metadata 3",
          description: "Distinct",
          image: `ipfs://${IMG_SHARED.v0}`,
          certificate: `ipfs://${CERT_BETA.v0}`,
        },
      },
      { delayMs: 10 }
    );

    const result = await verifyAssetRegistration(META_PROPOSED.v0, contract, {
      concurrency: 2,
      fetchFn: gateway.fetchFn,
    });

    assert.equal(result.isDuplicate, true);
    assert.equal(result.scanComplete, true);
    assert.deepEqual(result.matchingTokenIds, [1, 2, 3]);
    // 1 proposed + 3 unique existing metadata CIDs = 4 total IPFS gateway requests (instead of 7).
    assert.equal(result.uniqueMetadataRequests, 4);
    assert.equal(gateway.requests.length, 4);
    assert.ok(
      gateway.getMaxInFlight() <= 2,
      `Expected max in-flight <= 2, got ${gateway.getMaxInFlight()}`
    );
  });

  it("handles contract totalMinted() failures gracefully as incomplete scans", async () => {
    const failingContract = {
      async totalMinted() {
        throw new Error("Provider network disconnected");
      },
      async tokenURI() {
        throw new Error("Should not be called");
      },
    };

    const result = await verifyAssetRegistration(META_PROPOSED.v0, failingContract, {
      fetchFn: async () => new Response("{}"),
    });

    assert.equal(result.isDuplicate, false);
    assert.equal(result.scanComplete, false);
    assert.equal(result.isVerifiedUnique, false);
    assert.equal(result.errors[0].code, "CONTRACT_CALL_FAILED");
  });
});
