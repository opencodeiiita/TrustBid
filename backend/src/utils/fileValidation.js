import path from "node:path";

export const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_FILES_PER_REQUEST = 3;
export const MAX_NAME_LENGTH = 100;
export const MAX_DESCRIPTION_LENGTH = 2000;

export const ALLOWED_TEXT_FIELDS = Object.freeze(["name", "description"]);
export const ALLOWED_FILE_FIELDS = Object.freeze([
  "image",
  "certificate",
  "inspectionReport",
]);

const FIELD_ALLOWED_TYPES = Object.freeze({
  image: new Set(["jpeg", "png", "webp"]),
  certificate: new Set(["jpeg", "png", "webp", "pdf"]),
  inspectionReport: new Set(["jpeg", "png", "webp", "pdf"]),
});

const EXTENSION_TO_TYPE = Object.freeze({
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".png": "png",
  ".webp": "webp",
  ".pdf": "pdf",
});

const MIME_TO_TYPE = Object.freeze({
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
});

/**
 * Custom HTTP error class picked up by Express's centralized error handler.
 */
export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.status = statusCode;
  }
}

/**
 * Detect actual file type from magic bytes (file signature).
 * Returns "jpeg" | "png" | "webp" | "pdf" | null.
 *
 * @param {Buffer} buffer
 * @returns {string | null}
 */
export function detectFileType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return null;
  }

  // JPEG: FF D8 FF
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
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
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return "webp";
  }

  // PDF: %PDF-
  if (
    buffer.length >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return "pdf";
  }

  return null;
}

/**
 * Validate and normalize mandatory asset text fields (`name`, `description`).
 * Rejects unexpected fields, duplicate/array fields, empty/whitespace-only
 * values, and strings exceeding configured max lengths.
 *
 * @param {Record<string, unknown>} body
 * @returns {{ name: string, description: string }}
 */
export function validateAssetTextFields(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Invalid request body.");
  }

  const allowedSet = new Set(ALLOWED_TEXT_FIELDS);
  for (const key of Object.keys(body)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(400, `Unexpected text field: "${key}".`);
    }
  }

  const { name, description } = body;

  if (typeof name !== "string") {
    throw new HttpError(400, "Asset name is required and must be a single string.");
  }
  const trimmedName = name.trim();
  if (trimmedName.length === 0) {
    throw new HttpError(400, "Asset name cannot be empty.");
  }
  if (trimmedName.length > MAX_NAME_LENGTH) {
    throw new HttpError(
      400,
      `Asset name must not exceed ${MAX_NAME_LENGTH} characters.`
    );
  }

  if (typeof description !== "string") {
    throw new HttpError(
      400,
      "Asset description is required and must be a single string."
    );
  }
  const trimmedDescription = description.trim();
  if (trimmedDescription.length === 0) {
    throw new HttpError(400, "Asset description cannot be empty.");
  }
  if (trimmedDescription.length > MAX_DESCRIPTION_LENGTH) {
    throw new HttpError(
      400,
      `Asset description must not exceed ${MAX_DESCRIPTION_LENGTH} characters.`
    );
  }

  return { name: trimmedName, description: trimmedDescription };
}

/**
 * Validate a single uploaded file against size, allowed types for its field,
 * extension, MIME type, and actual magic-byte signature.
 *
 * @param {"image" | "certificate" | "inspectionReport"} fieldName
 * @param {{ originalname?: string, mimetype?: string, size?: number, buffer?: Buffer }} file
 */
export function validateSingleFile(fieldName, file) {
  const allowedTypes = FIELD_ALLOWED_TYPES[fieldName];
  if (!allowedTypes) {
    throw new HttpError(400, `Unexpected file field: "${fieldName}".`);
  }

  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new HttpError(400, `Uploaded file for "${fieldName}" cannot be empty.`);
  }

  if (file.size === 0) {
    throw new HttpError(400, `Uploaded file for "${fieldName}" cannot be empty.`);
  }

  if (file.buffer.length > MAX_FILE_SIZE_BYTES) {
    throw new HttpError(
      400,
      `File "${fieldName}" exceeds maximum allowed size of 5 MB.`
    );
  }

  const ext = path.extname(file.originalname || "").toLowerCase();
  const extType = EXTENSION_TO_TYPE[ext] || null;
  const mimeType = MIME_TO_TYPE[(file.mimetype || "").toLowerCase()] || null;
  const detectedType = detectFileType(file.buffer);

  if (!extType) {
    throw new HttpError(
      400,
      `Unsupported file extension "${ext || "none"}" for "${fieldName}".`
    );
  }

  if (!mimeType) {
    throw new HttpError(
      400,
      `Unsupported MIME type "${file.mimetype || "none"}" for "${fieldName}".`
    );
  }

  if (!detectedType) {
    throw new HttpError(
      400,
      `File signature for "${fieldName}" does not match any supported format.`
    );
  }

  if (extType !== mimeType || extType !== detectedType) {
    throw new HttpError(
      400,
      `File content for "${fieldName}" does not match its declared extension and MIME type.`
    );
  }

  if (!allowedTypes.has(detectedType)) {
    const allowedList = [...allowedTypes].join(", ").toUpperCase();
    throw new HttpError(
      400,
      `File type "${detectedType.toUpperCase()}" is not allowed for "${fieldName}". Allowed: ${allowedList}.`
    );
  }
}

/**
 * Validate the `req.files` map produced by `multer.fields(...)`.
 * Ensures `image` is present, no unexpected/duplicate fields exist,
 * total file count <= 3, and every supplied file passes signature validation.
 *
 * @param {Record<string, Array<object>> | undefined} files
 * @returns {{ image: object, certificate: object | null, inspectionReport: object | null }}
 */
export function validateUploadedFiles(files) {
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new HttpError(400, 'Asset photo ("image") is required.');
  }

  const allowedSet = new Set(ALLOWED_FILE_FIELDS);
  let totalFiles = 0;

  for (const fieldName of Object.keys(files)) {
    if (!allowedSet.has(fieldName)) {
      throw new HttpError(400, `Unexpected file field: "${fieldName}".`);
    }

    const fieldFiles = files[fieldName];
    if (!Array.isArray(fieldFiles)) {
      throw new HttpError(400, `Invalid upload structure for "${fieldName}".`);
    }
    if (fieldFiles.length > 1) {
      throw new HttpError(
        400,
        `Only one file is allowed for "${fieldName}".`
      );
    }

    totalFiles += fieldFiles.length;
  }

  if (totalFiles > MAX_FILES_PER_REQUEST) {
    throw new HttpError(
      400,
      `Maximum of ${MAX_FILES_PER_REQUEST} files allowed per request.`
    );
  }

  const image = files.image?.[0] || null;
  if (!image) {
    throw new HttpError(400, 'Asset photo ("image") is required.');
  }

  const certificate = files.certificate?.[0] || null;
  const inspectionReport = files.inspectionReport?.[0] || null;

  validateSingleFile("image", image);
  if (certificate) {
    validateSingleFile("certificate", certificate);
  }
  if (inspectionReport) {
    validateSingleFile("inspectionReport", inspectionReport);
  }

  return { image, certificate, inspectionReport };
}
