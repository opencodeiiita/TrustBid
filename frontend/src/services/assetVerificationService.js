import { CID } from "multiformats/cid";
import { base16, base16upper } from "multiformats/bases/base16";
import { base32, base32upper } from "multiformats/bases/base32";
import { base36, base36upper } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";
import { base64url } from "multiformats/bases/base64";

const DEFAULT_GATEWAY = import.meta.env?.VITE_IPFS_GATEWAY || "https://gateway.pinata.cloud";
const CID_DECODER = base32.decoder.or(base32upper.decoder)
  .or(base36.decoder).or(base36upper.decoder).or(base58btc.decoder)
  .or(base16.decoder).or(base16upper.decoder).or(base64url.decoder);

export const METADATA_CID_MATCH = "METADATA_CID_MATCH";
export const CERTIFICATE_CID_MATCH = "CERTIFICATE_CID_MATCH";
const REASONS = {
  [METADATA_CID_MATCH]: "An existing AssetNFT references the same metadata.",
  [CERTIFICATE_CID_MATCH]: "An existing AssetNFT references the same ownership certificate.",
};

// Parse the original text, never a URL hostname (CIDv0 and base58 are case-sensitive).
// A subpath could refer to a different document, so only accept whole objects.
function parseReference(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  const match = /^(?:ipfs:\/\/(?:ipfs\/)?|\/?ipfs\/)?([a-z0-9_-]+)\/?$/i.exec(value.trim());
  if (!match) return null;
  const raw = match[1];
  try {
    const cid = CID.parse(raw, CID_DECODER);
    if (!cid.multihash.size) return null;
    if (cid.version === 0 && (!raw.startsWith("Qm") || cid.multihash.size !== 32)) return null;
    return { raw, cid };
  } catch {
    return null;
  }
}

/** Extract a validated CID from a bare CID, ipfs:// URI or /ipfs/ reference. */
export function extractCidFromUri(value) {
  return parseReference(value)?.raw ?? null;
}

/** Return lowercase base32 CIDv1, preserving codec and multihash, or null. */
export function normalizeIpfsCid(value) {
  const parsed = parseReference(value);
  // CID.toString() can reuse the spelling cached by CID.parse for mixed-case base32.
  return parsed ? base32.encode(parsed.cid.toV1().bytes) : null;
}

function gatewayBase(gatewayUrl) {
  if (typeof gatewayUrl !== "string" || !/^https?:\/\/[^/?#@\\\s%]+(?:\/ipfs)?\/?$/i.test(gatewayUrl)) {
    throw new TypeError("Expected an IPFS gateway origin, optionally ending in /ipfs/");
  }
  const url = new URL(gatewayUrl);
  if (url.protocol !== "https:" && url.hostname !== "localhost") {
    throw new TypeError("IPFS gateway must use HTTPS or http://localhost");
  }
  return `${url.origin}/ipfs/`;
}

/** Build a gateway URL from trusted configuration and a validated content ID only. */
export function buildTrustedGatewayUrl(value, gatewayUrl = DEFAULT_GATEWAY) {
  const cid = normalizeIpfsCid(value);
  if (!cid) throw new TypeError("Invalid IPFS CID");
  return gatewayBase(gatewayUrl) + cid;
}

class VerificationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Ethers reads cannot be aborted. Stop waiting when their deadline passes.
// For fetch, the same deadline also covers the response body.
async function request(operation, timeoutMs, signal) {
  const controller = new AbortController();
  if (signal?.aborted) throw new VerificationError("ABORTED", "Verification cancelled.");
  let timer, cancel;
  try {
    return await new Promise((resolve, reject) => {
      function stop(code, message) {
        const error = new VerificationError(code, message);
        reject(error);
        controller.abort(error);
      }
      cancel = () => stop("ABORTED", "Verification cancelled.");
      signal?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => stop("TIMEOUT", "Request timed out."), timeoutMs);
      Promise.resolve(operation(controller.signal)).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

async function readMetadata(response, maxBytes, signal) {
  signal.throwIfAborted();
  if (!response.ok) {
    throw new VerificationError("HTTP_ERROR", `Gateway returned HTTP ${response.status}.`);
  }
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type && type !== "application/octet-stream" && !/^application\/(?:[\w.-]+\+)?json$/.test(type)) {
    throw new VerificationError("INVALID_CONTENT_TYPE", "Expected JSON metadata.");
  }
  function checkSize(bytes) {
    if (bytes > maxBytes) throw new VerificationError("RESPONSE_TOO_LARGE", "Metadata exceeds the byte limit.");
  }
  checkSize(Number(response.headers.get("content-length")));

  // Content-Length may be missing, inaccurate or refer to compressed bytes.
  if (!response.body) throw new VerificationError("INVALID_JSON", "Missing metadata body.");
  const reader = response.body.getReader();
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read().catch(() => {
        throw new VerificationError("BODY_READ_FAILED", "Unable to read the metadata response.");
      });
      if (done) break;
      bytes += value.byteLength;
      checkSize(bytes);
      text += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(text + decoder.decode());
    if (!data || typeof data !== "object" || Array.isArray(data) || data.error != null) {
      throw new VerificationError("INVALID_METADATA", "Expected a JSON metadata object.");
    }
    return data;
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError("INVALID_JSON", "Could not read UTF-8 JSON metadata.");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

// Cache promises, including failures. Retain only the certificate comparison
// key after parsing, never a collection's worth of full metadata documents.
function metadataCache({ gatewayUrl, fetchImpl, maxResponseBytes, timeoutMs, signal }) {
  const base = gatewayBase(gatewayUrl);
  const cache = new Map();
  async function load(cid, requestSignal) {
    const response = await fetchImpl(base + cid, {
      signal: requestSignal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
      headers: { Accept: "application/json" },
    });
    let data;
    try {
      data = await readMetadata(response, maxResponseBytes, requestSignal);
    } catch (error) {
      // Never wait on a broken stream's cleanup before moving on.
      response?.body?.cancel().catch(() => {});
      throw error;
    }
    // Older documents may omit display fields. Keep valid certificate evidence
    // if a supplied field is malformed, but flag the record as incomplete.
    const { name, description, image, certificate, inspectionReport } = data;
    const invalidFields = (name !== undefined && (typeof name !== "string" || !name.trim()))
      || (description !== undefined && typeof description !== "string")
      || (image !== undefined && typeof image !== "string")
      || (inspectionReport != null && typeof inspectionReport !== "string");
    const absent = certificate == null || (typeof certificate === "string" && !certificate.trim());
    const certificateCid = absent ? null : normalizeIpfsCid(certificate);
    if (!absent && !certificateCid) {
      throw new VerificationError("INVALID_CERTIFICATE_CID", "Invalid ownership certificate CID.");
    }
    return { certificateCid, invalidFields };
  }
  return {
    get size() { return cache.size; },
    get(cid) {
      if (!cache.has(cid)) cache.set(cid, request(s => load(cid, s), timeoutMs, signal));
      return cache.get(cid);
    },
  };
}

function checkLimit(name, value, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${name} must be a positive integer no greater than ${max}`);
  }
}

// Keep the result JSON-serializable without rounding a uint256.
function countValue(value) {
  return value > Number.MAX_SAFE_INTEGER ? String(value) : Number(value);
}

function summarize(proposed, matches, errors, scanStats) {
  matches.sort((a, b) => a.tokenId - b.tokenId);
  errors.sort((a, b) => (a.tokenId ?? 0) - (b.tokenId ?? 0));
  const codes = new Set(matches.flatMap(match => match.reasons));
  const scanComplete = errors.length === 0;
  const metadataComplete = scanStats.skippedCount === 0 && !errors.some(e => e.stage === "tokenURI");
  const isPotentialDuplicate = matches.length > 0;
  let status = "NO_DUPLICATE_FOUND";
  let message = "No matching CIDs found. This does not prove uniqueness.";
  if (isPotentialDuplicate) {
    status = "DUPLICATE_DETECTED";
    message = "Possible duplicate. A CID match alone cannot establish ownership or fraud.";
  } else if (!scanComplete) {
    status = "INCOMPLETE";
    message = "Unable to rule out duplicate registrations.";
  }
  if (!scanComplete) message += " Verification is incomplete.";

  return {
    isPotentialDuplicate, advisoryOnly: true, status, scanComplete,
    checks: {
      metadata: metadataComplete ? "COMPLETE" : "INCOMPLETE",
      certificate: !scanComplete ? "INCOMPLETE" : proposed.certificateCid ? "COMPLETE" : "NOT_APPLICABLE",
    },
    message: `${message} Minting remains permissionless.`,
    reasons: Object.keys(REASONS).filter(code => codes.has(code)).map(code => ({
      code, message: REASONS[code],
      tokenIds: matches.filter(match => match.reasons.includes(code)).map(match => match.tokenId),
    })),
    matchingTokenIds: matches.map(match => match.tokenId),
    matchingCids: {
      metadataCids: codes.has(METADATA_CID_MATCH) ? [proposed.normalizedMetadataCid] : [],
      certificateCids: codes.has(CERTIFICATE_CID_MATCH) ? [proposed.certificateCid] : [],
    },
    matches, proposed, scanStats, errors,
  };
}

/**
 * Check a proposed registration against the AssetNFTs minted at scan start.
 * Read-only and advisory. CID equality cannot authenticate documents, detect
 * edited copies or prove ownership. Images and reports are never compared.
 *
 * @param {string} proposedMetadataCid A CID or whole-object IPFS reference.
 * @param {{totalMinted: () => Promise<bigint|number>,
 *   tokenURI: (id: number) => Promise<string>}} assetNftContract Ethers v6 contract.
 * @param {{gatewayUrl?: string, timeoutMs?: number, rpcTimeoutMs?: number, maxConcurrency?: number,
 *   maxResponseBytes?: number, maxTokensToScan?: number, fetchImpl?: typeof fetch,
 *   signal?: AbortSignal}} [options] Defaults to 10s per request, 5 workers
 *   (maximum 32), 1 MiB per document and the first 10,000 tokens.
 * @returns {Promise<{
 *   isPotentialDuplicate: boolean, advisoryOnly: true, scanComplete: boolean,
 *   status: "DUPLICATE_DETECTED"|"NO_DUPLICATE_FOUND"|"INCOMPLETE", message: string,
 *   checks: {metadata: string, certificate: string}, matchingTokenIds: number[],
 *   reasons: Array<{code: string, message: string, tokenIds: number[]}>,
 *   matchingCids: {metadataCids: string[], certificateCids: string[]},
 *   matches: Array<{tokenId: number, reasons: string[], metadataCid: string, certificateCid: string|null}>,
 *   proposed: {inputCid: string|null, normalizedMetadataCid: string|null, certificateCid: string|null, metadataLoaded: boolean},
 *   scanStats: {totalMinted: number|string|null, scannedCount: number, failedCount: number,
 *     uniqueIpfsFetches: number, skippedCount: number|string|null},
 *   errors: Array<{tokenId: number|null, stage: string, code: string, message: string}>
 * }>} A match can coexist with scanComplete=false. scannedCount includes
 *   failed attempts. Large counts are decimal strings, unknown counts null.
 * @throws {TypeError|RangeError} Invalid caller configuration.
 */
export async function verifyAsset(proposedMetadataCid, assetNftContract, {
  gatewayUrl = DEFAULT_GATEWAY, timeoutMs = 10_000, rpcTimeoutMs = timeoutMs, maxConcurrency = 5,
  maxResponseBytes = 1024 * 1024, maxTokensToScan = 10_000,
  fetchImpl = globalThis.fetch, signal,
} = {}) {
  checkLimit("maxConcurrency", maxConcurrency, 32);
  checkLimit("maxTokensToScan", maxTokensToScan);
  checkLimit("maxResponseBytes", maxResponseBytes);
  checkLimit("timeoutMs", timeoutMs, 2 ** 31 - 1);
  checkLimit("rpcTimeoutMs", rpcTimeoutMs, 2 ** 31 - 1);
  if (typeof fetchImpl !== "function") throw new TypeError("Expected a fetch implementation");
  if (signal != null && !(signal instanceof AbortSignal)) throw new TypeError("Expected an AbortSignal");
  const metadata = metadataCache({ gatewayUrl, fetchImpl, maxResponseBytes, timeoutMs, signal });
  const normalizedMetadataCid = normalizeIpfsCid(proposedMetadataCid);
  const proposed = {
    inputCid: typeof proposedMetadataCid === "string" ? proposedMetadataCid : null,
    normalizedMetadataCid, certificateCid: null, metadataLoaded: false,
  };
  const matches = [];
  const errors = [];
  let total = null;
  let scannedCount = 0;

  // Surface stable public messages, never provider URLs or gateway response bodies.
  function report(tokenId, stage, code, message, error) {
    if (error instanceof VerificationError) ({ code, message } = error);
    else if (error?.name === "AbortError" || error?.name === "TimeoutError") {
      code = "TIMEOUT";
      message = "Request timed out.";
    }
    errors.push({ tokenId, stage, code, message });
  }

  function finish() {
    return summarize(proposed, matches, errors, {
      totalMinted: total === null ? null : countValue(total),
      scannedCount, failedCount: errors.filter(e => e.tokenId !== null).length,
      uniqueIpfsFetches: metadata.size,
      skippedCount: total === null ? null : countValue(total - BigInt(scannedCount)),
    });
  }

  if (!normalizedMetadataCid) {
    report(null, "proposed", "INVALID_METADATA_CID", "Invalid proposed metadata CID.");
    return finish();
  }
  try {
    const count = await request(() => assetNftContract.totalMinted(), rpcTimeoutMs, signal);
    if ((typeof count !== "bigint" && !Number.isSafeInteger(count)) || count < 0 || count >= (1n << 256n)) {
      throw new VerificationError("INVALID_COUNT", "Expected a uint256 token count.");
    }
    total = BigInt(count);
  } catch (error) {
    report(null, "totalMinted", "TOTAL_MINTED_FAILED", "Unable to read totalMinted().", error);
    return finish();
  }
  if (total === 0n) return finish();
  if (typeof assetNftContract.tokenURI !== "function") {
    report(null, "contract", "INVALID_CONTRACT", "AssetNFT must provide tokenURI().");
    return finish();
  }

  async function certificateFor(cid, tokenId) {
    const isProposal = tokenId === null;
    try {
      if (signal?.aborted) throw new VerificationError("ABORTED", "Verification cancelled.");
      const { certificateCid, invalidFields } = await metadata.get(cid);
      if (isProposal) proposed.metadataLoaded = true;
      if (invalidFields) {
        report(tokenId, isProposal ? "proposed" : "metadata", "INVALID_METADATA", "Malformed asset fields.");
      }
      return certificateCid;
    } catch (error) {
      if (isProposal) proposed.metadataLoaded = error?.code === "INVALID_CERTIFICATE_CID";
      report(tokenId, isProposal ? "proposed" : "metadata",
        "FETCH_FAILED", "Could not retrieve IPFS metadata.", error);
      return null;
    }
  }
  // Overlap the first contract reads with loading the proposal. Waiting for
  // this promise before any other fetch keeps even a single-worker scan bounded.
  const proposal = certificateFor(normalizedMetadataCid, null).then(cid => {
    proposed.certificateCid = cid;
  });

  const references = new Map();
  async function checkToken(tokenId) {
    let metadataCid;
    try {
      const uri = await request(() => assetNftContract.tokenURI(tokenId), rpcTimeoutMs, signal);
      metadataCid = references.get(uri) ?? normalizeIpfsCid(uri);
      if (!metadataCid) throw new VerificationError("INVALID_METADATA_CID", "Invalid token metadata CID.");
      references.set(uri, metadataCid);
    } catch (error) {
      report(tokenId, "tokenURI", "TOKEN_URI_FAILED", "Unable to read tokenURI().", error);
      return error instanceof VerificationError && error.code === "TIMEOUT";
    }

    // A matching on-chain reference is evidence even if its JSON is unavailable.
    const reasons = [];
    const sameMetadata = metadataCid === normalizedMetadataCid;
    if (sameMetadata) reasons.push(METADATA_CID_MATCH);
    await proposal;
    // Check distinct records even without a proposed certificate. A broken
    // existing reference must still mark the scan incomplete.
    const certificateCid = sameMetadata ? proposed.certificateCid : await certificateFor(metadataCid, tokenId);
    if (certificateCid && certificateCid === proposed.certificateCid) reasons.push(CERTIFICATE_CID_MATCH);
    if (reasons.length) matches.push({ tokenId, reasons, metadataCid, certificateCid });
  }

  const limit = total > maxTokensToScan ? maxTokensToScan : Number(total);
  if (total > limit) {
    report(null, "scan", "SCAN_LIMIT", `Scan limited to the first ${limit} tokens.`);
  }
  async function worker() {
    while (!signal?.aborted && scannedCount < limit) {
      // IDs start at 1. A timed-out RPC still occupies a provider slot.
      const stalled = await checkToken(++scannedCount);
      if (stalled) return;
    }
  }
  const workers = Array.from({ length: Math.min(maxConcurrency, limit) }, worker);
  await Promise.all([proposal, ...workers]);
  if (signal?.aborted) {
    if (!errors.some(error => error.code === "ABORTED")) {
      report(null, "scan", "ABORTED", "Verification cancelled.");
    }
  } else if (scannedCount < limit) {
    report(null, "scan", "RPC_STALLED", `All workers stalled. Tokens ${scannedCount + 1}–${limit} skipped.`);
  }
  return finish();
}
