import { validateAssetUploadRequest } from "../utils/fileValidation.js";
import {
  pinFileToIPFS as defaultPinFileToIPFS,
  pinJSONToIPFS as defaultPinJSONToIPFS,
} from "../utils/pinata.js";

/**
 * Create an Express handler for uploading asset files and ERC-721 metadata to IPFS.
 * Allows dependency injection for unit testing without network calls.
 */
export function createUploadAssetBundle({
  pinFileToIPFS = defaultPinFileToIPFS,
  pinJSONToIPFS = defaultPinJSONToIPFS,
} = {}) {
  return async function uploadAssetBundle(req, res, next) {
    try {
      const { name, description, image, certificate, inspectionReport } =
        validateAssetUploadRequest(req);

      const [imageCID, certificateCID, inspectionReportCID] = await Promise.all([
        pinFileToIPFS(image.buffer, image.fileName, {
          contentType: image.contentType,
        }),
        certificate
          ? pinFileToIPFS(certificate.buffer, certificate.fileName, {
              contentType: certificate.contentType,
            })
          : Promise.resolve(null),
        inspectionReport
          ? pinFileToIPFS(inspectionReport.buffer, inspectionReport.fileName, {
              contentType: inspectionReport.contentType,
            })
          : Promise.resolve(null),
      ]);

      const metadata = {
        name,
        description,
        image: `ipfs://${imageCID}`,
        certificate: certificateCID ? `ipfs://${certificateCID}` : null,
        inspectionReport: inspectionReportCID
          ? `ipfs://${inspectionReportCID}`
          : null,
      };

      const metadataCID = await pinJSONToIPFS(metadata);

      return res.status(200).json({
        status: "success",
        metadataCID,
        metadataURI: `ipfs://${metadataCID}`,
      });
    } catch (error) {
      return next(error);
    }
  };
}

export const uploadAssetBundle = createUploadAssetBundle();
