import { Router } from "express";
import multer from "multer";
import { uploadAssetBundle } from "../controllers/ipfsController.js";
import { ValidationError } from "../utils/fileValidator.js";

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB per file

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 3,
    fields: 10,
    parts: 15,
    fieldSize: 16 * 1024,
  },
});

const assetUploadMiddleware = upload.fields([
  { name: "image", maxCount: 1 },
  { name: "certificate", maxCount: 1 },
  { name: "inspectionReport", maxCount: 1 },
]);

function mapMulterError(err) {
  if (err instanceof multer.MulterError) {
    switch (err.code) {
      case "LIMIT_FILE_SIZE":
        return new ValidationError("File size exceeds the 5 MB limit", 400);
      case "LIMIT_FILE_COUNT":
        return new ValidationError("Maximum of 3 files allowed per upload", 400);
      case "LIMIT_UNEXPECTED_FILE":
        return new ValidationError(
          `Unexpected or duplicate file field: '${err.field || "unknown"}'`,
          400
        );
      default:
        return new ValidationError(`Invalid multipart upload: ${err.message}`, 400);
    }
  }
  return new ValidationError("Malformed multipart form-data request", 400);
}

function handleAssetUpload(req, res, next) {
  assetUploadMiddleware(req, res, (err) => {
    if (err) {
      return next(mapMulterError(err));
    }
    return next();
  });
}

// POST /api/v1/ipfs/upload — Pin asset image, optional docs, and ERC-721 metadata JSON
router.post("/upload", handleAssetUpload, uploadAssetBundle);

export default router;
