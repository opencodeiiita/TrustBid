import path from "node:path";
import axios from "axios";
import FormData from "form-data";
import { HttpError } from "./fileValidation.js";

const PINATA_BASE_URL = "https://api.pinata.cloud/pinning";
const DEFAULT_TIMEOUT_MS = 15000;

function getPinataJwt() {
  const jwt = process.env.PINATA_JWT?.trim();
  if (!jwt) {
    throw new HttpError(
      503,
      "IPFS upload service is not configured (missing PINATA_JWT)."
    );
  }
  return jwt;
}

function getTimeoutMs(override) {
  if (typeof override === "number" && override > 0) {
    return override;
  }
  const envTimeout = Number(process.env.PINATA_TIMEOUT_MS);
  return Number.isFinite(envTimeout) && envTimeout > 0
    ? envTimeout
    : DEFAULT_TIMEOUT_MS;
}

/**
 * Strip directory paths and unsafe control characters from an uploaded filename.
 *
 * @param {string} fileName
 * @returns {string}
 */
export function sanitizeFileName(fileName) {
  const base = path.basename(String(fileName || "asset"));
  const cleaned = base.replace(/[^\w.\- ]+/g, "_").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 128) : "asset";
}

/**
 * Map Pinata / Axios failures into safe HttpError instances without leaking
 * credentials, tokens, or raw upstream headers.
 *
 * @param {unknown} error
 * @returns {HttpError}
 */
export function mapPinataError(error) {
  if (error instanceof HttpError) {
    return error;
  }

  if (
    error?.code === "ECONNABORTED" ||
    error?.code === "ETIMEDOUT" ||
    error?.message?.toLowerCase().includes("timeout")
  ) {
    return new HttpError(504, "Pinata IPFS request timed out.");
  }

  const upstreamStatus = error?.response?.status;
  if (upstreamStatus === 401 || upstreamStatus === 403) {
    return new HttpError(502, "Pinata authentication failed.");
  }
  if (upstreamStatus === 429) {
    return new HttpError(503, "Pinata rate limit exceeded. Please try again.");
  }

  return new HttpError(502, "Failed to pin asset data to IPFS.");
}

/**
 * Pin a file Buffer to Pinata IPFS using PINATA_JWT authentication.
 *
 * @param {Buffer} buffer
 * @param {string} fileName
 * @param {{ httpClient?: typeof axios, timeoutMs?: number }} [options]
 * @returns {Promise<string>} IPFS CID (IpfsHash)
 */
export async function pinFileToIPFS(buffer, fileName, options = {}) {
  const jwt = getPinataJwt();

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new HttpError(400, "Cannot pin an empty file buffer.");
  }

  const safeName = sanitizeFileName(fileName);
  const formData = new FormData();
  formData.append("file", buffer, { filename: safeName });
  formData.append("pinataMetadata", JSON.stringify({ name: safeName }));

  const httpClient = options.httpClient || axios;

  try {
    const response = await httpClient.post(
      `${PINATA_BASE_URL}/pinFileToIPFS`,
      formData,
      {
        headers: {
          ...formData.getHeaders(),
          Authorization: `Bearer ${jwt}`,
        },
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        timeout: getTimeoutMs(options.timeoutMs),
      }
    );

    const cid = response?.data?.IpfsHash;
    if (typeof cid !== "string" || cid.trim().length === 0) {
      throw new HttpError(502, "Pinata response did not include a valid CID.");
    }

    return cid.trim();
  } catch (error) {
    throw mapPinataError(error);
  }
}

/**
 * Pin a JSON metadata object to Pinata IPFS using PINATA_JWT authentication.
 *
 * @param {Record<string, unknown>} jsonBody
 * @param {{ httpClient?: typeof axios, timeoutMs?: number }} [options]
 * @returns {Promise<string>} IPFS CID (IpfsHash)
 */
export async function pinJSONToIPFS(jsonBody, options = {}) {
  const jwt = getPinataJwt();

  if (!jsonBody || typeof jsonBody !== "object" || Array.isArray(jsonBody)) {
    throw new HttpError(400, "Metadata JSON must be a non-null object.");
  }

  const httpClient = options.httpClient || axios;

  try {
    const response = await httpClient.post(
      `${PINATA_BASE_URL}/pinJSONToIPFS`,
      {
        pinataMetadata: {
          name:
            typeof jsonBody.name === "string" && jsonBody.name.trim()
              ? `${sanitizeFileName(jsonBody.name)}-metadata.json`
              : "trustbid-asset-metadata.json",
        },
        pinataContent: jsonBody,
      },
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
        },
        timeout: getTimeoutMs(options.timeoutMs),
      }
    );

    const cid = response?.data?.IpfsHash;
    if (typeof cid !== "string" || cid.trim().length === 0) {
      throw new HttpError(502, "Pinata response did not include a valid CID.");
    }

    return cid.trim();
  } catch (error) {
    throw mapPinataError(error);
  }
}
