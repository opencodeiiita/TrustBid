import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import multer from "multer";
import {
  HttpError,
  MAX_DESCRIPTION_LENGTH,
  MAX_FILE_SIZE_BYTES,
  MAX_NAME_LENGTH,
  detectFileType,
  validateAssetTextFields,
  validateSingleFile,
} from "../src/utils/fileValidation.js";
import {
  pinFileToIPFS,
  pinJSONToIPFS,
  sanitizeFileName,
} from "../src/utils/pinata.js";
import { createIpfsRouter } from "../src/routes/ipfsRoutes.js";
import app from "../src/server.js";

// Valid minimal file signatures (magic bytes)
const JPEG_BUFFER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG_BUFFER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);
const WEBP_BUFFER = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56,
  0x50,
]);
const PDF_BUFFER = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
const TEXT_BUFFER = Buffer.from("not a real image or pdf");

function buildTestApp(deps) {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/v1/ipfs", createIpfsRouter(deps));
  // Match centralized error-handling semantics from src/server.js
  // eslint-disable-next-line no-unused-vars
  testApp.use((err, _req, res, _next) => {
    const isMulterError = err instanceof multer.MulterError;
    const statusCode = isMulterError
      ? 400
      : err.status || err.statusCode || 500;
    const message = isMulterError
      ? err.code === "LIMIT_FILE_SIZE"
        ? "Each file must not exceed 5 MB."
        : err.code === "LIMIT_FILE_COUNT"
          ? "Maximum of 3 files allowed per request."
          : `Unexpected or duplicate file field: "${err.field}".`
      : err.message || "Internal Server Error";
    res.status(statusCode).json({
      status: "error",
      error: statusCode >= 500 ? "Internal Server Error" : "Request Error",
      message,
    });
  });
  return testApp;
}

async function withServer(serverApp, fn) {
  const server = await new Promise((resolve) => {
    const s = serverApp.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe("detectFileType (magic bytes)", () => {
  it("detects JPEG, PNG, WebP, and PDF correctly", () => {
    assert.equal(detectFileType(JPEG_BUFFER), "jpeg");
    assert.equal(detectFileType(PNG_BUFFER), "png");
    assert.equal(detectFileType(WEBP_BUFFER), "webp");
    assert.equal(detectFileType(PDF_BUFFER), "pdf");
  });

  it("returns null for empty, non-buffer, or unknown content", () => {
    assert.equal(detectFileType(Buffer.alloc(0)), null);
    assert.equal(detectFileType(TEXT_BUFFER), null);
    assert.equal(detectFileType("not a buffer"), null);
  });
});

describe("validateAssetTextFields", () => {
  it("trims and returns valid name and description", () => {
    const result = validateAssetTextFields({
      name: "  Vintage Watch  ",
      description: "  1968 Submariner with box and papers.  ",
    });
    assert.deepEqual(result, {
      name: "Vintage Watch",
      description: "1968 Submariner with box and papers.",
    });
  });

  it("rejects empty, whitespace-only, missing, and array values", () => {
    assert.throws(
      () => validateAssetTextFields({ name: "   ", description: "Valid" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateAssetTextFields({ name: "Valid", description: "" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
    assert.throws(
      () => validateAssetTextFields({ name: ["a", "b"], description: "Valid" }),
      (err) => err instanceof HttpError && err.statusCode === 400
    );
  });

  it("enforces max length and rejects unexpected text fields", () => {
    assert.throws(
      () =>
        validateAssetTextFields({
          name: "a".repeat(MAX_NAME_LENGTH + 1),
          description: "Valid",
        }),
      /100 characters/
    );
    assert.throws(
      () =>
        validateAssetTextFields({
          name: "Valid",
          description: "b".repeat(MAX_DESCRIPTION_LENGTH + 1),
        }),
      /2000 characters/
    );
    assert.throws(
      () =>
        validateAssetTextFields({
          name: "Valid",
          description: "Valid",
          extra: "nope",
        }),
      /Unexpected text field/
    );
  });
});

describe("validateSingleFile", () => {
  it("rejects PDF in image field but allows PDF in certificate & inspectionReport", () => {
    assert.throws(
      () =>
        validateSingleFile("image", {
          originalname: "doc.pdf",
          mimetype: "application/pdf",
          size: PDF_BUFFER.length,
          buffer: PDF_BUFFER,
        }),
      /not allowed for "image"/
    );
    assert.doesNotThrow(() =>
      validateSingleFile("certificate", {
        originalname: "cert.pdf",
        mimetype: "application/pdf",
        size: PDF_BUFFER.length,
        buffer: PDF_BUFFER,
      })
    );
    assert.doesNotThrow(() =>
      validateSingleFile("inspectionReport", {
        originalname: "report.pdf",
        mimetype: "application/pdf",
        size: PDF_BUFFER.length,
        buffer: PDF_BUFFER,
      })
    );
  });

  it("rejects spoofed extension/MIME mismatches and empty files", () => {
    assert.throws(
      () =>
        validateSingleFile("image", {
          originalname: "fake.png",
          mimetype: "image/png",
          size: PDF_BUFFER.length,
          buffer: PDF_BUFFER,
        }),
      /does not match/
    );
    assert.throws(
      () =>
        validateSingleFile("image", {
          originalname: "empty.png",
          mimetype: "image/png",
          size: 0,
          buffer: Buffer.alloc(0),
        }),
      /cannot be empty/
    );
  });
});

describe("pinata utilities", () => {
  const originalJwt = process.env.PINATA_JWT;

  beforeEach(() => {
    process.env.PINATA_JWT = "super-secret-test-jwt";
  });

  afterEach(() => {
    if (originalJwt === undefined) {
      delete process.env.PINATA_JWT;
    } else {
      process.env.PINATA_JWT = originalJwt;
    }
  });

  it("sanitizes filenames to strip path traversal and special characters", () => {
    assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
    assert.equal(sanitizeFileName("my:bad*file?.png"), "my_bad_file_.png");
  });

  it("pins a file and returns IpfsHash", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    const fakeClient = {
      async post(url, _body, config) {
        capturedUrl = url;
        capturedAuth = config.headers.Authorization;
        return { data: { IpfsHash: "QmFileCID123" } };
      },
    };

    const cid = await pinFileToIPFS(PNG_BUFFER, "watch.png", {
      httpClient: fakeClient,
    });
    assert.equal(cid, "QmFileCID123");
    assert.equal(
      capturedUrl,
      "https://api.pinata.cloud/pinning/pinFileToIPFS"
    );
    assert.equal(capturedAuth, "Bearer super-secret-test-jwt");
  });

  it("pins metadata JSON and returns IpfsHash", async () => {
    const fakeClient = {
      async post(url, payload) {
        assert.equal(
          url,
          "https://api.pinata.cloud/pinning/pinJSONToIPFS"
        );
        assert.equal(payload.pinataContent.name, "Watch");
        return { data: { IpfsHash: "QmMetaCID456" } };
      },
    };

    const cid = await pinJSONToIPFS(
      { name: "Watch", description: "Mint", image: "ipfs://QmFileCID123" },
      { httpClient: fakeClient }
    );
    assert.equal(cid, "QmMetaCID456");
  });

  it("fails cleanly with 503 when PINATA_JWT is missing", async () => {
    delete process.env.PINATA_JWT;
    await assert.rejects(
      () => pinFileToIPFS(PNG_BUFFER, "watch.png"),
      (err) => err instanceof HttpError && err.statusCode === 503
    );
  });

  it("maps 401/403, timeout, and 429 errors without leaking PINATA_JWT", async () => {
    const authFailClient = {
      async post() {
        const e = new Error("Unauthorized with super-secret-test-jwt");
        e.response = { status: 401 };
        throw e;
      },
    };
    await assert.rejects(
      () =>
        pinJSONToIPFS({ name: "Test" }, { httpClient: authFailClient }),
      (err) =>
        err instanceof HttpError &&
        err.statusCode === 502 &&
        !err.message.includes("super-secret-test-jwt")
    );

    const timeoutClient = {
      async post() {
        const e = new Error("timeout of 15000ms exceeded");
        e.code = "ECONNABORTED";
        throw e;
      },
    };
    await assert.rejects(
      () => pinFileToIPFS(PNG_BUFFER, "a.png", { httpClient: timeoutClient }),
      (err) => err instanceof HttpError && err.statusCode === 504
    );

    const rateLimitClient = {
      async post() {
        const e = new Error("Too Many Requests");
        e.response = { status: 429 };
        throw e;
      },
    };
    await assert.rejects(
      () =>
        pinFileToIPFS(PNG_BUFFER, "a.png", { httpClient: rateLimitClient }),
      (err) => err instanceof HttpError && err.statusCode === 503
    );
  });
});

describe("POST /api/v1/ipfs/upload (HTTP integration)", () => {
  it("uploads image-only bundle and sets optional docs to null", async () => {
    let pinnedMeta = null;
    const testApp = buildTestApp({
      pinFile: async (_buf, name) => `Qm_${name}`,
      pinJSON: async (meta) => {
        pinnedMeta = meta;
        return "QmMetaOnlyImage";
      },
    });

    await withServer(testApp, async (baseUrl) => {
      const form = new FormData();
      form.append("name", "  Rare Watch  ");
      form.append("description", "  Excellent condition.  ");
      form.append(
        "image",
        new Blob([PNG_BUFFER], { type: "image/png" }),
        "watch.png"
      );

      const res = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: form,
      });
      const json = await res.json();

      assert.equal(res.status, 201);
      assert.deepEqual(json, {
        status: "success",
        metadataCID: "QmMetaOnlyImage",
        metadataURI: "ipfs://QmMetaOnlyImage",
      });
      assert.deepEqual(pinnedMeta, {
        name: "Rare Watch",
        description: "Excellent condition.",
        image: "ipfs://Qm_watch.png",
        certificate: null,
        inspectionReport: null,
      });
    });
  });

  it("uploads all three files and pins full ERC-721 metadata", async () => {
    let pinnedMeta = null;
    const testApp = buildTestApp({
      pinFile: async (_buf, name) => `Qm_${name}`,
      pinJSON: async (meta) => {
        pinnedMeta = meta;
        return "QmMetaFull";
      },
    });

    await withServer(testApp, async (baseUrl) => {
      const form = new FormData();
      form.append("name", "Vintage Car");
      form.append("description", "Inspected lot with certificate.");
      form.append(
        "image",
        new Blob([JPEG_BUFFER], { type: "image/jpeg" }),
        "car.jpg"
      );
      form.append(
        "certificate",
        new Blob([PDF_BUFFER], { type: "application/pdf" }),
        "cert.pdf"
      );
      form.append(
        "inspectionReport",
        new Blob([WEBP_BUFFER], { type: "image/webp" }),
        "report.webp"
      );

      const res = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: form,
      });
      const json = await res.json();

      assert.equal(res.status, 201);
      assert.equal(json.metadataCID, "QmMetaFull");
      assert.equal(json.metadataURI, "ipfs://QmMetaFull");
      assert.deepEqual(pinnedMeta, {
        name: "Vintage Car",
        description: "Inspected lot with certificate.",
        image: "ipfs://Qm_car.jpg",
        certificate: "ipfs://Qm_cert.pdf",
        inspectionReport: "ipfs://Qm_report.webp",
      });
    });
  });

  it("does NOT pin metadata JSON if any file upload fails", async () => {
    let jsonPinned = false;
    const testApp = buildTestApp({
      pinFile: async (_buf, name) => {
        if (name === "cert.pdf") {
          throw new HttpError(502, "Failed to pin asset data to IPFS.");
        }
        return `Qm_${name}`;
      },
      pinJSON: async () => {
        jsonPinned = true;
        return "QmShouldNotHappen";
      },
    });

    await withServer(testApp, async (baseUrl) => {
      const form = new FormData();
      form.append("name", "Watch");
      form.append("description", "Nice watch");
      form.append(
        "image",
        new Blob([PNG_BUFFER], { type: "image/png" }),
        "watch.png"
      );
      form.append(
        "certificate",
        new Blob([PDF_BUFFER], { type: "application/pdf" }),
        "cert.pdf"
      );

      const res = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: form,
      });
      assert.equal(res.status, 502);
      assert.equal(jsonPinned, false);
    });
  });

  it("rejects oversized (>5 MB), unexpected, duplicate, and spoofed files with 400", async () => {
    const testApp = buildTestApp({
      pinFile: async () => "QmUnused",
      pinJSON: async () => "QmUnused",
    });

    await withServer(testApp, async (baseUrl) => {
      // 1. Oversized file (5 MB + 1 byte)
      const bigForm = new FormData();
      bigForm.append("name", "Big");
      bigForm.append("description", "Too big");
      const bigBuf = Buffer.concat([
        PNG_BUFFER,
        Buffer.alloc(MAX_FILE_SIZE_BYTES - PNG_BUFFER.length + 1),
      ]);
      bigForm.append(
        "image",
        new Blob([bigBuf], { type: "image/png" }),
        "big.png"
      );
      const bigRes = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: bigForm,
      });
      assert.equal(bigRes.status, 400);

      // 2. Unexpected field
      const extraForm = new FormData();
      extraForm.append("name", "Extra");
      extraForm.append("description", "Extra field");
      extraForm.append(
        "image",
        new Blob([PNG_BUFFER], { type: "image/png" }),
        "ok.png"
      );
      extraForm.append(
        "avatar",
        new Blob([PNG_BUFFER], { type: "image/png" }),
        "bad.png"
      );
      const extraRes = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: extraForm,
      });
      assert.equal(extraRes.status, 400);

      // 3. Duplicate image field
      const dupForm = new FormData();
      dupForm.append("name", "Dup");
      dupForm.append("description", "Two images");
      dupForm.append(
        "image",
        new Blob([PNG_BUFFER], { type: "image/png" }),
        "one.png"
      );
      dupForm.append(
        "image",
        new Blob([PNG_BUFFER], { type: "image/png" }),
        "two.png"
      );
      const dupRes = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: dupForm,
      });
      assert.equal(dupRes.status, 400);

      // 4. Spoofed file (text disguised as .png)
      const spoofForm = new FormData();
      spoofForm.append("name", "Spoof");
      spoofForm.append("description", "Fake PNG");
      spoofForm.append(
        "image",
        new Blob([TEXT_BUFFER], { type: "image/png" }),
        "fake.png"
      );
      const spoofRes = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: spoofForm,
      });
      assert.equal(spoofRes.status, 400);
    });
  });

  it("wires /api/v1/ipfs/upload and /api/v1/health on the main server app", async () => {
    await withServer(app, async (baseUrl) => {
      const healthRes = await fetch(`${baseUrl}/api/v1/health`);
      assert.equal(healthRes.status, 200);

      const badForm = new FormData();
      badForm.append("name", "No Image");
      badForm.append("description", "Missing image file");
      const uploadRes = await fetch(`${baseUrl}/api/v1/ipfs/upload`, {
        method: "POST",
        body: badForm,
      });
      assert.equal(uploadRes.status, 400);
    });
  });
});
