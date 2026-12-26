import {
  pinFileToIPFS as defaultPinFileToIPFS,
  pinJSONToIPFS as defaultPinJSONToIPFS,
} from "../utils/pinata.js";
import {
  validateAssetTextFields,
  validateUploadedFiles,
} from "../utils/fileValidation.js";

/**
 * Factory for the IPFS upload controller to allow clean unit testing with
 * injected Pinata upload functions.
 *
 * @param {{ pinFile?: typeof defaultPinFileToIPFS, pinJSON?: typeof defaultPinJSONToIPFS }} [deps]
 */
export function createIpfsController({
  pinFile = defaultPinFileToIPFS,
  pinJSON = defaultPinJSONToIPFS,
} = {}) {
  /**
   * Validate asset fields and files, pin all supplied files to IPFS,
   * construct ERC-721 metadata JSON, pin metadata JSON, and return CID + URI.
   */
  async function uploadAssetBundle(req, res, next) {
    try {
      const { name, description } = validateAssetTextFields(req.body);
      const { image, certificate, inspectionReport } = validateUploadedFiles(
        req.files
      );

      // Pin all supplied files first; metadata JSON is only pinned if every file succeeds.
      const [imageCID, certificateCID, inspectionReportCID] = await Promise.all([
        pinFile(image.buffer, image.originalname),
        certificate
          ? pinFile(certificate.buffer, certificate.originalname)
          : Promise.resolve(null),
        inspectionReport
          ? pinFile(inspectionReport.buffer, inspectionReport.originalname)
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

      const metadataCID = await pinJSON(metadata);

      return res.status(201).json({
        status: "success",
        metadataCID,
        metadataURI: `ipfs://${metadataCID}`,
      });
    } catch (error) {
      return next(error);
    }
  }

  return { uploadAssetBundle };
}

export const { uploadAssetBundle } = createIpfsController();
