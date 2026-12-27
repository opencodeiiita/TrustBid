const PINATA_FILE_URL = "https://api.pinata.cloud/pinning/pinFileToIPFS";
const PINATA_JSON_URL = "https://api.pinata.cloud/pinning/pinJSONToIPFS";
const PINATA_UNPIN_URL = "https://api.pinata.cloud/pinning/unpin";
const DEFAULT_TIMEOUT_MS = 15_000;

const CID_PATTERN = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,}|z[1-9A-HJ-NP-Za-km-z]{48,})$/;

/**
 * Classified error thrown by Pinata IPFS operations without leaking credentials
 * or raw upstream response bodies.
 */
export class PinataError extends Error {
  constructor(code, message, statusCode = 502) {
    super(message);
    this.name = "PinataError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Validates that a value is a well-formed IPFS CIDv0 or CIDv1 string.
 */
export function isValidCid(cid) {
  return typeof cid === "string" && CID_PATTERN.test(cid.trim());
}

function getPinataJwt() {
  const jwt = typeof process.env.PINATA_JWT === "string" ? process.env.PINATA_JWT.trim() : "";
  if (!jwt) {
    throw new PinataError("MISSING_CONFIG", "IPFS pinning service is not configured", 503);
  }
  return jwt;
}

function getTimeoutMs(overrideMs) {
  if (Number.isFinite(overrideMs) && overrideMs > 0) {
    return overrideMs;
  }
  const envVal = Number(process.env.PINATA_TIMEOUT_MS);
  return Number.isFinite(envVal) && envVal > 0 ? envVal : DEFAULT_TIMEOUT_MS;
}

async function executePinataRequest(url, init, options = {}) {
  const jwt = getPinataJwt();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = getTimeoutMs(options.timeoutMs);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${jwt}`,
        ...(init.headers || {}),
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new PinataError("INVALID_CREDENTIALS", "IPFS provider authentication failed", 502);
      }
      if (response.status === 429) {
        throw new PinataError("RATE_LIMITED", "IPFS provider rate limit exceeded", 429);
      }
      throw new PinataError("UPSTREAM_ERROR", "IPFS provider failed to process request", 502);
    }

    return response;
  } catch (err) {
    if (err instanceof PinataError) {
      throw err;
    }
    if (err?.name === "AbortError") {
      throw new PinataError("TIMEOUT", "IPFS provider request timed out", 504);
    }
    throw new PinataError("NETWORK_ERROR", "Failed to communicate with IPFS provider", 502);
  } finally {
    clearTimeout(timer);
  }
}

async function parseAndValidatePinResponse(response) {
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new PinataError("INVALID_RESPONSE", "Invalid JSON received from IPFS provider", 502);
  }

  const cid = payload?.IpfsHash;
  if (!isValidCid(cid)) {
    throw new PinataError("INVALID_RESPONSE", "Missing or malformed CID from IPFS provider", 502);
  }

  return cid.trim();
}

/**
 * Pins a binary file buffer to IPFS via Pinata's pinFileToIPFS endpoint.
 */
export async function pinFileToIPFS(buffer, fileName, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new PinataError("INVALID_INPUT", "File buffer must be non-empty", 400);
  }
  const safeName = typeof fileName === "string" && fileName.trim() ? fileName.trim() : "asset.bin";

  const formData = new FormData();
  formData.append("file", new Blob([buffer]), safeName);

  const response = await executePinataRequest(
    PINATA_FILE_URL,
    { method: "POST", body: formData },
    options
  );

  return parseAndValidatePinResponse(response);
}

/**
 * Pins a JSON object to IPFS via Pinata's pinJSONToIPFS endpoint.
 */
export async function pinJSONToIPFS(jsonBody, options = {}) {
  if (!jsonBody || typeof jsonBody !== "object" || Array.isArray(jsonBody)) {
    throw new PinataError("INVALID_INPUT", "Metadata payload must be a JSON object", 400);
  }

  const response = await executePinataRequest(
    PINATA_JSON_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(jsonBody),
    },
    options
  );

  return parseAndValidatePinResponse(response);
}

/**
 * Best-effort unpin helper used to clean up partial uploads on failure.
 */
export async function unpinFromIPFS(cid, options = {}) {
  if (!isValidCid(cid)) {
    return false;
  }
  try {
    await executePinataRequest(`${PINATA_UNPIN_URL}/${cid.trim()}`, { method: "DELETE" }, options);
    return true;
  } catch {
    return false;
  }
}
