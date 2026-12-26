import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import express from "express";
import { createUploadAssetBundle } from "../src/controllers/ipfsController.js";
import { createIpfsRouter } from "../src/routes/ipfsRoutes.js";
import {
  detectFileSignature,
  MAX_FILE_SIZE_BYTES,
} from "../src/utils/fileValidation.js";
import { pinFileToIPFS, pinJSONToIPFS } from "../src/utils/pinata.js";

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_HEADER = Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "latin1");
const PDF_HEADER = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii");

function createTestServer(pinDeps) {
  const app = express();
  app.use("/api/v1/ipfs", createIpfsRouter(createUploadAssetBundle(pinDeps)));
  // Mirror centralized error handler from src/server.js
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const statusCode = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";
    res.status(statusCode).json({
      status: "error",
      error: statusCode >= 500 ? "Internal Server Error" : "Request Error",
      message,
    });
  });
  return app;
}

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("detectFileSignature", () => {
  test("detects valid JPEG, PNG, WebP, and PDF magic bytes", () => {
    assert.equal(detectFileSignature(JPEG_HEADER), "jpeg");
    assert.equal(detectFileSignature(PNG_HEADER), "png");
    assert.equal(detectFileSignature(WEBP_HEADER), "webp");
    assert.equal(detectFileSignature(PDF_HEADER), "pdf");
  });

  test("rejects spoofed RIFF, EXE, plain text, and empty buffers", () => {
    assert.equal(detectFileSignature(Buffer.from("RIFF\x24\x00\x00\x00WAVE")), null);
    assert.equal(detectFileSignature(Buffer.from("MZ\x90\x00fake-exe")), null);
    assert.equal(detectFileSignature(Buffer.from("hello world")), null);
    assert.equal(detectFileSignature(Buffer.alloc(0)), null);
  });
});

describe("pinata helpers", () => {
  test("pinFileToIPFS and pinJSONToIPFS send Bearer JWT and return IpfsHash", async () => {
    const calls = [];
    const mockHttp = {
      async post(url, payload, config) {
        calls.push({ url, payload, config });
        return { data: { IpfsHash: "QmMockCid123" } };
      },
    };

    const fileCid = await pinFileToIPFS(PNG_HEADER, "photo.png", {
      httpClient: mockHttp,
      jwt: "secret-test-jwt",
      timeoutMs: 5000,
    });
    const jsonCid = await pinJSONToIPFS(
      { name: "Watch", description: "Vintage" },
      { httpClient: mockHttp, jwt: "secret-test-jwt", timeoutMs: 5000 }
    );

    assert.equal(fileCid, "QmMockCid123");
    assert.equal(jsonCid, "QmMockCid123");
    assert.equal(calls.length, 2);
    assert.equal(
      calls[0].config.headers.Authorization,
      "Bearer secret-test-jwt"
    );
    assert.equal(calls[1].config.timeout, 5000);
  });

  test("maps missing JWT, upstream 401, secret-echo 500, and timeouts safely without leaking JWT", async () => {
    const savedJwt = process.env.PINATA_JWT;
    delete process.env.PINATA_JWT;
    try {
      await assert.rejects(
        () => pinJSONToIPFS({ a: 1 }, { httpClient: { post: async () => ({}) } }),
        (err) => err.statusCode === 500
      );
    } finally {
      if (savedJwt !== undefined) {
        process.env.PINATA_JWT = savedJwt;
      }
    }

    const secret = "super-secret-jwt-value";
    await assert.rejects(
      () =>
        pinJSONToIPFS(
          { a: 1 },
          {
            jwt: secret,
            httpClient: {
              async post() {
                const err = new Error("Request failed with status code 401");
                err.response = { status: 401, data: { error: "Unauthorized" } };
                throw err;
              },
            },
          }
        ),
      (err) =>
        err.statusCode === 502 &&
        err.message === "Pinata authentication failed" &&
        !err.message.includes(secret)
    );

    await assert.rejects(
      () =>
        pinFileToIPFS(PNG_HEADER, "a.png", {
          jwt: secret,
          httpClient: {
            async post() {
              const err = new Error("Upstream error");
              err.response = {
                status: 500,
                data: { error: `Bad token ${secret} / Bearer abc.def.ghi` },
              };
              throw err;
            },
          },
        }),
      (err) =>
        err.statusCode === 502 &&
        !err.message.includes(secret) &&
        !err.message.includes("abc.def.ghi")
    );

    await assert.rejects(
      () =>
        pinFileToIPFS(PNG_HEADER, "a.png", {
          jwt: secret,
          httpClient: {
            async post() {
              const err = new Error("timeout of 5000ms exceeded");
              err.code = "ECONNABORTED";
              throw err;
            },
          },
        }),
      (err) => err.statusCode === 504 && !err.message.includes(secret)
    );
  });
});

describe("POST /api/v1/ipfs/upload", () => {
  let appFromServer;

  before(async () => {
    process.env.NODE_ENV = "test";
    const mod = await import("../src/server.js");
    appFromServer = mod.default;
  });

  after(() => {
    delete process.env.NODE_ENV;
  });

  test("server.js mounts /api/v1/ipfs/upload and rejects invalid requests with 400 (not 404)", async () => {
    await withServer(appFromServer, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Test" }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.status, "error");
    });
  });

  test("uploads all 3 files and pins ERC-721 metadata JSON", async () => {
    const pinnedFiles = [];
    let pinnedMetadata = null;
    const app = createTestServer({
      async pinFileToIPFS(buffer, fileName) {
        pinnedFiles.push({ fileName, size: buffer.length });
        return `QmFile_${fileName}`;
      },
      async pinJSONToIPFS(metadata) {
        pinnedMetadata = metadata;
        return "QmMetadataBundle";
      },
    });

    await withServer(app, async (baseUrl) => {
      const form = new FormData();
      form.append("name", "  Rolex Submariner 1968  ");
      form.append("description", "  Authenticated vintage timepiece.  ");
      form.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "watch.png");
      form.append(
        "certificate",
        new Blob([PDF_HEADER], { type: "application/pdf" }),
        "cert.pdf"
      );
      form.append(
        "inspectionReport",
        new Blob([WEBP_HEADER], { type: "image/webp" }),
        "report.webp"
      );

      const res = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: form,
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body, {
        status: "success",
        metadataCID: "QmMetadataBundle",
        metadataURI: "ipfs://QmMetadataBundle",
      });
      assert.deepEqual(pinnedMetadata, {
        name: "Rolex Submariner 1968",
        description: "Authenticated vintage timepiece.",
        image: "ipfs://QmFile_watch.png",
        certificate: "ipfs://QmFile_cert.pdf",
        inspectionReport: "ipfs://QmFile_report.webp",
      });
      assert.equal(pinnedFiles.length, 3);
    });
  });

  test("allows image-only upload and sets optional documents to null", async () => {
    let pinnedMetadata = null;
    const app = createTestServer({
      async pinFileToIPFS(_buffer, fileName) {
        return `Qm_${fileName}`;
      },
      async pinJSONToIPFS(metadata) {
        pinnedMetadata = metadata;
        return "QmImageOnly";
      },
    });

    await withServer(app, async (baseUrl) => {
      const form = new FormData();
      form.append("name", "A".repeat(100));
      form.append("description", "B".repeat(2000));
      form.append("image", new Blob([JPEG_HEADER], { type: "image/jpeg" }), "asset.jpg");

      const res = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: form,
      });
      assert.equal(res.status, 200);
      assert.deepEqual(pinnedMetadata, {
        name: "A".repeat(100),
        description: "B".repeat(2000),
        image: "ipfs://Qm_asset.jpg",
        certificate: null,
        inspectionReport: null,
      });
    });
  });

  test("rejects missing, whitespace, overlong, or duplicate text inputs with 400", async () => {
    let pinCalls = 0;
    const app = createTestServer({
      async pinFileToIPFS() {
        pinCalls += 1;
        return "QmNever";
      },
      async pinJSONToIPFS() {
        pinCalls += 1;
        return "QmNever";
      },
    });

    await withServer(app, async (baseUrl) => {
      const cases = [
        () => {
          const f = new FormData();
          f.append("name", "   ");
          f.append("description", "Valid");
          f.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "a.png");
          return f;
        },
        () => {
          const f = new FormData();
          f.append("name", "A".repeat(101));
          f.append("description", "Valid");
          f.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "a.png");
          return f;
        },
        () => {
          const f = new FormData();
          f.append("name", "Valid");
          f.append("description", "B".repeat(2001));
          f.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "a.png");
          return f;
        },
        () => {
          const f = new FormData();
          f.append("name", "First");
          f.append("name", "Second");
          f.append("description", "Valid");
          f.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "a.png");
          return f;
        },
        () => {
          const f = new FormData();
          f.append("name", "Valid");
          f.append("description", "Missing image");
          return f;
        },
      ];

      for (const buildForm of cases) {
        const res = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
          method: "POST",
          body: buildForm(),
        });
        assert.equal(res.status, 400);
      }

      assert.equal(pinCalls, 0);
    });
  });

  test("rejects 0-byte, >5 MB, spoofed magic-byte, PDF-as-image, duplicate, and unexpected fields", async () => {
    let pinCalls = 0;
    const app = createTestServer({
      async pinFileToIPFS() {
        pinCalls += 1;
        return "QmNever";
      },
      async pinJSONToIPFS() {
        pinCalls += 1;
        return "QmNever";
      },
    });

    await withServer(app, async (baseUrl) => {
      // 1. 0-byte empty file
      const emptyForm = new FormData();
      emptyForm.append("name", "Item");
      emptyForm.append("description", "Empty file");
      emptyForm.append("image", new Blob([], { type: "image/png" }), "empty.png");
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: emptyForm })).status,
        400
      );

      // 2. Oversized > 5 MB file
      const bigForm = new FormData();
      bigForm.append("name", "Item");
      bigForm.append("description", "Too big");
      const tooBig = Buffer.concat([
        PNG_HEADER,
        Buffer.alloc(MAX_FILE_SIZE_BYTES + 1 - PNG_HEADER.length),
      ]);
      bigForm.append("image", new Blob([tooBig], { type: "image/png" }), "big.png");
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: bigForm })).status,
        400
      );

      // 3. Spoofed EXE renamed to .png with image/png MIME
      const spoofForm = new FormData();
      spoofForm.append("name", "Item");
      spoofForm.append("description", "Spoofed");
      spoofForm.append(
        "image",
        new Blob([Buffer.from("MZ\x90\x00not-a-png")], { type: "image/png" }),
        "spoof.png"
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: spoofForm })).status,
        400
      );

      // 4. PDF sent in image field
      const pdfImageForm = new FormData();
      pdfImageForm.append("name", "Item");
      pdfImageForm.append("description", "PDF in image");
      pdfImageForm.append(
        "image",
        new Blob([PDF_HEADER], { type: "application/pdf" }),
        "doc.pdf"
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: pdfImageForm })).status,
        400
      );

      // 5. Duplicate image field (>1 file for image)
      const dupForm = new FormData();
      dupForm.append("name", "Item");
      dupForm.append("description", "Duplicate image");
      dupForm.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "one.png");
      dupForm.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "two.png");
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: dupForm })).status,
        400
      );

      // 6. Unexpected file field
      const extraForm = new FormData();
      extraForm.append("name", "Item");
      extraForm.append("description", "Extra field");
      extraForm.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "one.png");
      extraForm.append(
        "extraDoc",
        new Blob([PDF_HEADER], { type: "application/pdf" }),
        "extra.pdf"
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: extraForm })).status,
        400
      );

      // 7. Cross-type spoof: JPEG bytes disguised as PNG with image/png MIME
      const crossSpoof = new FormData();
      crossSpoof.append("name", "Item");
      crossSpoof.append("description", "JPEG disguised as PNG");
      crossSpoof.append(
        "image",
        new Blob([JPEG_HEADER], { type: "image/png" }),
        "disguised.png"
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: crossSpoof })).status,
        400
      );

      // 8. Text sent instead of file for optional document field
      const textDocForm = new FormData();
      textDocForm.append("name", "Item");
      textDocForm.append("description", "Text in certificate");
      textDocForm.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "ok.png");
      textDocForm.append("certificate", "https://example.com/not-a-file.pdf");
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/ipfs/upload`, { method: "POST", body: textDocForm })).status,
        400
      );

      // 9. Malformed multipart header without boundary
      const badBoundaryRes = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        headers: { "Content-Type": "multipart/form-data" },
        body: "not-valid-multipart",
      });
      assert.equal(badBoundaryRes.status, 400);

      assert.equal(pinCalls, 0);
    });
  });

  test("accepts exact 5 MB file, uppercase extension, and single optional inspectionReport", async () => {
    let pinnedMetadata = null;
    const pinnedNames = [];
    const app = createTestServer({
      async pinFileToIPFS(_buffer, fileName) {
        pinnedNames.push(fileName);
        return `Qm_${fileName}`;
      },
      async pinJSONToIPFS(metadata) {
        pinnedMetadata = metadata;
        return "QmExactLimit";
      },
    });

    await withServer(app, async (baseUrl) => {
      const exactFiveMb = Buffer.concat([
        PNG_HEADER,
        Buffer.alloc(MAX_FILE_SIZE_BYTES - PNG_HEADER.length),
      ]);
      const form = new FormData();
      form.append("name", "Exact 5MB Asset");
      form.append("description", "Tests exact size boundary and sanitized name.");
      form.append(
        "image",
        new Blob([exactFiveMb], { type: "IMAGE/PNG" }),
        "..\\nested\\Photo.PNG"
      );
      form.append(
        "inspectionReport",
        new Blob([PDF_HEADER], { type: "application/pdf" }),
        "report.PDF"
      );

      const res = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: form,
      });
      assert.equal(res.status, 200);
      assert.deepEqual(pinnedNames, ["Photo.PNG", "report.PDF"]);
      assert.deepEqual(pinnedMetadata, {
        name: "Exact 5MB Asset",
        description: "Tests exact size boundary and sanitized name.",
        image: "ipfs://Qm_Photo.PNG",
        certificate: null,
        inspectionReport: "ipfs://Qm_report.PDF",
      });
    });
  });

  test("fails cleanly when Pinata metadata pinning fails after file upload", async () => {
    const app = createTestServer({
      async pinFileToIPFS() {
        return "QmPartialImage";
      },
      async pinJSONToIPFS() {
        const err = new Error("Pinata request timed out");
        err.statusCode = 504;
        throw err;
      },
    });

    await withServer(app, async (baseUrl) => {
      const form = new FormData();
      form.append("name", "Watch");
      form.append("description", "Timeout test");
      form.append("image", new Blob([PNG_HEADER], { type: "image/png" }), "watch.png");

      const res = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: form,
      });
      assert.equal(res.status, 504);
      const body = await res.json();
      assert.equal(body.status, "error");
      assert.equal(body.message, "Pinata request timed out");
    });
  });
});
