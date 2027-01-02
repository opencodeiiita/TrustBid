import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createIpfsMetadataClient,
  normalizeGatewayBase,
  parseIpfsReference,
  resolveIpfsUrl,
} from "./ipfsService.js";

const VALID_CID_V0 = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const VALID_CID_V1 = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

describe("ipfsService", () => {
  it("normalizes gateway bases and rejects non-HTTP(S) schemes", () => {
    assert.equal(normalizeGatewayBase("https://gateway.example/ipfs"), "https://gateway.example/ipfs/");
    assert.equal(normalizeGatewayBase("http://localhost:8080/ipfs/"), "http://localhost:8080/ipfs/");
    assert.throws(() => normalizeGatewayBase("javascript:alert(1)"));
    assert.throws(() => normalizeGatewayBase("not-a-url"));
  });

  it("resolves raw CIDv0, CIDv1, and ipfs:// references safely", () => {
    assert.equal(parseIpfsReference(VALID_CID_V0), VALID_CID_V0);
    assert.equal(parseIpfsReference(`ipfs://${VALID_CID_V0}`), VALID_CID_V0);
    assert.equal(parseIpfsReference(`ipfs://ipfs/${VALID_CID_V1}/image.png`), `${VALID_CID_V1}/image.png`);
    assert.equal(
      resolveIpfsUrl(`ipfs://${VALID_CID_V0}`, "https://trusted.example/ipfs/"),
      `https://trusted.example/ipfs/${VALID_CID_V0}`
    );
  });

  it("rejects arbitrary URLs, traversal segments, and malformed CIDs", () => {
    assert.equal(parseIpfsReference("https://evil.example/payload.json"), null);
    assert.equal(parseIpfsReference("http://127.0.0.1/secret"), null);
    assert.equal(parseIpfsReference("javascript:alert(1)"), null);
    assert.equal(parseIpfsReference(`ipfs://${VALID_CID_V0}/../etc/passwd`), null);
    assert.equal(parseIpfsReference("not-a-cid"), null);
    assert.equal(resolveIpfsUrl("https://evil.example/pic.png"), null);
  });

  it("fetches valid metadata JSON, caches repeated requests, and enforces safe image URLs", async () => {
    let calls = 0;
    const client = createIpfsMetadataClient({
      gateway: "https://trusted.example/ipfs/",
      fetchImpl: async () => {
        calls += 1;
        return {
          ok: true,
          json: async () => ({
            name: "Vintage Watch",
            description: "Authenticated piece",
            image: `ipfs://${VALID_CID_V1}`,
            certificate: "https://evil.example/fake-cert.pdf",
            inspectionReport: VALID_CID_V0,
          }),
        };
      },
    });

    const [r1, r2] = await Promise.all([
      client.fetchMetadata(VALID_CID_V0),
      client.fetchMetadata(`ipfs://${VALID_CID_V0}`),
    ]);
    assert.equal(calls, 1);
    assert.equal(r1.error, null);
    assert.equal(r1.metadata.name, "Vintage Watch");
    assert.equal(r1.metadata.image, `https://trusted.example/ipfs/${VALID_CID_V1}`);
    assert.equal(r1.metadata.certificate, null);
    assert.equal(r1.metadata.inspectionReport, `https://trusted.example/ipfs/${VALID_CID_V0}`);
    assert.deepEqual(r1, r2);
    assert.equal(client.hasCached(VALID_CID_V0), true);
  });

  it("handles HTTP errors, malformed JSON, and timeouts gracefully", async () => {
    const httpErrClient = createIpfsMetadataClient({
      fetchImpl: async () => ({ ok: false, status: 502 }),
    });
    const rHttp = await httpErrClient.fetchMetadata(VALID_CID_V0);
    assert.equal(rHttp.metadata, null);
    assert.match(rHttp.error, /502/);

    const badJsonClient = createIpfsMetadataClient({
      fetchImpl: async () => ({ ok: true, json: async () => ["not-an-object"] }),
    });
    const rBad = await badJsonClient.fetchMetadata(VALID_CID_V0);
    assert.equal(rBad.metadata, null);
    assert.match(rBad.error, /not a JSON object/i);

    const abortClient = createIpfsMetadataClient({
      timeoutMs: 15,
      fetchImpl: async (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    const rTimeout = await abortClient.fetchMetadata(VALID_CID_V0);
    assert.equal(rTimeout.metadata, null);
    assert.match(rTimeout.error, /timed out/i);
  });
});
