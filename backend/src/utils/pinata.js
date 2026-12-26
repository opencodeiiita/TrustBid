import axios from "axios";
import FormData from "form-data";

const PINATA_PIN_FILE_URL = "https://api.pinata.cloud/pinning/pinFileToIPFS";
const PINATA_PIN_JSON_URL = "https://api.pinata.cloud/pinning/pinJSONToIPFS";
const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Error raised when communicating with Pinata fails.
 */
export class PinataError extends Error {
  constructor(message, statusCode = 502, code = "PINATA_ERROR") {
    super(message);
    this.name = "PinataError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function getTimeoutMs(overrideMs) {
  const candidate = overrideMs ?? Number(process.env.PINATA_TIMEOUT_MS);
  if (Number.isFinite(candidate) && candidate > 0) {
    return candidate;
  }
  return DEFAULT_TIMEOUT_MS;
}

function resolveJwt(overrideJwt) {
  const raw = (overrideJwt ?? process.env.PINATA_JWT ?? "").trim();
  const token = raw.replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    throw new PinataError(
      "Pinata service is not configured",
      500,
      "PINATA_NOT_CONFIGURED"
    );
  }
  return token;
}

function scrubSecrets(text, jwt) {
  let clean = String(text || "");
  if (jwt) {
    clean = clean.replaceAll(jwt, "[REDACTED]");
  }
  return clean.replace(/Bearer\s+[A-Za-z0-9\-_.]+/gi, "Bearer [REDACTED]");
}

function extractIpfsHash(data) {
  if (data && typeof data.IpfsHash === "string" && data.IpfsHash.trim()) {
    return data.IpfsHash.trim();
  }
  throw new PinataError(
    "Pinata returned an invalid response without a CID",
    502,
    "PINATA_INVALID_RESPONSE"
  );
}

function extractUpstreamReason(data) {
  if (!data || typeof data !== "object") {
    return "";
  }
  if (typeof data.error === "string") {
    return data.error.trim();
  }
  if (data.error && typeof data.error === "object") {
    const details = data.error.details || data.error.reason || "";
    return typeof details === "string" ? details.trim() : "";
  }
  if (typeof data.message === "string") {
    return data.message.trim();
  }
  return "";
}

function toPinataError(error, jwt = "") {
  if (error instanceof PinataError) {
    return error;
  }

  const errorCode = error?.code || "";
  if (
    errorCode === "ECONNABORTED" ||
    errorCode === "ETIMEDOUT" ||
    errorCode === "ERR_CANCELED" ||
    error?.name === "CanceledError" ||
    /timeout/i.test(error?.message || "")
  ) {
    return new PinataError("Pinata request timed out", 504, "PINATA_TIMEOUT");
  }

  if (error?.response) {
    const { status, data } = error.response;
    if (status === 401 || status === 403) {
      return new PinataError(
        "Pinata authentication failed",
        502,
        "PINATA_AUTH_FAILED"
      );
    }

    const reason = scrubSecrets(extractUpstreamReason(data), jwt);
    const detail = reason ? `: ${reason}` : ` (HTTP ${status})`;
    return new PinataError(
      `Pinata upload failed${detail}`,
      502,
      "PINATA_UPSTREAM_ERROR"
    );
  }

  return new PinataError(
    "Unable to reach Pinata IPFS service",
    502,
    "PINATA_NETWORK_ERROR"
  );
}

/**
 * Pin a file buffer to IPFS via Pinata.
 * @param {Buffer} buffer
 * @param {string} fileName
 * @param {{ httpClient?: typeof axios, jwt?: string, timeoutMs?: number, contentType?: string }} [options]
 * @returns {Promise<string>} IPFS CID
 */
export async function pinFileToIPFS(buffer, fileName, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new PinataError(
      "Cannot pin an empty or invalid file buffer",
      400,
      "INVALID_PIN_INPUT"
    );
  }

  const safeName = typeof fileName === "string" ? fileName.trim() : "";
  if (!safeName) {
    throw new PinataError(
      "A valid file name is required for IPFS pinning",
      400,
      "INVALID_PIN_INPUT"
    );
  }

  const jwt = resolveJwt(options.jwt);
  const httpClient = options.httpClient || axios;
  const timeout = getTimeoutMs(options.timeoutMs);

  const formData = new FormData();
  formData.append("file", buffer, {
    filename: safeName,
    contentType: options.contentType || "application/octet-stream",
  });

  try {
    const response = await httpClient.post(PINATA_PIN_FILE_URL, formData, {
      headers: {
        ...formData.getHeaders(),
        Authorization: `Bearer ${jwt}`,
      },
      timeout,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });
    return extractIpfsHash(response?.data);
  } catch (error) {
    throw toPinataError(error, jwt);
  }
}

/**
 * Pin a JSON payload to IPFS via Pinata.
 * @param {Record<string, unknown>} jsonBody
 * @param {{ httpClient?: typeof axios, jwt?: string, timeoutMs?: number }} [options]
 * @returns {Promise<string>} IPFS CID
 */
export async function pinJSONToIPFS(jsonBody, options = {}) {
  if (!jsonBody || typeof jsonBody !== "object" || Array.isArray(jsonBody)) {
    throw new PinataError(
      "Metadata payload must be a JSON object",
      400,
      "INVALID_PIN_INPUT"
    );
  }

  const jwt = resolveJwt(options.jwt);
  const httpClient = options.httpClient || axios;
  const timeout = getTimeoutMs(options.timeoutMs);

  try {
    const response = await httpClient.post(PINATA_PIN_JSON_URL, jsonBody, {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt}`,
      },
      timeout,
    });
    return extractIpfsHash(response?.data);
  } catch (error) {
    throw toPinataError(error, jwt);
  }
}
