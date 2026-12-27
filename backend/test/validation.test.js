import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ValidationError,
  validateTextInputs,
  validateUploadedFile,
  detectFileSignature,
} from "../src/utils/fileValidator.js";

// Minimal valid magic-byte buffers
export const PNG_BUF = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
export const JPEG_BUF = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
export const WEBP_BUF = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
export const PDF_BUF = Buffer.from("%PDF-1.4\n%Test dummy document\n%%EOF", "ascii");

function makeFile(buffer, originalname, mimetype) {
  return { buffer, originalname, mimetype, size: buffer.length };
}

describe("Input Text Validation", () => {
  it("1. accepts and trims valid asset name", () => {
    const out = validateTextInputs({ name: "  Rolex 1968  ", description: "Vintage watch" });
    assert.equal(out.name, "Rolex 1968");
  });

  it("2. rejects whitespace-only name", () => {
    assert.throws(
      () => validateTextInputs({ name: "   \t\n ", description: "Valid" }),
      (err) => err instanceof ValidationError && err.statusCode === 400
    );
  });

  it("3. rejects missing name", () => {
    assert.throws(
      () => validateTextInputs({ description: "Valid" }),
      (err) => err instanceof ValidationError && err.statusCode === 400
    );
  });

  it("4. rejects name longer than 100 characters", () => {
    assert.throws(
      () => validateTextInputs({ name: "A".repeat(101), description: "Valid" }),
      (err) => err instanceof ValidationError && err.statusCode === 400
    );
  });

  it("5. accepts and trims valid description", () => {
    const out = validateTextInputs({ name: "Watch", description: "  Clean dial  " });
    assert.equal(out.description, "Clean dial");
  });

  it("6. rejects whitespace-only description", () => {
    assert.throws(
      () => validateTextInputs({ name: "Watch", description: "   " }),
      (err) => err instanceof ValidationError && err.statusCode === 400
    );
  });

  it("7. rejects missing description", () => {
    assert.throws(
      () => validateTextInputs({ name: "Watch" }),
      (err) => err instanceof ValidationError && err.statusCode === 400
    );
  });

  it("8. rejects description longer than 2000 characters", () => {
    assert.throws(
      () => validateTextInputs({ name: "Watch", description: "B".repeat(2001) }),
      (err) => err instanceof ValidationError && err.statusCode === 400
    );
  });
});

describe("File Signature & Consistency Validation", () => {
  it("accepts valid JPEG, PNG, WebP for image and PDF for certificate/inspectionReport", () => {
    assert.equal(validateUploadedFile(makeFile(JPEG_BUF, "a.jpg", "image/jpeg"), "image"), "jpeg");
    assert.equal(validateUploadedFile(makeFile(PNG_BUF, "a.png", "image/png"), "image"), "png");
    assert.equal(validateUploadedFile(makeFile(WEBP_BUF, "a.webp", "image/webp"), "image"), "webp");
    assert.equal(
      validateUploadedFile(makeFile(PDF_BUF, "cert.pdf", "application/pdf"), "certificate"),
      "pdf"
    );
    assert.equal(
      validateUploadedFile(makeFile(PDF_BUF, "insp.pdf", "application/pdf"), "inspectionReport"),
      "pdf"
    );
  });

  it("rejects empty buffers for image, certificate, and inspectionReport", () => {
    for (const field of ["image", "certificate", "inspectionReport"]) {
      assert.throws(
        () => validateUploadedFile(makeFile(Buffer.alloc(0), "a.png", "image/png"), field),
        ValidationError
      );
    }
  });

  it("rejects invalid magic bytes", () => {
    const exe = Buffer.from("MZ\x90\x00This is an executable");
    assert.equal(detectFileSignature(exe), null);
    assert.throws(
      () => validateUploadedFile(makeFile(exe, "fake.png", "image/png"), "image"),
      ValidationError
    );
  });

  it("rejects MIME spoofing and extension spoofing", () => {
    // Plain text spoofed as PNG
    assert.throws(
      () =>
        validateUploadedFile(
          makeFile(Buffer.from("plain text"), "photo.png", "image/png"),
          "image"
        ),
      ValidationError
    );
    // JPEG bytes with .png extension
    assert.throws(
      () => validateUploadedFile(makeFile(JPEG_BUF, "photo.png", "image/jpeg"), "image"),
      ValidationError
    );
    // JPEG bytes with image/png MIME type
    assert.throws(
      () => validateUploadedFile(makeFile(JPEG_BUF, "photo.jpg", "image/png"), "image"),
      ValidationError
    );
  });

  it("rejects PDF uploaded as asset image", () => {
    assert.throws(
      () => validateUploadedFile(makeFile(PDF_BUF, "doc.pdf", "application/pdf"), "image"),
      ValidationError
    );
  });
});
