import path from "node:path";

const MAX_NAME_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 2000;

const FIELD_ALLOWED_FORMATS = {
  image: new Set(["jpeg", "png", "webp"]),
  certificate: new Set(["jpeg", "png", "webp", "pdf"]),
  inspectionReport: new Set(["jpeg", "png", "webp", "pdf"]),
};

const MIME_TO_FORMAT = {
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

const EXT_TO_FORMAT = {
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".png": "png",
  ".webp": "webp",
  ".pdf": "pdf",
};

/**
 * Client-facing 400 validation error.
 */
export class ValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "ValidationError";
    this.statusCode = statusCode;
  }
}

/**
 * Detects actual file format from magic bytes rather than trusting MIME/extension.
 */
export function detectFileSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "png";
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }

  // PDF: %PDF-
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "pdf";
  }

  return null;
}

/**
 * Validates multipart text inputs (name and description) without silent truncation.
 */
export function validateTextInputs(body = {}) {
  if (typeof body.name !== "string") {
    throw new ValidationError("Asset name is required and must be a string");
  }
  const name = body.name.trim();
  if (name.length === 0) {
    throw new ValidationError("Asset name cannot be empty");
  }
  if (name.length > MAX_NAME_LENGTH) {
    throw new ValidationError(`Asset name cannot exceed ${MAX_NAME_LENGTH} characters`);
  }

  if (typeof body.description !== "string") {
    throw new ValidationError("Asset description is required and must be a string");
  }
  const description = body.description.trim();
  if (description.length === 0) {
    throw new ValidationError("Asset description cannot be empty");
  }
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new ValidationError(`Asset description cannot exceed ${MAX_DESCRIPTION_LENGTH} characters`);
  }

  return { name, description };
}

/**
 * Validates an uploaded Multer file against field restrictions, magic bytes,
 * MIME type, and file extension consistency.
 */
export function validateUploadedFile(file, fieldName) {
  const allowedFormats = FIELD_ALLOWED_FORMATS[fieldName];
  if (!allowedFormats) {
    throw new ValidationError(`Unexpected upload field: ${fieldName}`);
  }

  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new ValidationError(`Uploaded file for '${fieldName}' cannot be empty`);
  }

  const detected = detectFileSignature(file.buffer);
  if (!detected) {
    throw new ValidationError(`Unsupported or invalid file signature for '${fieldName}'`);
  }

  if (!allowedFormats.has(detected)) {
    throw new ValidationError(
      `File type '${detected}' is not allowed for field '${fieldName}'`
    );
  }

  const mimeFormat = MIME_TO_FORMAT[(file.mimetype || "").toLowerCase()];
  if (!mimeFormat || mimeFormat !== detected) {
    throw new ValidationError(
      `MIME type mismatch for '${fieldName}': declared '${file.mimetype || "unknown"}' does not match file signature`
    );
  }

  const ext = path.extname(file.originalname || "").toLowerCase();
  const extFormat = EXT_TO_FORMAT[ext];
  if (!extFormat || extFormat !== detected) {
    throw new ValidationError(
      `File extension mismatch for '${fieldName}': '${ext || "none"}' does not match file signature`
    );
  }

  return detected;
}
