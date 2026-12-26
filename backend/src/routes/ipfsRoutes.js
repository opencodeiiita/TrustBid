import express from "express";
import multer from "multer";
import { uploadAssetBundle } from "../controllers/ipfsController.js";
import {
  MAX_FILES_COUNT,
  MAX_FILE_SIZE_BYTES,
  ValidationError,
} from "../utils/fileValidation.js";

const MULTER_ERROR_MESSAGES = {
  LIMIT_FILE_SIZE: "Each uploaded file must not exceed 5 MB",
  LIMIT_FILE_COUNT: `A maximum of ${MAX_FILES_COUNT} files can be uploaded per request`,
  LIMIT_FIELD_VALUE: "A form text field exceeds the maximum allowed size",
  LIMIT_FIELD_COUNT: "Too many form fields in request",
};

/**
 * Create the IPFS upload router, allowing an optional custom upload controller.
 */
export function createIpfsRouter(controller = uploadAssetBundle) {
  const router = express.Router();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_FILE_SIZE_BYTES,
      files: MAX_FILES_COUNT,
      fieldSize: 64 * 1024,
      fields: 10,
    },
  });

  const uploadFields = upload.fields([
    { name: "image", maxCount: 1 },
    { name: "certificate", maxCount: 1 },
    { name: "inspectionReport", maxCount: 1 },
  ]);

  function parseMultipartUpload(req, res, next) {
    if (!req.is("multipart/form-data")) {
      return next(
        new ValidationError("Request Content-Type must be multipart/form-data")
      );
    }

    uploadFields(req, res, (err) => {
      if (!err) {
        return next();
      }

      if (err instanceof multer.MulterError) {
        const message =
          err.code === "LIMIT_UNEXPECTED_FILE"
            ? err.field
              ? `Unexpected or duplicate file field: ${err.field}`
              : "Unexpected or duplicate file field"
            : MULTER_ERROR_MESSAGES[err.code] || err.message;
        return next(new ValidationError(message, 400));
      }

      if (!err.statusCode && !err.status) {
        err.statusCode = 400;
      }
      return next(err);
    });
  }

  // Pin asset image, optional documents, and ERC-721 metadata JSON
  router.post("/upload", parseMultipartUpload, controller);

  return router;
}

export default createIpfsRouter();
