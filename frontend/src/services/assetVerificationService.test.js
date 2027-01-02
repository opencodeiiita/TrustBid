import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { CID } from "multiformats/cid";
import { base16, base16upper } from "multiformats/bases/base16";
import { base36, base36upper } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";
import { base64url } from "multiformats/bases/base64";
import { create } from "multiformats/hashes/digest";
import {
  buildTrustedGatewayUrl,
  extractCidFromUri,
  normalizeIpfsCid,
  verifyAsset,
} from "./assetVerificationService.js";

// Synthetic digests only. No documents, uploads, RPC connections or live gateways.
function cid(seed, codec = 0x70) {
  const hash = create(0x12, new Uint8Array(32).fill(seed));
  return CID.createV1(codec, hash).toString();
}

const proposed = cid(1);
const other = cid(2);
const certificate = cid(3);
const v0 = CID.parse(proposed).toV0().toString();
const metadataMatch = "METADATA_CID_MATCH";
const certificateMatch = "CERTIFICATE_CID_MATCH";

function mockContract(uris) {
  return {
    async totalMinted() { return BigInt(uris.length); },
    async tokenURI(id) {
      const uri = uris[id - 1];
      if (uri instanceof Error) throw uri;
      return uri;
    },
  };
}

function scan(uris, records = {}, options = {}, input = proposed) {
  return verifyAsset(input, mockContract(uris), {
    async fetchImpl(url) {
      const record = records[url.split("/").at(-1)];
      if (record instanceof Error) throw record;
      return Response.json(record ?? {});
    },
    ...options,
  });
}

describe("IPFS references", () => {
  it("parses CIDv0 and CIDv1 across base16, base32, base36, base58btc and base64url", () => {
    const parsed = CID.parse(proposed);
    const encodings = [
      v0, proposed, proposed.toUpperCase(), "b" + proposed.slice(1).toUpperCase(),
      parsed.toString(base36), parsed.toString(base36upper), parsed.toString(base58btc),
      parsed.toString(base16), parsed.toString(base16upper), parsed.toString(base64url),
    ];
    for (const value of encodings) {
      for (const ref of [value, ` IPFS://${value} `, `ipfs://ipfs/${value}/`, `/ipfs/${value}`, `ipfs/${value}`]) {
        assert.equal(extractCidFromUri(ref), value);
        assert.equal(normalizeIpfsCid(ref), proposed);
      }
    }
  });

  it("preserves different codecs, digest bytes and multihash algorithms", () => {
    const differentHash = CID.createV1(0x70, create(0x16, CID.parse(proposed).multihash.digest));
    for (const value of [cid(1, 0x55), other, differentHash.toString()]) {
      assert.equal(normalizeIpfsCid(value), value);
      assert.notEqual(normalizeIpfsCid(value), proposed);
    }
  });

  it("rejects an implicit v0 multihash with the wrong digest length", () => {
    // This multihash begins with Q, but is not a 32-byte SHA-256 digest.
    const malformed = base58btc.encode(Uint8Array.of(0x12, 73, ...new Uint8Array(73))).slice(1);
    assert.ok(malformed.startsWith("Q"));
    assert.equal(normalizeIpfsCid(malformed), null);
  });

  it("rejects malformed CIDs, subpaths, queries, fragments and external URLs", () => {
    const invalid = [
      null, 42, {}, "", " ", "QmInvalid", proposed.slice(0, -2), `z${v0}`,
      CID.createV1(0x70, create(0x12, new Uint8Array())).toString(), "Qm" + "1".repeat(44),
      `ipfs://${proposed}\\more`, `ipfs://${proposed}\n${other}`, "b".repeat(2049),
      `ipfs://${proposed}/file.json`, `/ipfs/${proposed}/../${other}`,
      `ipfs://${proposed}%2Ffile`, `ipfs://${proposed}?`, `${proposed}#fragment`,
      `https://untrusted.example/ipfs/${proposed}`, `//untrusted.example/ipfs/${proposed}`,
    ];
    for (const value of invalid) {
      assert.equal(extractCidFromUri(value), null);
      assert.equal(normalizeIpfsCid(value), null);
      assert.throws(() => buildTrustedGatewayUrl(value));
    }
  });

  it("builds canonical URLs using the Pinata default or the configured gateway", () => {
    assert.equal(buildTrustedGatewayUrl(v0), `https://gateway.pinata.cloud/ipfs/${proposed}`);
    assert.equal(
      buildTrustedGatewayUrl(`ipfs://${v0}`, "https://gateway.example/ipfs/"),
      `https://gateway.example/ipfs/${proposed}`
    );
  });
});

describe("Advisory asset verification", () => {
  it("compares raw and ipfs:// metadata CIDs using one-based token IDs", async () => {
    const input = `ipfs://${v0}`;
    const result = await scan([other, proposed, input], {}, {}, input);
    assert.equal(result.advisoryOnly, true);
    assert.equal(result.isPotentialDuplicate, true);
    assert.equal(result.scanComplete, true);
    assert.equal(result.status, "DUPLICATE_DETECTED");
    assert.deepEqual(result.matchingTokenIds, [2, 3]);
    assert.deepEqual(result.proposed, {
      inputCid: input, normalizedMetadataCid: proposed, certificateCid: null, metadataLoaded: true,
    });
    assert.deepEqual(result.matchingCids, { metadataCids: [proposed], certificateCids: [] });
    assert.deepEqual(result.reasons.map(reason => reason.code), [metadataMatch]);
    assert.ok(result.reasons[0].message);
    assert.ok(result.message);
  });

  it("detects certificate reuse across different records and CID versions", async () => {
    const result = await scan([other], {
      [proposed]: { name: "Watch", certificate: `ipfs://${CID.parse(certificate).toV0()}` },
      [other]: { name: "Car", certificate: `ipfs://ipfs/${certificate}` },
    });
    assert.equal(result.isPotentialDuplicate, true);
    assert.deepEqual(result.matchingCids, { metadataCids: [], certificateCids: [certificate] });
    assert.deepEqual(result.matches, [
      { tokenId: 1, reasons: [certificateMatch], metadataCid: other, certificateCid: certificate },
    ]);
  });

  it("orders IDs numerically and reports both reasons once when several NFTs match", async () => {
    const uris = [cid(4), other, ...Array(7).fill(cid(5)), v0, proposed];
    const result = await scan(uris, { [proposed]: { certificate }, [other]: { certificate } });
    assert.deepEqual(result.matchingTokenIds, [2, 10, 11]);
    assert.deepEqual(result.matches.map(match => [match.tokenId, match.reasons]), [
      [2, [certificateMatch]], [10, [metadataMatch, certificateMatch]], [11, [metadataMatch, certificateMatch]],
    ]);
    assert.deepEqual(result.reasons.map(reason => reason.code), [metadataMatch, certificateMatch]);
    assert.deepEqual(result.reasons.map(reason => reason.tokenIds), [[10, 11], [2, 10, 11]]);
    assert.deepEqual(result.checks, { metadata: "COMPLETE", certificate: "COMPLETE" });
    assert.deepEqual(result.matchingCids, { metadataCids: [proposed], certificateCids: [certificate] });
  });

  it("ignores identical photographs and descriptive fields with different certificates", async () => {
    const shared = {
      image: `ipfs://${cid(4)}`, name: "Clock", description: "Vintage", inspectionReport: cid(5),
    };
    const result = await scan([other], {
      [proposed]: { ...shared, certificate }, [other]: { ...shared, certificate: cid(3, 0x55) },
    });
    assert.equal(result.status, "NO_DUPLICATE_FOUND");
    assert.equal(result.scanComplete, true);
    assert.equal(result.isPotentialDuplicate, false);
    assert.deepEqual(result.matches, []);
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.errors, []);
  });

  for (const [label, a, b] of [
    ["proposed", {}, { certificate }],
    ["existing", { certificate }, { certificate: null }],
    ["both", { certificate: null }, {}],
    ["blank", { certificate: "   " }, { certificate: "" }],
  ]) {
    it(`treats a missing certificate on ${label} metadata as optional, even with a shared image`, async () => {
      const image = `ipfs://${cid(4)}`;
      const result = await scan([other], { [proposed]: { image, ...a }, [other]: { image, ...b } });
      assert.equal(result.isPotentialDuplicate, false);
      assert.equal(result.scanComplete, true);
      assert.equal(result.checks.certificate, a.certificate === certificate ? "COMPLETE" : "NOT_APPLICABLE");
      assert.deepEqual(result.errors, []);
    });
  }

  it("accepts safe integer counts and reads the count once", async () => {
    const contract = mockContract([proposed]);
    let reads = 0;
    contract.totalMinted = async () => { reads++; return 1; };
    const result = await verifyAsset(proposed, contract, { fetchImpl: async () => Response.json({}) });
    assert.equal(reads, 1);
    assert.deepEqual(result.matchingTokenIds, [1]);
  });

  it("checks the proposed CID on an empty collection without token or gateway reads", async () => {
    let calls = 0;
    const contract = { totalMinted: () => 0n, tokenURI: () => calls++ };
    const options = { fetchImpl: () => calls++ };
    const empty = await verifyAsset(proposed, contract, options);
    assert.equal(empty.scanComplete, true);
    assert.equal(empty.isPotentialDuplicate, false);
    assert.equal(empty.proposed.metadataLoaded, false);
    assert.equal(empty.scanStats.scannedCount, 0);
    for (const input of [undefined, null, 0, {}, " ", "", "ipfs://bad", "https://example.org"]) {
      const invalid = await verifyAsset(input, contract, options);
      assert.equal(invalid.scanComplete, false);
      assert.equal(invalid.status, "INCOMPLETE");
      assert.equal(invalid.errors[0].code, "INVALID_METADATA_CID");
    }
    assert.equal(calls, 0);
  });
});

describe("Incomplete verification", () => {
  it("reports a missing tokenURI method once without opening gateway requests", async () => {
    const result = await verifyAsset(proposed, { totalMinted: () => 12n }, {
      fetchImpl: () => assert.fail("Unexpected fetch"),
    });
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.scanStats.skippedCount, 12);
    assert.deepEqual(result.errors.map(e => e.code), ["INVALID_CONTRACT"]);
  });

  it("rejects invalid uint256 counts without scanning or rounding", async () => {
    for (const count of [-1n, -1, NaN, Infinity, 1.1, 2 ** 53, 1n << 256n, null, true, "abc"]) {
      const result = await verifyAsset(proposed, { ...mockContract([]), totalMinted: () => count }, {
        fetchImpl: () => assert.fail("Unexpected fetch"),
      });
      assert.equal(result.errors[0].code, "INVALID_COUNT");
      assert.equal(result.status, "INCOMPLETE");
      assert.equal(result.scanStats.scannedCount, 0);
    }
  });

  it("reports an unavailable totalMinted RPC as incomplete", async () => {
    const contract = { ...mockContract([]), async totalMinted() { throw new Error("offline"); } };
    const result = await verifyAsset(proposed, contract, { fetchImpl: () => assert.fail("Unexpected fetch") });
    assert.equal(result.isPotentialDuplicate, false);
    assert.equal(result.scanComplete, false);
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.errors[0].code, "TOTAL_MINTED_FAILED");
    assert.equal(result.errors[0].tokenId, null);
  });

  it("retains later matches after a failed tokenURI call and a malformed URI", async () => {
    const result = await scan([new Error("RPC failure"), "ipfs://invalid", v0]);
    assert.equal(result.scanComplete, false);
    assert.equal(result.status, "DUPLICATE_DETECTED");
    assert.deepEqual(result.matchingTokenIds, [3]);
    assert.equal(result.scanStats.failedCount, 2);
    assert.deepEqual(result.errors.map(e => [e.tokenId, e.code]), [
      [1, "TOKEN_URI_FAILED"], [2, "INVALID_METADATA_CID"],
    ]);
    assert.ok(result.errors.every(e => e.stage && e.message));
  });

  it("preserves metadata matches when the proposed document is unavailable", async () => {
    const result = await scan([v0], { [proposed]: new Error("offline") });
    assert.equal(result.scanComplete, false);
    assert.equal(result.proposed.metadataLoaded, false);
    assert.deepEqual(result.checks, { metadata: "COMPLETE", certificate: "INCOMPLETE" });
    assert.deepEqual(result.matchingTokenIds, [1]);
    assert.deepEqual(result.matches[0].reasons, [metadataMatch]);
    assert.equal(result.scanStats.uniqueIpfsFetches, 1);
  });

  it("keeps usable certificate evidence while flagging malformed display fields", async () => {
    const result = await scan([other], {
      [proposed]: { name: "", certificate },
      [other]: { certificate, inspectionReport: [] },
    });
    assert.equal(result.scanComplete, false);
    assert.deepEqual(result.matchingTokenIds, [1]);
    assert.deepEqual(result.errors.map(e => e.tokenId), [null, 1]);
    assert.equal(result.scanStats.failedCount, 1);
  });

  it("flags malformed certificate references on either side", async () => {
    for (const value of ["ipfs://bad", 123, {}, [certificate]]) {
      const result = await scan([other], {
        [proposed]: { certificate: value }, [other]: { certificate: value },
      });
      assert.equal(result.status, "INCOMPLETE");
      assert.equal(result.isPotentialDuplicate, false);
      assert.deepEqual(result.errors.map(e => [e.tokenId, e.code]), [
        [null, "INVALID_CERTIFICATE_CID"], [1, "INVALID_CERTIFICATE_CID"],
      ]);
    }
  });

  it("never fetches URLs embedded in token or certificate references", async () => {
    const calls = [];
    const external = `https://untrusted.example/ipfs/${proposed}`;
    const result = await scan([external, other], {}, {
      async fetchImpl(url) {
        calls.push(url);
        return Response.json({ image: external, certificate: external, inspectionReport: external });
      },
    });
    assert.equal(result.scanComplete, false);
    assert.equal(result.isPotentialDuplicate, false);
    assert.deepEqual(result.errors.map(e => e.tokenId), [null, 1, 2]);
    assert.deepEqual(calls, [buildTrustedGatewayUrl(proposed), buildTrustedGatewayUrl(other)]);
  });

  it("still reports invalid existing certificates when the proposal has none", async () => {
    const result = await scan([other], { [other]: { certificate: "http://untrusted.example/" } });
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.errors[0].code, "INVALID_CERTIFICATE_CID");
    assert.equal(result.errors[0].tokenId, 1);
  });
});

describe("Trusted gateway and metadata limits", () => {
  it("accepts only configured origins and local development HTTP", async () => {
    for (const gatewayUrl of [
      "", "file:///ipfs", "javascript:alert(1)", "http://gateway.example", "http://localhost.example",
      "https://user:pass@gateway.example", "https://gateway.example/path/../ipfs",
      "https://gateway.example?query", "https://gateway.example/ipfs/#", "https://gateway.example\\bad",
    ]) {
      assert.throws(() => buildTrustedGatewayUrl(proposed, gatewayUrl));
    }
    const requests = [];
    const result = await scan([v0], {}, {
      gatewayUrl: "http://localhost:8080",
      fetchImpl(url, options) {
        requests.push([url, options.redirect, options.credentials, options.referrerPolicy]);
        return Response.json({});
      },
    });
    assert.equal(result.scanComplete, true);
    assert.deepEqual(requests, [[`http://localhost:8080/ipfs/${proposed}`, "error", "omit", "no-referrer"]]);
  });

  function withResponse(response, options = {}, uris = [other]) {
    return scan(uris, {}, {
      fetchImpl: url => url.endsWith(proposed) ? Response.json({ certificate }) : response(),
      ...options,
    });
  }

  const json = body => new Response(body, { headers: { "Content-Type": "application/json" } });
  for (const [label, response, code] of [
    ["HTTP 404", () => new Response(null, { status: 404 }), "HTTP_ERROR"],
    ["HTTP 500", () => new Response(null, { status: 500 }), "HTTP_ERROR"],
    ["HTML", () => new Response("{}", { headers: { "Content-Type": "text/html" } }), "INVALID_CONTENT_TYPE"],
    ["malformed JSON", () => json("{"), "INVALID_JSON"],
    ["invalid UTF-8", () => json(new Uint8Array([0xff])), "INVALID_JSON"],
    ["null JSON", () => json("null"), "INVALID_METADATA"],
    ["array JSON", () => json("[]"), "INVALID_METADATA"],
    ["primitive JSON", () => json("false"), "INVALID_METADATA"],
    ["a network error", () => { throw new Error("offline"); }, "FETCH_FAILED"],
    ["a missing body", () => new Response(null), "INVALID_JSON"],
    ["an error returned with HTTP 200", () => Response.json({ error: "Unavailable" }), "INVALID_METADATA"],
    ["a gateway abort", () => { throw new DOMException("deadline", "AbortError"); }, "TIMEOUT"],
    ["a dropped body", () => json(new ReadableStream({
      pull(controller) { controller.error(new TypeError("Disconnected")); },
    })), "BODY_READ_FAILED"],
  ]) {
    it(`marks ${label} incomplete without losing subsequent matches`, async () => {
      const result = await withResponse(response, { maxConcurrency: 1 }, [other, proposed]);
      assert.equal(result.scanComplete, false);
      assert.deepEqual(result.matchingTokenIds, [2]);
      assert.deepEqual(result.errors.map(e => [e.tokenId, e.stage, e.code]), [[1, "metadata", code]]);
      assert.equal(result.scanStats.failedCount, 1);
    });
  }

  it("refuses oversized Content-Length before reading the body", async () => {
    const result = await withResponse(() => Response.json({}, { headers: { "Content-Length": "999" } }),
      { maxResponseBytes: 128 });
    assert.equal(result.errors[0].code, "RESPONSE_TOO_LARGE");
    assert.equal(result.status, "INCOMPLETE");
  });

  it("cancels an oversized stream with no length header without waiting for cleanup", async () => {
    let cancelled = false;
    const response = () => json(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(129)); },
      cancel() { cancelled = true; return new Promise(() => {}); },
    }));
    const result = await withResponse(response, { maxResponseBytes: 128 });
    assert.equal(result.errors[0].code, "RESPONSE_TOO_LARGE");
    assert.equal(cancelled, true);
  });

  it("preserves the timeout when cancelling a stalled reader also fails", async () => {
    const result = await withResponse(() => json(new ReadableStream({
      cancel() { throw new Error("stream already closed"); },
    })), { timeoutMs: 5 });
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.errors[0].code, "TIMEOUT");
  });

  it("counts bytes across chunks, including UTF-8 split between chunks, even if headers understate size", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ certificate, name: "時計" }));
    const response = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, -3));
        controller.enqueue(bytes.slice(-3));
        controller.close();
      },
    }), { headers: { "Content-Length": "1", "Content-Type": "application/ld+json; charset=UTF-8" } });
    const exact = await withResponse(response, { maxResponseBytes: bytes.length });
    assert.equal(exact.scanComplete, true);
    assert.deepEqual(exact.matchingTokenIds, [1]);
    const oversized = await withResponse(response, { maxResponseBytes: bytes.length - 1 });
    assert.equal(oversized.errors[0].code, "RESPONSE_TOO_LARGE");
    assert.equal(oversized.status, "INCOMPLETE");
  });

  for (const phase of ["headers", "body"]) {
    it(`times out stalled ${phase} and continues scanning`, async () => {
      let aborted = false;
      const result = await scan([other, proposed], {}, {
        timeoutMs: 10, maxConcurrency: 1,
        fetchImpl(url, { signal }) {
          if (url.endsWith(proposed)) return Response.json({});
          signal.addEventListener("abort", () => { aborted = true; });
          return phase === "headers" ? new Promise(() => {}) : json(new ReadableStream());
        },
      });
      assert.equal(aborted, true);
      assert.equal(result.errors[0].code, "TIMEOUT");
      assert.equal(result.scanComplete, false);
      assert.deepEqual(result.matchingTokenIds, [2]);
    });
  }
});

describe("Bounded work and cancellation", () => {
  it("validates worker, byte, scan and timeout bounds before starting", async () => {
    for (const name of ["maxConcurrency", "maxResponseBytes", "maxTokensToScan", "timeoutMs", "rpcTimeoutMs"]) {
      for (const invalid of [-1, 0, 1.2, "5", null, Infinity, NaN, 2 ** 53]) {
        await assert.rejects(scan([], {}, { [name]: invalid }), new RegExp(name));
      }
    }
    await assert.rejects(scan([], {}, { timeoutMs: 2 ** 31 }), /timeoutMs/);
    await assert.rejects(scan([], {}, { maxConcurrency: 33 }), /maxConcurrency/);
    await assert.rejects(scan([], {}, { signal: {} }), /AbortSignal/);
    await assert.rejects(scan([], {}, { fetchImpl: 123 }), /fetch/);
  });

  it("keeps uint256 totals and skipped counts exact when the scan is capped", async () => {
    const total = (1n << 256n) - 1n;
    const result = await verifyAsset(proposed, { totalMinted: () => total, tokenURI: () => other }, {
      maxTokensToScan: 2, fetchImpl: () => Response.json({}),
    });
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.errors[0].code, "SCAN_LIMIT");
    assert.deepEqual(result.scanStats, {
      totalMinted: String(total), scannedCount: 2, failedCount: 0, uniqueIpfsFetches: 2,
      skippedCount: String(total - 2n),
    });
    assert.doesNotThrow(() => JSON.stringify(result));
  });

  it("performs one read for 20 equivalent references including the proposal", async () => {
    let reads = 0;
    const uris = Array.from({ length: 20 }, (_, i) => i % 2 ? v0 : `ipfs://${proposed}`);
    const result = await scan(uris, {}, {
      fetchImpl() { reads++; return Response.json({ certificate }); },
    });
    assert.equal(reads, 1);
    assert.equal(result.matches.length, 20);
    assert.equal(result.scanStats.uniqueIpfsFetches, 1);
  });

  it("shares pending and settled reads for both successful and failed requests", async () => {
    const uris = Array(20).fill(other);
    for (const fail of [false, true]) {
      const reads = [];
      const result = await scan(uris, {}, {
        async fetchImpl(url) {
          reads.push(url);
          await nextTurn();
          if (fail && url.endsWith(other)) throw new Error("offline");
          return Response.json({ certificate });
        },
      });
      assert.deepEqual(reads, [buildTrustedGatewayUrl(proposed), buildTrustedGatewayUrl(other)]);
      assert.equal(result.matches.length, fail ? 0 : 20);
      assert.equal(result.scanStats.failedCount, fail ? 20 : 0);
      assert.equal(result.scanComplete, !fail);
    }
  });

  it("limits both RPC and gateway concurrency and fills available workers", async () => {
    const uris = Array.from({ length: 14 }, (_, i) => cid(i + 10));
    const contract = mockContract(uris);
    const active = { rpc: 0, fetch: 0 };
    const peak = { ...active };
    function track(key, fn) {
      return async (...args) => {
        peak[key] = Math.max(peak[key], ++active[key]);
        await nextTurn();
        active[key]--;
        return fn(...args);
      };
    }
    contract.tokenURI = track("rpc", contract.tokenURI);
    const result = await verifyAsset(proposed, contract, {
      maxConcurrency: 3, fetchImpl: track("fetch", () => Response.json({})),
    });
    assert.equal(result.scanComplete, true);
    assert.deepEqual(peak, { rpc: 3, fetch: 3 });
    assert.deepEqual(active, { rpc: 0, fetch: 0 });
    assert.equal(result.scanStats.scannedCount, uris.length);
  });

  it("does no work when already cancelled", async () => {
    let calls = 0;
    const result = await verifyAsset(proposed, { totalMinted: () => calls++ }, {
      signal: AbortSignal.abort(), fetchImpl: () => calls++,
    });
    assert.equal(calls, 0);
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.errors[0].code, "ABORTED");
  });

  it("honors cancellation between a completed RPC and the next worker iteration", async () => {
    const controller = new AbortController();
    const contract = {
      totalMinted: () => 4n,
      tokenURI() {
        return new Promise(resolve => {
          nextTurn().then(() => {
            resolve(proposed);
            queueMicrotask(() => controller.abort());
          });
        });
      },
    };
    const result = await verifyAsset(proposed, contract, {
      signal: controller.signal, maxConcurrency: 1, fetchImpl: () => Response.json({}),
    });
    assert.equal(result.scanComplete, false);
    assert.equal(result.scanStats.skippedCount, 3);
    assert.equal(result.errors[0].code, "ABORTED");
    assert.equal(result.errors[0].stage, "scan");
    assert.deepEqual(result.matchingTokenIds, [1]);
  });

  it("cancels an outstanding count read and removes the caller's listener", async t => {
    const controller = new AbortController();
    const remove = t.mock.method(controller.signal, "removeEventListener");
    const result = await verifyAsset(proposed, {
      totalMinted() { controller.abort(); return new Promise(() => {}); },
    }, { signal: controller.signal, fetchImpl: () => assert.fail("Unexpected fetch") });
    assert.equal(result.errors[0].code, "ABORTED");
    assert.equal(remove.mock.callCount(), 1);
  });

  it("stops scheduling tokens and preserves earlier results on caller cancellation", async () => {
    const controller = new AbortController();
    let current;
    const result = await scan([proposed, other, cid(9)], {}, {
      signal: controller.signal, maxConcurrency: 1,
      fetchImpl(url, { signal }) {
        if (url.endsWith(proposed)) return Response.json({});
        current = signal;
        controller.abort();
        return new Promise(() => {});
      },
    });
    assert.equal(current.aborted, true);
    assert.equal(result.scanComplete, false);
    assert.equal(result.scanStats.skippedCount, 1);
    assert.equal(result.errors[0].code, "ABORTED");
    assert.deepEqual(result.matchingTokenIds, [1]);
  });
});

describe("RPC deadlines and failure isolation", () => {
  const stalled = () => new Promise(() => {});
  const options = { rpcTimeoutMs: 5, maxConcurrency: 2, fetchImpl: () => Response.json({ certificate }) };

  it("returns an incomplete result when the mint count stalls", async () => {
    const result = await verifyAsset(proposed, { totalMinted: stalled }, options);
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.scanStats.uniqueIpfsFetches, 0);
    assert.deepEqual(result.errors.map(e => [e.stage, e.code]), [["totalMinted", "TIMEOUT"]]);
  });

  it("lets healthy workers find certificate matches while one RPC stalls", async () => {
    const result = await verifyAsset(proposed, {
      totalMinted: () => 4n,
      tokenURI(id) {
        if (id === 1) return stalled();
        if (id === 2) throw new Error("RPC unavailable");
        return other;
      },
    }, options);
    assert.equal(result.scanComplete, false);
    assert.deepEqual(result.matchingTokenIds, [3, 4]);
    assert.deepEqual(result.matches[0].reasons, [certificateMatch]);
    assert.deepEqual(result.errors.map(e => e.tokenId), [1, 2]);
    assert.equal(result.scanStats.skippedCount, 0);
  });

  it("counts unresolved RPCs against the worker limit and reports remaining IDs", async () => {
    const calls = [];
    const result = await verifyAsset(proposed, {
      totalMinted: () => 10n,
      tokenURI(id) { calls.push(id); return stalled(); },
    }, options);
    assert.equal(result.status, "INCOMPLETE");
    assert.deepEqual(calls, [1, 2]);
    assert.deepEqual(result.errors.map(e => e.code), ["RPC_STALLED", "TIMEOUT", "TIMEOUT"]);
    assert.equal(result.scanStats.skippedCount, 8);
    assert.equal(result.scanStats.failedCount, 2);
  });

  it("handles cancellation while proposal data is pending without fetching more records", async () => {
    const controller = new AbortController();
    const result = await scan([other, proposed], {}, {
      signal: controller.signal,
      fetchImpl() {
        nextTurn().then(() => controller.abort());
        return stalled();
      },
    });
    assert.equal(result.scanComplete, false);
    assert.deepEqual(result.matchingTokenIds, [2]);
    assert.equal(result.scanStats.uniqueIpfsFetches, 1);
    assert.equal(result.errors[0].code, "ABORTED");
  });

  it("retries failed references on later scans and never exposes raw provider errors", async () => {
    const first = await scan([other], { [other]: new Error("internal detail") });
    const second = await scan([other], { [proposed]: { certificate }, [other]: { certificate } });
    assert.equal(first.status, "INCOMPLETE");
    assert.doesNotMatch(JSON.stringify(first), /internal detail/);
    assert.deepEqual(second.matchingTokenIds, [1]);
    assert.equal(second.scanComplete, true);
  });
});
