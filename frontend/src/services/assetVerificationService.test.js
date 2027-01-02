import { test } from "node:test";
import assert from "node:assert/strict";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { base36 } from "multiformats/bases/base36";
import { sha256 } from "multiformats/hashes/sha2";

import { MATCH_REASONS, normalizeCid, verifyAsset } from "./assetVerificationService.js";

const GATEWAY = "https://gateway.example/ipfs/";

async function cidOf(label) {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  return CID.createV1(raw.code, digest).toString();
}

// CIDv0 and CIDv1 spellings of one dag-pb object.
async function dagPbForms(label) {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  const v0 = CID.createV0(digest);
  return { v0: v0.toString(), v1: v0.toV1().toString(), v36: v0.toV1().toString(base36) };
}

function contractWith(uris) {
  return {
    totalMinted: async () => BigInt(uris.length),
    tokenURI: async (tokenId) => {
      const uri = uris[tokenId - 1];
      if (uri instanceof Error) throw uri;
      return uri;
    },
  };
}

// `documents` maps a metadata CID to a JSON value, raw text, status or Error.
function gatewayWith(documents) {
  const calls = [];
  const fetchFn = async (url) => {
    assert.ok(url.startsWith(GATEWAY), `unexpected host: ${url}`);
    const key = url.slice(GATEWAY.length);
    calls.push(key);
    const document = documents[key];
    if (document instanceof Error) throw document;
    if (document === undefined) return new Response("missing", { status: 404 });
    return new Response(typeof document === "string" ? document : JSON.stringify(document));
  };
  return { fetchFn, calls };
}

const verify = (cid, uris, documents, options = {}) =>
  verifyAsset(cid, contractWith(uris), {
    gatewayUrl: GATEWAY,
    fetchFn: gatewayWith(documents).fetchFn,
    ...options,
  });

const asset = (certificate, name = "Watch") => ({
  name,
  description: "Sample",
  image: "ipfs://sample-image",
  certificate: certificate ? `ipfs://${certificate}` : null,
  inspectionReport: null,
});

test("detects an identical metadata CID", async () => {
  const [a, certificate] = await Promise.all([cidOf("a"), cidOf("certificate")]);
  const result = await verify(a, [`ipfs://${a}`], { [a]: asset(certificate) });

  assert.equal(result.isDuplicate, true);
  assert.equal(result.scanComplete, true);
  assert.deepEqual(result.matches[0].tokenId, 1);
  assert.deepEqual(result.reasons, [MATCH_REASONS.METADATA, MATCH_REASONS.CERTIFICATE]);
});

test("detects one certificate under different metadata, on several tokens", async () => {
  const [a, b, c, d, shared, other] = await Promise.all(
    ["a", "b", "c", "d", "shared", "other"].map(cidOf)
  );
  const result = await verify(d, [`ipfs://${a}`, `ipfs://${b}`, `ipfs://${c}`], {
    [a]: asset(shared),
    [b]: asset(other),
    [c]: asset(shared),
    [d]: asset(shared),
  });

  assert.deepEqual(result.matches.map((match) => match.tokenId), [1, 3]);
  assert.deepEqual(result.reasons, [MATCH_REASONS.CERTIFICATE]);
  assert.equal(result.matches[0].certificateCid, shared);
});

test("does not match different certificates or an identical image", async () => {
  const [a, b, first, second] = await Promise.all(["a", "b", "first", "second"].map(cidOf));
  const result = await verify(b, [`ipfs://${a}`], { [a]: asset(first), [b]: asset(second) });

  assert.equal(result.isDuplicate, false);
  assert.equal(result.scanComplete, true);
  assert.equal(result.tokensChecked, 1);
});

test("does not treat two missing certificates as a match", async () => {
  const [a, b] = await Promise.all([cidOf("a"), cidOf("b")]);
  const result = await verify(b, [`ipfs://${a}`], {
    [a]: asset(null),
    [b]: { name: "No certificate field" },
  });

  assert.equal(result.isDuplicate, false);
  assert.equal(result.scanComplete, true);
});

test("compares equivalent CID forms as equal", async () => {
  const metadata = await dagPbForms("metadata");
  const certificate = await dagPbForms("certificate");
  const other = await cidOf("other");

  for (const form of [metadata.v0, metadata.v36, `ipfs://${metadata.v1}`, `/ipfs/${metadata.v0}`]) {
    assert.equal(normalizeCid(form), metadata.v1);
  }
  assert.equal(normalizeCid(`https://elsewhere.example/ipfs/${metadata.v0}?x=1`), metadata.v1);

  const result = await verify(other, [`ipfs://${metadata.v0}`], {
    [metadata.v1]: asset(certificate.v0),
    [other]: asset(certificate.v36),
  });
  assert.deepEqual(result.reasons, [MATCH_REASONS.CERTIFICATE]);
});

test("rejects invalid CIDs and unsafe paths", async () => {
  const a = await cidOf("a");
  for (const value of ["", "hello", "ipfs://", "https://elsewhere.example/file", null, 42,
    `${a}/../secret`, `${a}/%2e%2e/secret`]) {
    assert.equal(normalizeCid(value), null, String(value));
  }

  const result = await verify("not-a-cid", [`ipfs://${a}`], {});
  assert.equal(result.isDuplicate, false);
  assert.equal(result.scanComplete, false);
  assert.equal(result.failures[0].stage, "input");
});

test("keeps checking after single failures and reports the scan as incomplete", async () => {
  const names = ["down", "bad-json", "bad-cert", "good", "proposed", "shared"];
  const [down, badJson, badCert, good, proposed, shared] = await Promise.all(names.map(cidOf));

  const result = await verify(
    proposed,
    [
      `ipfs://${down}`,
      `ipfs://${badJson}`,
      `ipfs://${badCert}`,
      "https://elsewhere.example/metadata.json",
      new Error("rpc"),
      `ipfs://${good}`,
    ],
    {
      [badJson]: "<html>",
      [badCert]: asset("not-a-cid"),
      [good]: asset(shared),
      [proposed]: asset(shared),
    }
  );

  assert.deepEqual(result.matches.map((match) => match.tokenId), [6]);
  assert.deepEqual(result.failures.map((failure) => failure.tokenId), [1, 2, 3, 4, 5]);
  assert.equal(result.scanComplete, false);
  assert.equal(result.tokensChecked, 1);
});

test("never calls an asset unique after a timeout", async () => {
  const [a, b] = await Promise.all([cidOf("a"), cidOf("b")]);
  const hanging = (url, { signal }) =>
    new Promise((resolve, reject) => {
      const keepAlive = setTimeout(resolve, 5000);
      signal.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(signal.reason);
      });
    });

  const result = await verifyAsset(b, contractWith([`ipfs://${a}`]), {
    gatewayUrl: GATEWAY,
    fetchFn: hanging,
    timeoutMs: 20,
  });

  assert.equal(result.isDuplicate, false);
  assert.equal(result.scanComplete, false);
  assert.equal(result.failures[0].message, "Gateway request timed out");
});

test("reports oversized metadata, a contract failure and the token limit", async () => {
  const [a, b] = await Promise.all([cidOf("a"), cidOf("b")]);

  const big = await verify(b, [`ipfs://${a}`], { [a]: "x".repeat(100), [b]: {} }, { maxBytes: 50 });
  assert.equal(big.failures[0].message, "Metadata is too large");

  const broken = await verifyAsset(b, {
    totalMinted: async () => {
      throw new Error("rpc");
    },
  });
  assert.equal(broken.scanComplete, false);

  const limited = await verify(b, [`ipfs://${a}`, `ipfs://${a}`], { [a]: {}, [b]: {} }, { maxTokens: 1 });
  assert.equal(limited.failures[0].stage, "limit");
  assert.equal(limited.tokensChecked, 1);
});

test("completes without gateway requests when nothing is minted", async () => {
  const a = await cidOf("a");
  const gateway = gatewayWith({});
  const result = await verifyAsset(a, contractWith([]), {
    gatewayUrl: GATEWAY,
    fetchFn: gateway.fetchFn,
  });

  assert.equal(result.isDuplicate, false);
  assert.equal(result.scanComplete, true);
  assert.deepEqual(gateway.calls, []);
});

test("fetches each document once and limits parallel requests", async () => {
  const names = Array.from({ length: 6 }, (_, index) => `token-${index}`);
  const [proposed, ...cids] = await Promise.all(["proposed", ...names].map(cidOf));
  const uris = [...cids, ...cids].map((cid) => `ipfs://${cid}`);

  const calls = [];
  let active = 0;
  let peak = 0;
  const fetchFn = async (url) => {
    calls.push(url);
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return new Response("{}");
  };

  const result = await verifyAsset(proposed, contractWith(uris), {
    gatewayUrl: GATEWAY,
    fetchFn,
    concurrency: 3,
  });

  assert.equal(result.tokensChecked, 12);
  assert.equal(calls.length, 7);
  assert.ok(peak <= 3, `peak was ${peak}`);
});

test("refuses a gateway without HTTPS", async () => {
  const a = await cidOf("a");
  await assert.rejects(
    verifyAsset(a, contractWith([]), { gatewayUrl: "http://gateway.example/ipfs/" }),
    /HTTPS/
  );
});
