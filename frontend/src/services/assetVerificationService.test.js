import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { CID } from "multiformats/cid";
import { base32upper } from "multiformats/bases/base32";
import { base36 } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";
import { create as createDigest } from "multiformats/hashes/digest";
import { verifyAsset } from "./assetVerificationService.js";

function sampleCid(seed) {
  return CID.createV0(createDigest(0x12, new Uint8Array(32).fill(seed)));
}

const [proposal, assetA, assetB, assetC, certificate, otherCertificate, photo] =
  Array.from({ length: 7 }, (_, i) => sampleCid(i + 1));
const uri = (cid) => `ipfs://${cid}`;
const canonical = (cid) => cid.toV1().toString();

function metadata(certificateReference = null) {
  return {
    name: "Sample asset",
    description: "Metadata for a dummy asset",
    image: uri(photo),
    certificate: certificateReference,
    inspectionReport: null,
  };
}

function contract(...uris) {
  return {
    totalMinted: async () => BigInt(uris.length),
    async tokenURI(id) {
      assert.equal(typeof id, "bigint");
      assert(id >= 1n && id <= BigInt(uris.length));
      const entry = uris[Number(id - 1n)];
      if (entry instanceof Error) throw entry;
      return entry;
    },
  };
}

function gateway(entries, options = {}) {
  const responses = new Map(entries.map(([cid, value]) => [canonical(cid), value]));
  const calls = [];
  return {
    calls,
    options: {
      gateway: "https://gateway.example/ipfs/",
      async fetchImpl(url, init) {
        assert.equal(url.origin, "https://gateway.example");
        assert.equal(init.redirect, "error");
        assert.equal(init.credentials, "omit");
        const cid = url.pathname.split("/").at(-1);
        assert.equal(url.pathname, `/ipfs/${cid}`);
        calls.push(cid);
        const response = responses.get(cid);
        return response instanceof Response
          ? response
          : response ? Response.json(response) : new Response(null, { status: 404 });
      },
      ...options,
    },
  };
}

test("reports identical metadata and certificates and fetches each canonical CID once", async () => {
  const ipfs = gateway([
    [proposal, metadata(uri(certificate))],
    [assetA, metadata(uri(certificate.toV1().toString(base36)))],
  ]);
  const result = await verifyAsset(
    proposal.toString(),
    contract(uri(proposal.toV1().toString(base32upper)), uri(assetA), uri(assetA.toV1().toString(base58btc))),
    ipfs.options,
  );
  assert.deepEqual(result, {
    potentialDuplicate: true,
    complete: true,
    proposed: { metadataCid: canonical(proposal), certificateCid: canonical(certificate) },
    matches: [
      {
        tokenId: "1", metadataCid: canonical(proposal), certificateCid: canonical(certificate),
        reasons: ["METADATA_CID_MATCH", "CERTIFICATE_CID_MATCH"],
      },
      ...["2", "3"].map((tokenId) => ({
        tokenId, metadataCid: canonical(assetA), certificateCid: canonical(certificate),
        reasons: ["CERTIFICATE_CID_MATCH"],
      })),
    ],
    failures: [],
  });
  assert.deepEqual(ipfs.calls, [canonical(proposal), canonical(assetA)]);
});

test("a shared photograph does not match different or missing certificates", async () => {
  const ipfs = gateway([
    [proposal, metadata(uri(certificate))],
    [assetA, metadata(uri(otherCertificate))],
    [assetB, metadata()],
    [assetC, { ...metadata(), certificate: undefined }],
  ]);
  const result = await verifyAsset(uri(proposal), contract(uri(assetA), uri(assetB), uri(assetC)), ipfs.options);
  assert.equal(result.complete, true);
  assert.equal(result.potentialDuplicate, false);
  assert.deepEqual(result.matches, []);
});

test("without a proposed certificate, compares metadata CIDs without fetching existing JSON", async () => {
  const ipfs = gateway([[proposal, metadata()]]);
  const result = await verifyAsset(uri(proposal), contract(uri(assetA), uri(proposal)), ipfs.options);
  assert.equal(result.complete, true);
  assert.deepEqual(result.matches, [{
    tokenId: "2", metadataCid: canonical(proposal), certificateCid: null, reasons: ["METADATA_CID_MATCH"],
  }]);
  assert.deepEqual(ipfs.calls, [canonical(proposal)]);
});

test("an empty collection requires no token or gateway reads", async () => {
  const result = await verifyAsset(proposal.toString(), {
    totalMinted: async () => 0n,
    tokenURI: async () => assert.fail("No token IDs should be queried"),
  }, { fetchImpl: async () => assert.fail("No gateway request is needed") });
  assert.equal(result.complete, true);
  assert.equal(result.potentialDuplicate, false);
});

test("invalid proposed CIDs and a failed mint count return incomplete results", async () => {
  const nft = {
    totalMinted: async () => { throw new Error("RPC unavailable"); },
    tokenURI: async () => assert.fail("No token IDs should be queried"),
  };
  for (const invalid of ["garbage", "Qm" + "1".repeat(44), `${proposal}/file.json`, `https://elsewhere.example/ipfs/${proposal}`]) {
    const result = await verifyAsset(invalid, nft);
    assert.deepEqual(result.failures, [{ stage: "proposed", code: "INVALID_METADATA_CID" }]);
    assert.equal(result.complete, false);
  }
  const result = await verifyAsset(uri(proposal), nft);
  assert.deepEqual(result.failures, [{ stage: "totalMinted", code: "MINT_COUNT_UNAVAILABLE" }]);
  assert.equal(result.complete, false);
});

test("isolates token and metadata failures and preserves later matches", async () => {
  const ipfs = gateway([
    [proposal, metadata(uri(certificate))],
    [assetB, metadata("https://untrusted.example/ownership.pdf")],
    [assetC, metadata(uri(certificate))],
  ]);
  const result = await verifyAsset(uri(proposal), contract(
    new Error("RPC failure"), "https://untrusted.example/nft", uri(assetA), uri(assetB), uri(assetC),
  ), ipfs.options);
  assert.equal(result.complete, false);
  assert.equal(result.potentialDuplicate, true);
  assert.deepEqual(result.matches.map((match) => match.tokenId), ["5"]);
  assert.deepEqual(result.failures.map(({ tokenId, code }) => [tokenId, code]), [
    ["1", "TOKEN_URI_UNAVAILABLE"],
    ["2", "INVALID_METADATA_CID"],
    ["3", "GATEWAY_REQUEST_FAILED"],
    ["4", "INVALID_CERTIFICATE_CID"],
  ]);
  assert.equal(ipfs.calls.length, 4);
});

test("retains a direct match when the proposed metadata cannot be read", async () => {
  const ipfs = gateway([[proposal, new Response("not JSON")]]);
  const result = await verifyAsset(uri(proposal), contract(uri(proposal)), ipfs.options);
  assert.equal(result.complete, false);
  assert.equal(result.potentialDuplicate, true);
  assert.equal(result.failures[0].code, "INVALID_METADATA");
  assert.deepEqual(result.matches[0].reasons, ["METADATA_CID_MATCH"]);
  assert.deepEqual(ipfs.calls, [canonical(proposal)]);
});

test("rejects malformed documents and limits the amount of streamed JSON", async () => {
  for (const body of [JSON.stringify([]), JSON.stringify({ certificate: null }), "x".repeat(65 * 1024)]) {
    const ipfs = gateway([[proposal, new Response(body)]]);
    const result = await verifyAsset(uri(proposal), contract(uri(assetA)), ipfs.options);
    assert.equal(result.complete, false);
    assert.equal(result.failures[0].code, "INVALID_METADATA");
  }
});

test("times out both a stalled request and a stalled response body", async () => {
  for (const stallsInBody of [false, true]) {
    let signal;
    let requestedUrl;
    const result = await verifyAsset(uri(proposal), contract(uri(assetA)), {
      timeoutMs: 20,
      fetchImpl: async (url, init) => {
        requestedUrl = url.href;
        signal = init.signal;
        if (stallsInBody) return new Response(new ReadableStream());
        return new Promise(() => {});
      },
    });
    assert.equal(requestedUrl, `https://ipfs.io/ipfs/${canonical(proposal)}`);
    assert(signal.aborted);
    assert.equal(result.complete, false);
    assert.equal(result.failures[0].code, "GATEWAY_TIMEOUT");
  }
});

test("a stalled mint count returns incomplete without scanning tokens", { timeout: 2000 }, async () => {
  const result = await verifyAsset(uri(proposal), {
    totalMinted: () => new Promise(() => {}),
    tokenURI: async () => assert.fail("No token IDs should be queried"),
  }, {
    timeoutMs: 20,
    fetchImpl: async () => assert.fail("No metadata should be fetched"),
  });
  assert.equal(result.complete, false);
  assert.equal(result.potentialDuplicate, false);
  assert.deepEqual(result.failures, [{ stage: "totalMinted", code: "RPC_TIMEOUT" }]);
});

test("a stalled token read leaves other workers free to find matches", { timeout: 2000 }, async () => {
  const ipfs = gateway([
    [proposal, metadata(uri(certificate))],
    [assetA, metadata(uri(certificate))],
  ]);
  const result = await verifyAsset(uri(proposal), {
    totalMinted: async () => 3n,
    tokenURI: (id) => id === 1n ? new Promise(() => {}) : Promise.resolve(uri(assetA)),
  }, { ...ipfs.options, concurrency: 2, rpcTimeoutMs: 20 });
  assert.equal(result.complete, false);
  assert.equal(result.potentialDuplicate, true);
  assert.deepEqual(result.matches.map(({ tokenId }) => tokenId), ["2", "3"]);
  assert.deepEqual(result.failures, [{ stage: "tokenURI", code: "RPC_TIMEOUT", tokenId: "1" }]);
  assert.deepEqual(ipfs.calls, [canonical(proposal), canonical(assetA)]);
});

test("reports unscanned tokens when stalled reads occupy every worker", { timeout: 2000 }, async () => {
  const readIds = [];
  const ipfs = gateway([[proposal, metadata()]]);
  const result = await verifyAsset(uri(proposal), {
    totalMinted: async () => 5n,
    tokenURI(id) {
      readIds.push(id);
      return new Promise(() => {});
    },
  }, { ...ipfs.options, concurrency: 2, rpcTimeoutMs: 20 });
  assert.equal(result.complete, false);
  assert.deepEqual(readIds, [1n, 2n]);
  assert.deepEqual(result.failures, [
    { stage: "scan", code: "TOKENS_UNSCANNED", firstTokenId: "3", lastTokenId: "5" },
    { stage: "tokenURI", code: "RPC_TIMEOUT", tokenId: "1" },
    { stage: "tokenURI", code: "RPC_TIMEOUT", tokenId: "2" },
  ]);
});

test("reports a dropped response body as a gateway failure and continues scanning", async () => {
  const droppedResponse = new Response(new ReadableStream({
    pull(controller) {
      controller.error(new TypeError("Network connection closed while reading"));
    },
  }));
  const ipfs = gateway([
    [proposal, metadata(uri(certificate))],
    [assetA, droppedResponse],
    [assetB, metadata(uri(certificate))],
  ]);
  const result = await verifyAsset(uri(proposal), contract(uri(assetA), uri(assetB)), ipfs.options);
  assert.equal(result.complete, false);
  assert.equal(result.potentialDuplicate, true);
  assert.deepEqual(result.matches.map(({ tokenId }) => tokenId), ["2"]);
  assert.deepEqual(result.failures, [{
    stage: "existing", code: "GATEWAY_REQUEST_FAILED", tokenId: "1", metadataCid: canonical(assetA),
  }]);
});

test("bounds concurrent work and continues after a failed gateway request", async () => {
  let inFlight = 0;
  let peak = 0;
  const result = await verifyAsset(uri(proposal), contract(uri(assetA), uri(assetB), uri(assetC)), {
    concurrency: 2,
    async fetchImpl(url) {
      peak = Math.max(peak, ++inFlight);
      try {
        const cid = url.pathname.split("/").at(-1);
        await delay(cid === canonical(assetA) ? 25 : 5);
        if (cid === canonical(assetB)) throw new Error("Gateway unavailable");
        return Response.json(metadata(uri(certificate)));
      } finally {
        inFlight--;
      }
    },
  });
  assert.equal(peak, 2);
  assert.equal(result.complete, false);
  assert.deepEqual(result.matches.map(({ tokenId }) => tokenId), ["1", "3"]);
  assert.deepEqual(result.failures.map(({ tokenId }) => tokenId), ["2"]);
});

test("gateway and concurrency configuration reject unsafe values", async () => {
  for (const gateway of ["http://gateway.example", "https://user:pass@gateway.example", "https://gateway.example/?q=x"]) {
    await assert.rejects(verifyAsset(uri(proposal), contract(), { gateway }), TypeError);
  }
  await assert.rejects(verifyAsset(uri(proposal), contract(), { concurrency: 17 }), RangeError);
  await assert.rejects(verifyAsset(uri(proposal), contract(), { rpcTimeoutMs: 0 }), RangeError);
});
