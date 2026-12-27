import { pinFileToIPFS, pinJSONToIPFS, unpinFromIPFS } from "../utils/pinata.js";
import {
  ValidationError,
  validateTextInputs,
  validateUploadedFile,
} from "../utils/fileValidator.js";

/**
 * Upload image (required) + optional certificate & inspectionReport to Pinata,
 * then pin standard ERC-721 metadata JSON and return metadataCID + metadataURI.
 */
export async function uploadAssetBundle(req, res, next) {
  const pinnedCids = [];

  try {
    // 1–2. Validate required text fields (name, description)
    const { name, description } = validateTextInputs(req.body);

    // 3. Verify mandatory image exists
    const files = req.files || {};
    const imageFile = files.image?.[0];
    if (!imageFile) {
      throw new ValidationError("Asset image file ('image') is required", 400);
    }

    const certificateFile = files.certificate?.[0] || null;
    const inspectionReportFile = files.inspectionReport?.[0] || null;

    // 4–5. Validate all supplied files & magic-byte signatures before any upload
    validateUploadedFile(imageFile, "image");
    if (certificateFile) {
      validateUploadedFile(certificateFile, "certificate");
    }
    if (inspectionReportFile) {
      validateUploadedFile(inspectionReportFile, "inspectionReport");
    }

    // 6–9. Upload files sequentially in deterministic order
    const imageCid = await pinFileToIPFS(imageFile.buffer, imageFile.originalname);
    pinnedCids.push(imageCid);

    let certificateCid = null;
    if (certificateFile) {
      certificateCid = await pinFileToIPFS(
        certificateFile.buffer,
        certificateFile.originalname
      );
      pinnedCids.push(certificateCid);
    }

    let inspectionReportCid = null;
    if (inspectionReportFile) {
      inspectionReportCid = await pinFileToIPFS(
        inspectionReportFile.buffer,
        inspectionReportFile.originalname
      );
      pinnedCids.push(inspectionReportCid);
    }

    // 10. Construct ERC-721 metadata JSON using ipfs:// URIs only
    const metadata = {
      name,
      description,
      image: `ipfs://${imageCid}`,
      certificate: certificateCid ? `ipfs://${certificateCid}` : null,
      inspectionReport: inspectionReportCid ? `ipfs://${inspectionReportCid}` : null,
    };

    // 11–12. Pin metadata JSON and validate CID
    const metadataCID = await pinJSONToIPFS(metadata);

    // 13. Return success response
    return res.status(200).json({
      status: "success",
      metadataCID,
      metadataURI: `ipfs://${metadataCID}`,
    });
  } catch (error) {
    // Best-effort compensating cleanup for any files already pinned before failure
    if (pinnedCids.length > 0) {
      await Promise.allSettled(pinnedCids.map((cid) => unpinFromIPFS(cid)));
    }
    return next(error);
  }
}
