import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  pinFileToIPFS,
  pinJSONToIPFS,
  unpinFromIPFS,
  PinataError,
  isValidCid,
} from "../src/utils/pinata.js";

const VALID_CID = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const VALID_CID_2 = "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o";

describe("Pinata Utility Service", () => {
  const originalJwt = process.env.PINATA_JWT;

  beforeEach(() => {
    process.env.PINATA_JWT = "test-jwt-secret-value";
  });

  afterEach(() => {
    if (originalJwt === undefined) {
      delete process.env.PINATA_JWT;
    } else {
      process.env.PINATA_JWT = originalJwt;
    }
  });

  it("1. pins a file buffer successfully and returns valid IpfsHash", async () => {
    let capturedUrl;
    let capturedAuth;
    let capturedBody;

    const mockFetch = async (url, init) => {
      capturedUrl = url;
      capturedAuth = init.headers.Authorization;
      capturedBody = init.body;
      return new Response(JSON.stringify({ IpfsHash: VALID_CID }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const cid = await pinFileToIPFS(Buffer.from("hello-png"), "sample.png", {
      fetchImpl: mockFetch,
    });

    assert.equal(cid, VALID_CID);
    assert.equal(capturedUrl, "https://api.pinata.cloud/pinning/pinFileToIPFS");
    assert.equal(capturedAuth, "Bearer test-jwt-secret-value");
    assert.ok(capturedBody instanceof FormData);
    assert.ok(isValidCid(cid));
  });

  it("2. pins a JSON object successfully and returns valid metadata CID", async () => {
    let capturedUrl;
    let capturedBody;

    const mockFetch = async (url, init) => {
      capturedUrl = url;
      capturedBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ IpfsHash: VALID_CID_2 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const metadata = {
      name: "Test Asset",
      description: "Test Description",
      image: `ipfs://${VALID_CID}`,
      certificate: null,
      inspectionReport: null,
    };

    const cid = await pinJSONToIPFS(metadata, { fetchImpl: mockFetch });
    assert.equal(cid, VALID_CID_2);
    assert.equal(capturedUrl, "https://api.pinata.cloud/pinning/pinJSONToIPFS");
    assert.deepEqual(capturedBody, metadata);
  });

  it("3. throws MISSING_CONFIG when PINATA_JWT is missing", async () => {
    delete process.env.PINATA_JWT;
    await assert.rejects(
      () => pinFileToIPFS(Buffer.from("abc"), "a.png"),
      (err) => err instanceof PinataError && err.code === "MISSING_CONFIG" && err.statusCode === 503
    );
  });

  it("4. throws INVALID_CREDENTIALS on 401/403 without leaking JWT", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ error: "Invalid token" }), { status: 401 });

    await assert.rejects(
      () => pinFileToIPFS(Buffer.from("abc"), "a.png", { fetchImpl: mockFetch }),
      (err) => {
        assert.ok(err instanceof PinataError);
        assert.equal(err.code, "INVALID_CREDENTIALS");
        assert.ok(!err.message.includes("test-jwt-secret-value"));
        return true;
      }
    );
  });

  it("5. throws RATE_LIMITED on HTTP 429", async () => {
    const mockFetch = async () => new Response("Too Many Requests", { status: 429 });

    await assert.rejects(
      () => pinJSONToIPFS({ a: 1 }, { fetchImpl: mockFetch }),
      (err) => err instanceof PinataError && err.code === "RATE_LIMITED" && err.statusCode === 429
    );
  });

  it("6. throws TIMEOUT when Pinata request exceeds timeoutMs", async () => {
    const mockFetch = (_url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        });
      });

    await assert.rejects(
      () => pinFileToIPFS(Buffer.from("abc"), "a.png", { fetchImpl: mockFetch, timeoutMs: 25 }),
      (err) => err instanceof PinataError && err.code === "TIMEOUT" && err.statusCode === 504
    );
  });

  it("7. throws NETWORK_ERROR when fetch rejects with network error", async () => {
    const mockFetch = async () => {
      throw new TypeError("fetch failed");
    };

    await assert.rejects(
      () => pinJSONToIPFS({ a: 1 }, { fetchImpl: mockFetch }),
      (err) => err instanceof PinataError && err.code === "NETWORK_ERROR" && err.statusCode === 502
    );
  });

  it("8. throws INVALID_RESPONSE when Pinata returns invalid JSON", async () => {
    const mockFetch = async () => new Response("not-json{{{", { status: 200 });

    await assert.rejects(
      () => pinFileToIPFS(Buffer.from("abc"), "a.png", { fetchImpl: mockFetch }),
      (err) => err instanceof PinataError && err.code === "INVALID_RESPONSE"
    );
  });

  it("9. throws INVALID_RESPONSE when IpfsHash is missing", async () => {
    const mockFetch = async () => new Response(JSON.stringify({ PinSize: 12 }), { status: 200 });

    await assert.rejects(
      () => pinJSONToIPFS({ a: 1 }, { fetchImpl: mockFetch }),
      (err) => err instanceof PinataError && err.code === "INVALID_RESPONSE"
    );
  });

  it("10. throws INVALID_RESPONSE when IpfsHash is malformed", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ IpfsHash: "invalid-cid-123" }), { status: 200 });

    await assert.rejects(
      () => pinFileToIPFS(Buffer.from("abc"), "a.png", { fetchImpl: mockFetch }),
      (err) => err instanceof PinataError && err.code === "INVALID_RESPONSE"
    );
  });

  it("unpinFromIPFS returns true on 200 and false on failure", async () => {
    const okFetch = async () => new Response(null, { status: 200 });
    const failFetch = async () => new Response(null, { status: 500 });
    assert.equal(await unpinFromIPFS(VALID_CID, { fetchImpl: okFetch }), true);
    assert.equal(await unpinFromIPFS(VALID_CID, { fetchImpl: failFetch }), false);
    assert.equal(await unpinFromIPFS("bad-cid", { fetchImpl: okFetch }), false);
  });
});
