import express from "express";
import multer from "multer";
import {
  createIpfsController,
  uploadAssetBundle as defaultUploadAssetBundle,
} from "../controllers/ipfsController.js";
import {
  MAX_FILE_SIZE_BYTES,
  MAX_FILES_PER_REQUEST,
} from "../utils/fileValidation.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: MAX_FILES_PER_REQUEST,
  },
});

const uploadFields = upload.fields([
  { name: "image", maxCount: 1 },
  { name: "certificate", maxCount: 1 },
  { name: "inspectionReport", maxCount: 1 },
]);

/**
 * Create an Express router for IPFS uploads. Supports injecting mock upload
 * dependencies for integration tests.
 */
export function createIpfsRouter(deps) {
  const router = express.Router();
  const handler = deps
    ? createIpfsController(deps).uploadAssetBundle
    : defaultUploadAssetBundle;

  router.post("/upload", uploadFields, handler);

  return router;
}

export default createIpfsRouter();
