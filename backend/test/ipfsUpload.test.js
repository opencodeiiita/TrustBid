import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
const { default: app } = await import("../src/server.js");
import { PNG_BUF, JPEG_BUF, PDF_BUF } from "./validation.test.js";

const CID_IMG = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const CID_CERT = "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o";
const CID_INSP = "QmPZ9gcCEpqKTo6aq61g2nXGUhM4iCL3ewB6LDXZCtioEB";
const CID_META = "QmQPeNsJPyVWPFDVHb77w8G42Fvo15z4bG2X8D2GhfbSXc";

let server;
let baseUrl;

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe("POST /api/v1/ipfs/upload Integration & Regression Tests", () => {
  const realFetch = globalThis.fetch;
  const originalJwt = process.env.PINATA_JWT;

  beforeEach(() => {
    process.env.PINATA_JWT = "super-secret-pinata-jwt";
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (originalJwt === undefined) {
      delete process.env.PINATA_JWT;
    } else {
      process.env.PINATA_JWT = originalJwt;
    }
  });

  function installPinataMock({ onPinFile, onPinJson, onUnpin } = {}) {
    const fileCids = [CID_IMG, CID_CERT, CID_INSP];
    let fileCallIdx = 0;

    globalThis.fetch = async (url, init) => {
      if (typeof url === "string" && url.startsWith(baseUrl)) {
        return realFetch(url, init);
      }
      if (url === "https://api.pinata.cloud/pinning/pinFileToIPFS") {
        const idx = fileCallIdx++;
        if (onPinFile) return onPinFile(idx, init);
        return new Response(JSON.stringify({ IpfsHash: fileCids[idx] || CID_IMG }), { status: 200 });
      }
      if (url === "https://api.pinata.cloud/pinning/pinJSONToIPFS") {
        const body = JSON.parse(init.body);
        if (onPinJson) return onPinJson(body, init);
        return new Response(JSON.stringify({ IpfsHash: CID_META }), { status: 200 });
      }
      if (typeof url === "string" && url.includes("/pinning/unpin/")) {
        if (onUnpin) onUnpin(url);
        return new Response(null, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };
  }

  it("A/G. uploads image only and sets optional docs to null in metadata", async () => {
    let capturedMetadata;
    installPinataMock({
      onPinJson: (body) => {
        capturedMetadata = body;
        return new Response(JSON.stringify({ IpfsHash: CID_META }), { status: 200 });
      },
    });

    const form = new FormData();
    form.append("name", "Rolex 1968");
    form.append("description", "Mint condition watch");
    form.append("image", new Blob([PNG_BUF], { type: "image/png" }), "watch.png");

    const res = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: form });
    const data = await res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(data, {
      status: "success",
      metadataCID: CID_META,
      metadataURI: `ipfs://${CID_META}`,
    });
    assert.deepEqual(capturedMetadata, {
      name: "Rolex 1968",
      description: "Mint condition watch",
      image: `ipfs://${CID_IMG}`,
      certificate: null,
      inspectionReport: null,
    });
  });

  it("B. uploads image + certificate", async () => {
    let capturedMetadata;
    installPinataMock({
      onPinJson: (body) => {
        capturedMetadata = body;
        return new Response(JSON.stringify({ IpfsHash: CID_META }), { status: 200 });
      },
    });

    const form = new FormData();
    form.append("name", "Rolex");
    form.append("description", "With cert");
    form.append("image", new Blob([JPEG_BUF], { type: "image/jpeg" }), "watch.jpg");
    form.append("certificate", new Blob([PDF_BUF], { type: "application/pdf" }), "cert.pdf");

    const res = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: form });
    assert.equal(res.status, 200);
    assert.equal(capturedMetadata.certificate, `ipfs://${CID_CERT}`);
    assert.equal(capturedMetadata.inspectionReport, null);
  });

  it("C. uploads image + inspectionReport", async () => {
    let capturedMetadata;
    installPinataMock({
      onPinJson: (body) => {
        capturedMetadata = body;
        return new Response(JSON.stringify({ IpfsHash: CID_META }), { status: 200 });
      },
    });

    const form = new FormData();
    form.append("name", "Car Lot");
    form.append("description", "With inspection");
    form.append("image", new Blob([PNG_BUF], { type: "image/png" }), "car.png");
    form.append("inspectionReport", new Blob([PDF_BUF], { type: "application/pdf" }), "report.pdf");

    const res = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: form });
    assert.equal(res.status, 200);
    assert.equal(capturedMetadata.certificate, null);
    assert.equal(capturedMetadata.inspectionReport, `ipfs://${CID_CERT}`);
  });

  it("D/E/F. uploads all 3 files with correct ERC-721 metadata & ipfs:// URIs", async () => {
    let capturedMetadata;
    installPinataMock({
      onPinJson: (body) => {
        capturedMetadata = body;
        return new Response(JSON.stringify({ IpfsHash: CID_META }), { status: 200 });
      },
    });

    const form = new FormData();
    form.append("name", "Full Bundle");
    form.append("description", "All 3 files");
    form.append("image", new Blob([PNG_BUF], { type: "image/png" }), "img.png");
    form.append("certificate", new Blob([PDF_BUF], { type: "application/pdf" }), "cert.pdf");
    form.append("inspectionReport", new Blob([PDF_BUF], { type: "application/pdf" }), "insp.pdf");

    const res = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: form });
    assert.equal(res.status, 200);
    assert.deepEqual(capturedMetadata, {
      name: "Full Bundle",
      description: "All 3 files",
      image: `ipfs://${CID_IMG}`,
      certificate: `ipfs://${CID_CERT}`,
      inspectionReport: `ipfs://${CID_INSP}`,
    });
  });

  it("H/I/J. fails cleanly and attempts compensating unpin on partial upload failure", async () => {
    const unpinned = [];
    installPinataMock({
      onPinFile: (idx) => {
        if (idx === 1) return new Response("Server error", { status: 500 });
        return new Response(JSON.stringify({ IpfsHash: CID_IMG }), { status: 200 });
      },
      onUnpin: (url) => unpinned.push(url),
    });

    const form = new FormData();
    form.append("name", "Partial Fail");
    form.append("description", "Cert fails");
    form.append("image", new Blob([PNG_BUF], { type: "image/png" }), "img.png");
    form.append("certificate", new Blob([PDF_BUF], { type: "application/pdf" }), "cert.pdf");

    const res = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: form });
    const data = await res.json();
    assert.equal(res.status, 502);
    assert.equal(data.status, "error");
    assert.equal(unpinned.length, 1);
    assert.ok(unpinned[0].endsWith(CID_IMG));
  });

  it("J2. attempts compensating unpin when metadata JSON pinning fails", async () => {
    const unpinned = [];
    installPinataMock({
      onPinJson: () => new Response("Server error", { status: 500 }),
      onUnpin: (url) => unpinned.push(url),
    });

    const form = new FormData();
    form.append("name", "Meta Fail");
    form.append("description", "JSON pin fails");
    form.append("image", new Blob([PNG_BUF], { type: "image/png" }), "img.png");

    const res = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: form });
    assert.equal(res.status, 502);
    assert.equal(unpinned.length, 1);
  });

  it("K/O. handles invalid Pinata credentials without leaking PINATA_JWT", async () => {
    installPinataMock({
      onPinFile: () => new Response("Unauthorized", { status: 401 }),
    });

    const form = new FormData();
    form.append("name", "Auth Fail");
    form.append("description", "Bad JWT");
    form.append("image", new Blob([PNG_BUF], { type: "image/png" }), "img.png");

    const res = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: form });
    const text = await res.text();
    assert.equal(res.status, 502);
    assert.ok(!text.includes("super-secret-pinata-jwt"));
  });

  it("rejects files > 5 MB, duplicate fields, unexpected fields, and malformed multipart", async () => {
    // 1. > 5 MB
    const bigBuf = Buffer.alloc(5 * 1024 * 1024 + 10, 0x00);
    PNG_BUF.copy(bigBuf, 0);
    const f1 = new FormData();
    f1.append("name", "Big");
    f1.append("description", "Too large");
    f1.append("image", new Blob([bigBuf], { type: "image/png" }), "big.png");
    const r1 = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: f1 });
    assert.equal(r1.status, 400);

    // 2. Duplicate image field
    const f2 = new FormData();
    f2.append("name", "Dup");
    f2.append("description", "Duplicate image");
    f2.append("image", new Blob([PNG_BUF], { type: "image/png" }), "a.png");
    f2.append("image", new Blob([PNG_BUF], { type: "image/png" }), "b.png");
    const r2 = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: f2 });
    assert.equal(r2.status, 400);

    // 3. Unexpected field
    const f3 = new FormData();
    f3.append("name", "Extra");
    f3.append("description", "Unexpected field");
    f3.append("image", new Blob([PNG_BUF], { type: "image/png" }), "a.png");
    f3.append("extraDoc", new Blob([PDF_BUF], { type: "application/pdf" }), "x.pdf");
    const r3 = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: f3 });
    assert.equal(r3.status, 400);

    // 4. Malformed multipart body
    const r4 = await realFetch(`${baseUrl}/api/v1/ipfs/upload`, {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=----bad" },
      body: "not-a-valid-multipart-payload",
    });
    assert.equal(r4.status, 400);
  });

  it("preserves existing health and auction routes without regression", async () => {
    const h = await realFetch(`${baseUrl}/api/v1/health`);
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { status: "ok", service: "trustbid-backend" });

    const a = await realFetch(`${baseUrl}/api/v1/auctions`);
    assert.equal(a.status, 200);
  });
});
