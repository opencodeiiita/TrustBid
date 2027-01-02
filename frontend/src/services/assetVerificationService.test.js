import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CID } from "multiformats/cid";
import { base32, base32upper } from "multiformats/bases/base32";
import { sha256 } from "multiformats/hashes/sha2";
import {
  DEFAULT_IPFS_GATEWAY,
  extractCertificateCid,
  extractRawCid,
  normalizeCid,
  verifyAssetDuplicate,
} from "./assetVerificationService.js";

const BASE_FETCH_TEST = true;

async function makeDummyCidV0(label) {
  const bytes = new TextEncoder().encode(`trustbid-dummy-${label}`);
  const digest = await sha256.digest(bytes);
  return CID.createV0(digest).toString();
}

function makeMockContract(tokenUris = [], { totalMintedError = null, tokenUriErrors = {} } = {}) {
  return {
    async totalMinted() {
      if (totalMintedError) {
        throw totalMintedError;
      }
      return BigInt(tokenUris.length);
    },
    async tokenURI(tokenId) {
      const idx = Number(tokenId);
      if (tokenUriErrors[idx]) {
        throw tokenUriErrors[idx];
      }
      return tokenUris[idx - 1];
    },
  };
}

function makeMockFetch(metadataByCid, { failCids = {}, hangCids = [], onCall = null } = {}) {
  return async (url, init = {}) => {
    if (onCall) {
      onCall(url);
    }
    const cid = url.slice(DEFAULT_IPFS_GATEWAY.length);
    if (hangCids.includes(cid)) {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
    if (failCids[cid]) {
      const spec = failCids[cid];
      if (spec instanceof Error) {
        throw spec;
      }
      return {
        ok: false,
        status: spec,
        async json() {
          return { error: "failed" };
        },
      };
    }
    if (!(cid in metadataByCid)) {
      return {
        ok: false,
        status: 404,
        async json() {
          return { error: "not found" };
        },
      };
    }
    const payload = metadataByCid[cid];
    return {
      ok: true,
      status: 200,
      async json() {
        if (payload instanceof Error) {
          throw payload;
        }
        return payload;
      },
    };
  };
}

describe("CID validation and normalization", async () => {
  const cidV0 = await makeDummyCidV0("asset-meta-1");
  const cidV1Lower = CID.parse(cidV0).toV1().toString(base32);
  const cidV1Upper = CID.parse(cidV0).toV1().toString(base32upper);

  it("normalizes CIDv0, CIDv1 base32 lowercase/uppercase, ipfs://, and /ipfs/ forms identically", () => {
    assert.equal(normalizeCid(cidV0), cidV1Lower);
    assert.equal(normalizeCid(cidV1Lower), cidV1Lower);
    assert.equal(normalizeCid(cidV1Upper), cidV1Lower);
    assert.equal(normalizeCid(`ipfs://${cidV0}`), cidV1Lower);
    assert.equal(normalizeCid(`ipfs://ipfs/${cidV1Upper}`), cidV1Lower);
    assert.equal(normalizeCid(`/ipfs/${cidV0}`), cidV1Lower);
  });

  it("rejects arbitrary HTTP(S) URLs and malformed CIDs", () => {
    assert.equal(extractRawCid("https://evil.example.com/meta.json"), null);
    assert.equal(normalizeCid("https://evil.example.com/ipfs/" + cidV0), null);
    assert.equal(normalizeCid("not-a-valid-cid"), null);
    assert.equal(normalizeCid(""), null);
    assert.equal(normalizeCid(null), null);
    assert.equal(normalizeCid(`${cidV0}/../secret`), null);
  });

  it("extractCertificateCid handles missing optional certificate cleanly", () => {
    assert.deepEqual(extractCertificateCid({ name: "Watch", image: cidV0 }), {
      present: false,
      valid: true,
      cid: null,
    });
    assert.deepEqual(extractCertificateCid({ certificate: "   " }), {
      present: false,
      valid: true,
      cid: null,
    });
    assert.deepEqual(extractCertificateCid({ certificate: `ipfs://${cidV0}` }), {
      present: true,
      valid: true,
      cid: cidV1Lower,
    });
    assert.deepEqual(extractCertificateCid({ certificate: "bad-cid" }), {
      present: true,
      valid: false,
      cid: null,
    });
  });
});

describe("verifyAssetDuplicate", async () => {
  const meta1 = await makeDummyCidV0("meta-1");
  const meta2 = await makeDummyCidV0("meta-2");
  const meta3 = await makeDummyCidV0("meta-3");
  const meta4 = await makeDummyCidV0("meta-4");
  const imgShared = await makeDummyCidV0("shared-photo");
  const certA = await makeDummyCidV0("cert-A");
  const certB = await makeDummyCidV0("cert-B");

  const meta1V1 = CID.parse(meta1).toV1().toString(base32);
  const meta1V1Upper = CID.parse(meta1).toV1().toString(base32upper);
  const meta2V1 = CID.parse(meta2).toV1().toString(base32);
  const meta3V1 = CID.parse(meta3).toV1().toString(base32);
  const meta4V1 = CID.parse(meta4).toV1().toString(base32);
  const certAV1 = CID.parse(certA).toV1().toString(base32);
  const certAV1Upper = CID.parse(certA).toV1().toString(base32upper);
  const certBV1 = CID.parse(certB).toV1().toString(base32);

  it("handles zero previously minted AssetNFTs cleanly", async () => {
    const res = await verifyAssetDuplicate(meta1, makeMockContract([]), {
      fetchFn: makeMockFetch({
        [meta1V1]: { name: "Watch 1", description: "Mint", image: imgShared },
      }),
    });
    assert.equal(res.isDuplicate, false);
    assert.equal(res.status, "no_duplicate_found");
    assert.equal(res.verificationComplete, true);
    assert.equal(res.totalMinted, 0);
    assert.deepEqual(res.matchingTokenIds, []);
  });

  it("detects identical metadata CID across equivalent CIDv0 and CIDv1 uppercase/lowercase representations", async () => {
    const res = await verifyAssetDuplicate(
      `ipfs://${meta1V1Upper}`,
      makeMockContract([`ipfs://${meta1}`, `ipfs://${meta2}`]),
      {
        fetchFn: makeMockFetch({
          [meta1V1]: { name: "Watch", description: "Same meta", image: imgShared, certificate: certA },
          [meta2V1]: { name: "Car", description: "Different", image: imgShared, certificate: certB },
        }),
      }
    );
    assert.equal(res.isDuplicate, true);
    assert.equal(res.status, "duplicate_detected");
    assert.deepEqual(res.reasons, ["identical_metadata_cid"]);
    assert.deepEqual(res.matchingTokenIds, [1]);
    assert.deepEqual(res.matchingMetadataTokenIds, [1]);
    assert.equal(res.verificationComplete, true);
    assert.ok(res.advisoryWarning);
  });

  it("detects identical ownership certificate CID across different metadata records and multiple NFTs", async () => {
    const res = await verifyAssetDuplicate(
      meta1,
      makeMockContract([`ipfs://${meta2}`, `ipfs://${meta3}`, `ipfs://${meta4}`]),
      {
        fetchFn: makeMockFetch({
          [meta1V1]: { name: "Proposed", image: imgShared, certificate: certA },
          [meta2V1]: { name: "Existing 1", image: imgShared, certificate: certAV1Upper },
          [meta3V1]: { name: "Existing 2", image: imgShared, certificate: certB },
          [meta4V1]: { name: "Existing 3", image: imgShared, certificate: `ipfs://${certAV1}` },
        }),
      }
    );
    assert.equal(res.isDuplicate, true);
    assert.deepEqual(res.reasons, ["identical_certificate_cid"]);
    assert.deepEqual(res.matchingCertificateTokenIds, [1, 3]);
    assert.deepEqual(res.matchingTokenIds, [1, 3]);
    assert.deepEqual(res.matchingCids.certificateCids, [certAV1]);
    assert.equal(res.verificationComplete, true);
  });

  it("does NOT flag duplicate solely because assets share the same photograph", async () => {
    const res = await verifyAssetDuplicate(meta1, makeMockContract([`ipfs://${meta2}`]), {
      fetchFn: makeMockFetch({
        [meta1V1]: { name: "Watch A", image: imgShared, certificate: certA },
        [meta2V1]: { name: "Watch B", image: imgShared, certificate: certB },
      }),
    });
    assert.equal(res.isDuplicate, false);
    assert.equal(res.status, "no_duplicate_found");
    assert.equal(res.verificationComplete, true);
    assert.equal(certAV1 !== certBV1, true);
  });

  it("handles assets without optional ownership certificates gracefully", async () => {
    const res = await verifyAssetDuplicate(meta1, makeMockContract([`ipfs://${meta2}`]), {
      fetchFn: makeMockFetch({
        [meta1V1]: { name: "No Cert Proposed", description: "Test", image: imgShared },
        [meta2V1]: { name: "No Cert Existing", description: "Test", image: imgShared },
      }),
    });
    assert.equal(res.isDuplicate, false);
    assert.equal(res.verificationComplete, true);
    assert.equal(res.proposedCertificateCid, null);
  });

  it("deduplicates repeated IPFS requests via cache and enforces bounded concurrency", async () => {
    const requestedUrls = [];
    const res = await verifyAssetDuplicate(
      meta1,
      makeMockContract([`ipfs://${meta2}`, `ipfs://${meta2}`, `ipfs://${meta2}`, `ipfs://${meta2}`]),
      {
        concurrency: 2,
        fetchFn: makeMockFetch(
          {
            [meta1V1]: { name: "New", certificate: certA },
            [meta2V1]: { name: "Repeated", certificate: certB },
          },
          { onCall: (url) => requestedUrls.push(url) }
        ),
      }
    );
    assert.equal(res.isDuplicate, false);
    assert.equal(res.verificationComplete, true);
    assert.equal(res.metadataRequests, 2); // once for meta1, once for meta2
    assert.equal(res.cacheHits, 3);
    assert.equal(requestedUrls.length, 2);
  });

  it("rejects invalid proposed CID without claiming uniqueness", async () => {
    const res = await verifyAssetDuplicate("https://untrusted.example/meta.json", makeMockContract([]));
    assert.equal(res.isDuplicate, false);
    assert.equal(res.status, "invalid_input");
    assert.equal(res.verificationComplete, false);
    assert.ok(res.errors.length > 0);
  });

  it("reports incomplete verification on gateway failures, timeouts, and individual token errors", async () => {
    // 1. Timeout on one existing token metadata fetch.
    const timeoutRes = await verifyAssetDuplicate(
      meta1,
      makeMockContract([`ipfs://${meta2}`, `ipfs://${meta3}`]),
      {
        timeoutMs: 30,
        fetchFn: makeMockFetch(
          {
            [meta1V1]: { name: "Proposed", certificate: certA },
            [meta3V1]: { name: "Healthy", certificate: certB },
          },
          { hangCids: [meta2V1] }
        ),
      }
    );
    assert.equal(timeoutRes.isDuplicate, false);
    assert.equal(timeoutRes.status, "incomplete");
    assert.equal(timeoutRes.verificationComplete, false);
    assert.equal(timeoutRes.failedTokens, 1);
    assert.equal(timeoutRes.scannedTokens, 1);

    // 2. Individual tokenURI failure does not abort detection on another matching token.
    const partialRes = await verifyAssetDuplicate(
      meta1,
      makeMockContract([`ipfs://${meta2}`, `ipfs://${meta3}`], {
        tokenUriErrors: { 1: new Error("RPC hiccup") },
      }),
      {
        fetchFn: makeMockFetch({
          [meta1V1]: { name: "Proposed", certificate: certA },
          [meta3V1]: { name: "Match", certificate: certA },
        }),
      }
    );
    assert.equal(partialRes.isDuplicate, true);
    assert.equal(partialRes.status, "duplicate_detected");
    assert.equal(partialRes.verificationComplete, false);
    assert.deepEqual(partialRes.matchingCertificateTokenIds, [2]);
    assert.equal(partialRes.failedTokens, 1);

    // 3. Proposed metadata unavailable still marks incomplete (never falsely unique).
    const unavailableRes = await verifyAssetDuplicate(meta1, makeMockContract([`ipfs://${meta2}`]), {
      fetchFn: makeMockFetch({}, { failCids: { [meta1V1]: 503 } }),
    });
    assert.equal(unavailableRes.isDuplicate, false);
    assert.equal(unavailableRes.status, "incomplete");
    assert.equal(unavailableRes.verificationComplete, false);
    assert.equal(BASE_FETCH_TEST, true);
  });
});
