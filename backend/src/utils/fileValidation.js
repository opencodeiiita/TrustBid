import path from "node:path";

export const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;
export const MAX_FILES_COUNT = 3;
export const MAX_NAME_LENGTH = 100;
export const MAX_DESCRIPTION_LENGTH = 2000;

export const ALLOWED_IMAGE_KINDS = ["jpeg", "png", "webp"];
export const ALLOWED_DOCUMENT_KINDS = ["jpeg", "png", "webp", "pdf"];

const FILE_TYPE_RULES = {
  jpeg: {
    label: "JPEG",
    extensions: [".jpg", ".jpeg"],
    mimeTypes: ["image/jpeg", "image/jpg"],
  },
  png: {
    label: "PNG",
    extensions: [".png"],
    mimeTypes: ["image/png"],
  },
  webp: {
    label: "WebP",
    extensions: [".webp"],
    mimeTypes: ["image/webp"],
  },
  pdf: {
    label: "PDF",
    extensions: [".pdf"],
    mimeTypes: ["application/pdf"],
  },
};

/**
 * Error raised when request fields or uploaded files fail validation.
 */
export class ValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "ValidationError";
    this.statusCode = statusCode;
  }
}

/**
 * Inspect buffer magic bytes to identify JPEG, PNG, WebP, or PDF files.
 * @param {Buffer} buffer
 * @returns {"jpeg" | "png" | "webp" | "pdf" | null}
 */
export function detectFileSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return null;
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

  // JPEG: FF D8 FF
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return "jpeg";
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }

  // PDF: %PDF-
  if (buffer.length >= 5 && buffer.toString("ascii", 0, 5) === "%PDF-") {
    return "pdf";
  }

  return null;
}

function validateTextField(rawValue, fieldName, maxLength) {
  if (typeof rawValue !== "string") {
    throw new ValidationError(
      `${fieldName} is required and must be a single text value`
    );
  }

  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new ValidationError(`${fieldName} cannot be empty`);
  }

  if (trimmed.length > maxLength) {
    throw new ValidationError(
      `${fieldName} cannot exceed ${maxLength} characters`
    );
  }

  return trimmed;
}

function validateFileEntry(fieldName, file, allowedKinds) {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    throw new ValidationError(`Uploaded file for ${fieldName} is invalid`);
  }

  const actualSize = file.buffer.length;
  if (actualSize === 0 || file.size === 0) {
    throw new ValidationError(`File ${fieldName} cannot be empty (0 bytes)`);
  }

  if (actualSize > MAX_FILE_SIZE_BYTES || file.size > MAX_FILE_SIZE_BYTES) {
    throw new ValidationError(`File ${fieldName} exceeds the 5 MB size limit`);
  }

  const detectedKind = detectFileSignature(file.buffer);
  if (!detectedKind || !allowedKinds.includes(detectedKind)) {
    const allowedLabels = allowedKinds
      .map((kind) => FILE_TYPE_RULES[kind].label)
      .join(", ");
    throw new ValidationError(
      `Invalid file content for ${fieldName}. Allowed types: ${allowedLabels}`
    );
  }

  const rule = FILE_TYPE_RULES[detectedKind];
  const declaredMime = String(file.mimetype || "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (!rule.mimeTypes.includes(declaredMime)) {
    throw new ValidationError(
      `MIME type mismatch for ${fieldName}: file content is ${rule.label} but received ${declaredMime || "unknown"}`
    );
  }

  const baseName = path.basename(
    String(file.originalname || "").replaceAll("\\", "/")
  );
  const ext = path.extname(baseName).toLowerCase();
  if (!ext || !rule.extensions.includes(ext)) {
    throw new ValidationError(
      `File extension mismatch for ${fieldName}: expected ${rule.extensions.join(" or ")} for ${rule.label}`
    );
  }

  return {
    buffer: file.buffer,
    fileName: baseName,
    contentType: declaredMime,
  };
}

/**
 * Validate multipart text inputs and uploaded asset files before pinning.
 * @param {import("express").Request} req
 */
export function validateAssetUploadRequest(req) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const name = validateTextField(body.name, "name", MAX_NAME_LENGTH);
  const description = validateTextField(
    body.description,
    "description",
    MAX_DESCRIPTION_LENGTH
  );

  const files = req.files && typeof req.files === "object" ? req.files : {};
  const allowedFields = new Set(["image", "certificate", "inspectionReport"]);
  for (const fileField of allowedFields) {
    if (
      Array.isArray(body[fileField]) ||
      (typeof body[fileField] === "string" && body[fileField].trim() !== "")
    ) {
      throw new ValidationError(`${fileField} must be uploaded as a file`);
    }
  }
  const fileEntries = Object.entries(files);

  let totalFiles = 0;
  for (const [fieldName, entries] of fileEntries) {
    if (!allowedFields.has(fieldName)) {
      throw new ValidationError(`Unexpected file field: ${fieldName}`);
    }
    if (!Array.isArray(entries)) {
      throw new ValidationError(`Invalid upload structure for ${fieldName}`);
    }
    if (entries.length > 1) {
      throw new ValidationError(
        `Only one file may be uploaded for ${fieldName}`
      );
    }
    totalFiles += entries.length;
  }

  if (totalFiles > MAX_FILES_COUNT) {
    throw new ValidationError(
      `Cannot upload more than ${MAX_FILES_COUNT} files per request`
    );
  }

  const imageEntry = files.image?.[0];
  if (!imageEntry) {
    throw new ValidationError("Asset image is required");
  }

  const image = validateFileEntry("image", imageEntry, ALLOWED_IMAGE_KINDS);
  const certificate = files.certificate?.[0]
    ? validateFileEntry(
        "certificate",
        files.certificate[0],
        ALLOWED_DOCUMENT_KINDS
      )
    : null;
  const inspectionReport = files.inspectionReport?.[0]
    ? validateFileEntry(
        "inspectionReport",
        files.inspectionReport[0],
        ALLOWED_DOCUMENT_KINDS
      )
    : null;

  return {
    name,
    description,
    image,
    certificate,
    inspectionReport,
  };
}
