import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { base32upper } from "multiformats/bases/base32";
import { base36 } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";
import { normalizeCid, verifyAsset, DUPLICATE_REASONS } from "./assetVerificationService.js";

const { METADATA, CERTIFICATE } = DUPLICATE_REASONS;

// Dummy content only: CIDs are derived from labels, no real documents.
const makeCid = async (label) =>
  CID.create(1, raw.code, await sha256.digest(new TextEncoder().encode(label)));
const text = async (label) => (await makeCid(label)).toString();

const certA = await text("certificate-a");
const certB = await text("certificate-b");
const photo = await text("shared-photo");
const proposedCid = await text("proposed");
const meta1 = await text("meta-1");
const meta2 = await text("meta-2");
const meta3 = await text("meta-3");

const doc = (certificate) => ({
  name: "Dummy asset",
  description: "Test",
  image: `ipfs://${photo}`,
  certificate: certificate ? `ipfs://${certificate}` : null,
  inspectionReport: null,
});

const mockContract = (uris) => ({
  totalMinted: async () => BigInt(uris.length),
  tokenURI: async (id) => {
    const uri = uris[Number(id) - 1];
    if (uri instanceof Error) throw uri;
    return uri.startsWith("http") ? uri : `ipfs://${uri}`;
  },
});

function mockGateway(documents) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const body = documents[url.split("/ipfs/")[1]];
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(typeof body === "string" ? body : JSON.stringify(body));
  };
  return { fetchFn, calls };
}

const run = (uris, documents, options = {}, cid = proposedCid) => {
  const gateway = mockGateway(documents);
  return verifyAsset(cid, mockContract(uris), { fetchFn: gateway.fetchFn, ...options }).then(
    (result) => ({ result, calls: gateway.calls })
  );
};

describe("normalizeCid", () => {
  it("treats equivalent CID representations as identical", async () => {
    const digest = await sha256.digest(new TextEncoder().encode("dag-pb"));
    const v0 = CID.createV0(digest);
    const v1 = v0.toV1();
    const forms = [
      v0.toString(),
      `ipfs://${v0}`,
      `ipfs://ipfs/${v0}`,
      v1.toString(),
      v1.toString(base32upper),
      v1.toString(base36),
      v1.toString(base58btc),
      `  ipfs://${v1}/  `,
    ];
    assert.deepEqual(new Set(forms.map((f) => normalizeCid(f).key)), new Set([v1.toString()]));
  });

  it("rejects malformed values and arbitrary URLs", () => {
    for (const bad of ["", "abc", "Qm123", null, 5, "https://evil.example/x", `${certA}/../x`, `${certA}?a=1`]) {
      assert.throws(() => normalizeCid(bad), /Invalid IPFS CID/);
    }
  });
});

describe("verifyAsset", () => {
  it("handles an empty collection", async () => {
    const { result, calls } = await run([], {});
    assert.equal(result.verdict, "NO_DUPLICATE_FOUND");
    assert.equal(result.scanComplete, true);
    assert.equal(result.totalMinted, 0);
    assert.equal(calls.length, 0);
  });

  it("detects an identical metadata CID", async () => {
    const { result, calls } = await run([proposedCid], { [proposedCid]: doc(certA) });
    assert.deepEqual(result.matchingTokenIds, ["1"]);
    assert.deepEqual(result.reasons, [METADATA, CERTIFICATE]);
    assert.equal(calls.length, 1);
  });

  it("detects one certificate across different metadata and multiple NFTs", async (t) => {
    const { result } = await run([meta1, meta2, meta3], {
      [proposedCid]: doc(certA),
      [meta1]: doc(certA),
      [meta2]: doc(certB),
      [meta3]: doc(certA),
    });
    assert.equal(result.verdict, "POTENTIAL_DUPLICATE");
    assert.deepEqual(result.matchingTokenIds, ["1", "3"]);
    assert.deepEqual(result.reasons, [CERTIFICATE]);
    assert.equal(result.matches[0].certificateCID, certA);
    assert.equal(result.scanComplete, true);
    t.diagnostic(`Sample result: ${JSON.stringify(result)}`);
  });

  it("does not flag different certificates that share a photograph", async () => {
    const { result } = await run([meta1], { [proposedCid]: doc(certA), [meta1]: doc(certB) });
    assert.equal(result.duplicateDetected, false);
    assert.equal(result.scanComplete, true);
  });

  it("handles assets without certificates", async () => {
    const existingWithout = await run([meta1], { [proposedCid]: doc(certA), [meta1]: doc(null) });
    assert.equal(existingWithout.result.verdict, "NO_DUPLICATE_FOUND");

    const proposedWithout = await run([meta1], { [proposedCid]: doc(null) });
    assert.equal(proposedWithout.result.verdict, "NO_DUPLICATE_FOUND");
    assert.equal(proposedWithout.calls.length, 1);
  });

  it("fetches each unique metadata CID once", async () => {
    const { result, calls } = await run([meta1, meta1, meta1], {
      [proposedCid]: doc(certA),
      [meta1]: doc(certA),
    });
    assert.deepEqual(result.matchingTokenIds, ["1", "2", "3"]);
    assert.equal(calls.length, 2);
  });

  it("reports an invalid proposed CID as inconclusive", async () => {
    const { result } = await run([meta1], {}, {}, "not-a-cid");
    assert.equal(result.verdict, "INCONCLUSIVE");
    assert.equal(result.failures[0].code, "INVALID_CID");
  });

  it("keeps scanning after individual failures and keeps matches", async () => {
    const badCert = await text("bad-cert");
    const notJson = await text("not-json");
    const { result } = await run(
      [meta1, notJson, new Error("RPC down"), "https://evil.example/m.json", badCert, meta2],
      {
        [proposedCid]: doc(certA),
        [notJson]: "<html>",
        [badCert]: { ...doc(null), certificate: "ipfs://junk" },
        [meta2]: doc(certA),
      }
    );
    assert.deepEqual(result.matchingTokenIds, ["6"]);
    assert.equal(result.scanComplete, false);
    assert.deepEqual(
      result.failures.map((f) => [f.tokenId, f.code]),
      [
        ["1", "GATEWAY_ERROR"],
        ["2", "INVALID_METADATA"],
        ["3", "REQUEST_FAILED"],
        ["4", "INVALID_CID"],
        ["5", "INVALID_CID"],
      ]
    );
  });

  it("is inconclusive when proposed metadata is unavailable, but still matches its CID", async () => {
    const none = await run([meta1], {});
    assert.equal(none.result.verdict, "INCONCLUSIVE");

    const match = await run([proposedCid], {});
    assert.equal(match.result.duplicateDetected, true);
    assert.equal(match.result.scanComplete, false);
  });

  it("reports gateway timeouts as incomplete", async () => {
    const result = await verifyAsset(proposedCid, mockContract([meta1]), {
      fetchFn: () => new Promise(() => {}),
      timeoutMs: 20,
    });
    assert.equal(result.verdict, "INCONCLUSIVE");
    assert.equal(result.failures[0].code, "TIMEOUT");
  });

  it("reports a failed totalMinted() call as incomplete", async () => {
    const contract = {
      totalMinted: async () => {
        throw new Error("RPC down");
      },
      tokenURI: async () => "",
    };
    const result = await verifyAsset(proposedCid, contract);
    assert.equal(result.verdict, "INCONCLUSIVE");
    assert.equal(result.failures[0].stage, "TOTAL_MINTED");
  });

  it("rejects oversized metadata", async () => {
    const big = await run([meta1], { [proposedCid]: "x".repeat(300 * 1024) });
    assert.equal(big.result.failures[0].code, "METADATA_TOO_LARGE");
  });

  it("limits parallel requests", async () => {
    let active = 0;
    let peak = 0;
    const contract = {
      totalMinted: async () => 20n,
      tokenURI: async () => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active--;
        return `ipfs://${meta1}`;
      },
    };
    const { fetchFn } = mockGateway({ [proposedCid]: doc(certA), [meta1]: doc(certB) });
    await verifyAsset(proposedCid, contract, { fetchFn, concurrency: 3 });
    assert.equal(peak, 3);
  });

  it("refuses an insecure gateway", async () => {
    await assert.rejects(
      verifyAsset(proposedCid, mockContract([]), { gatewayUrl: "http://evil.example" }),
      TypeError
    );
  });
});
