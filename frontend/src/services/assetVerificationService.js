/**
 * Read-only, advisory duplicate detection for TrustBid AssetNFTs.
 *
 * This service never writes on-chain, never pins/unpins, and never blocks minting.
 * A match is a warning, not proof of fraud. The absence of a match is meaningful
 * only when `scanComplete` is true.
 */
import { CID } from "multiformats/cid";
import { base32, base32upper } from "multiformats/bases/base32";
import { base36, base36upper } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";

const CID_DECODER = base32.decoder
  .or(base32upper.decoder)
  .or(base36.decoder)
  .or(base36upper.decoder)
  .or(base58btc.decoder);

const DEFAULT_GATEWAY =
  import.meta.env?.VITE_IPFS_GATEWAY || "https://gateway.pinata.cloud/ipfs/";
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 10;
const MAX_METADATA_BYTES = 256 * 1024;

export const DUPLICATE_REASONS = Object.freeze({
  METADATA: "IDENTICAL_METADATA_CID",
  CERTIFICATE: "IDENTICAL_CERTIFICATE_CID",
});

class VerificationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "VerificationError";
    this.code = code;
  }
}

/**
 * Parses a bare CID or `ipfs://` URI into a canonical form. CIDv0 and every
 * multibase spelling of the equivalent CIDv1 yield the same value.
 * HTTP(S) and other URLs are rejected so that they are never fetched.
 * @returns {{ cid: string, path: string, key: string }}
 */
export function normalizeCid(value) {
  const invalid = () => new VerificationError("INVALID_CID", "Invalid IPFS CID");
  if (typeof value !== "string") throw invalid();

  const stripped = value.trim().replace(/^ipfs:\/\/(ipfs\/)?/i, "");
  const [root, ...segments] = stripped.replace(/\/+$/, "").split("/");
  if (/[?#\\]/.test(stripped) || segments.some((s) => ["", ".", ".."].includes(s))) {
    throw invalid();
  }

  let cid;
  try {
    cid = CID.parse(root, CID_DECODER).toV1().toString();
  } catch {
    throw invalid();
  }

  const path = segments.join("/");
  return { cid, path, key: path ? `${cid}/${path}` : cid };
}

function buildGatewayBase(gatewayUrl) {
  const url = new URL(gatewayUrl);
  const isLocal = ["localhost", "127.0.0.1"].includes(url.hostname);
  const safeProtocol = url.protocol === "https:" || (isLocal && url.protocol === "http:");
  if (!safeProtocol || url.username || url.password || url.search || url.hash) {
    throw new TypeError("gatewayUrl must be a plain https URL (http only for localhost)");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path.endsWith("/ipfs") ? path : `${path}/ipfs`}/`;
}

function withTimeout(work, timeoutMs, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new VerificationError("TIMEOUT", "Request timed out"));
    }, timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function readLimitedText(response) {
  const tooLarge = () =>
    new VerificationError("METADATA_TOO_LARGE", "Metadata exceeds the size limit");
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > MAX_METADATA_BYTES) throw tooLarge();
    return text;
  }

  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_METADATA_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function fetchMetadata(ref, { gatewayBase, fetchFn, timeoutMs }) {
  const controller = new AbortController();
  const url =
    gatewayBase + [ref.cid, ...ref.path.split("/").filter(Boolean)].map(encodeURIComponent).join("/");

  const request = async () => {
    const response = await fetchFn(url, { signal: controller.signal, redirect: "error" });
    if (!response.ok) {
      throw new VerificationError("GATEWAY_ERROR", `Gateway returned HTTP ${response.status}`);
    }
    const text = await readLimitedText(response);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new VerificationError("INVALID_METADATA", "Metadata is not valid JSON");
    }
    if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.name !== "string") {
      throw new VerificationError("INVALID_METADATA", "Metadata has an unexpected structure");
    }
    return data;
  };

  return withTimeout(request(), timeoutMs, () => controller.abort());
}

/** Returns the canonical certificate reference, or null when there is none. */
function extractCertificate(metadata) {
  const { certificate } = metadata;
  if (certificate === undefined || certificate === null || certificate === "") return null;
  return normalizeCid(certificate);
}

function toFailure(tokenId, stage, error) {
  return {
    tokenId,
    stage,
    code: error instanceof VerificationError ? error.code : "REQUEST_FAILED",
    message: error?.message || "Unknown error",
  };
}

/**
 * Compares a proposed asset against all previously minted AssetNFTs.
 *
 * @param {string} metadataCID Proposed metadata CID or `ipfs://` URI.
 * @param {{ totalMinted: Function, tokenURI: Function }} assetNFT Configured ethers v6 contract.
 * @param {object} [options]
 * @param {string} [options.gatewayUrl] Trusted IPFS gateway.
 * @param {typeof fetch} [options.fetchFn]
 * @param {number} [options.timeoutMs] Per-request timeout.
 * @param {number} [options.concurrency] Tokens processed at once (1 to 10).
 */
export async function verifyAsset(metadataCID, assetNFT, options = {}) {
  const {
    gatewayUrl = DEFAULT_GATEWAY,
    fetchFn = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    concurrency = DEFAULT_CONCURRENCY,
  } = options;

  if (typeof assetNFT?.totalMinted !== "function" || typeof assetNFT?.tokenURI !== "function") {
    throw new TypeError("A configured AssetNFT contract instance is required");
  }
  const request = { gatewayBase: buildGatewayBase(gatewayUrl), fetchFn, timeoutMs };

  const failures = [];
  const matches = [];
  let proposed = null;
  let proposedCertificate = null;
  let certificateCheckPossible = false;
  let totalMinted = null;

  const buildResult = () => {
    matches.sort((a, b) => Number(a.tokenId) - Number(b.tokenId));
    failures.sort((a, b) => Number(a.tokenId) - Number(b.tokenId));
    const duplicateDetected = matches.length > 0;
    const scanComplete = failures.length === 0;
    let verdict = "NO_DUPLICATE_FOUND";
    if (duplicateDetected) verdict = "POTENTIAL_DUPLICATE";
    else if (!scanComplete) verdict = "INCONCLUSIVE";

    return {
      verdict,
      duplicateDetected,
      scanComplete,
      reasons: [...new Set(matches.flatMap((m) => m.reasons))],
      matchingTokenIds: matches.map((m) => m.tokenId),
      matches,
      proposed: {
        metadataCID: proposed?.key ?? null,
        certificateCID: proposedCertificate?.key ?? null,
      },
      totalMinted,
      failures,
    };
  };

  try {
    proposed = normalizeCid(metadataCID);
  } catch (error) {
    failures.push(toFailure(null, "PROPOSED_METADATA", error));
    return buildResult();
  }

  let total;
  try {
    total = Number(await withTimeout(assetNFT.totalMinted(), timeoutMs));
    if (!Number.isSafeInteger(total) || total < 0) {
      throw new VerificationError("CONTRACT_ERROR", "totalMinted() returned an invalid value");
    }
  } catch (error) {
    failures.push(toFailure(null, "TOTAL_MINTED", error));
    return buildResult();
  }
  totalMinted = total;
  if (total === 0) return buildResult();

  // One request per unique CID for this scan. Not kept across scans, so that
  // temporary gateway failures can be retried.
  const cache = new Map();
  const getMetadata = (ref) => {
    if (!cache.has(ref.key)) cache.set(ref.key, fetchMetadata(ref, request));
    return cache.get(ref.key);
  };

  try {
    proposedCertificate = extractCertificate(await getMetadata(proposed));
    certificateCheckPossible = proposedCertificate !== null;
  } catch (error) {
    // Metadata CID comparison still works without the proposed document.
    failures.push(toFailure(null, "PROPOSED_METADATA", error));
  }

  const checkToken = async (id) => {
    const tokenId = String(id);
    let stage = "TOKEN_URI";
    try {
      const uri = await withTimeout(assetNFT.tokenURI(id), timeoutMs);
      const existing = normalizeCid(uri);

      if (existing.key === proposed.key) {
        const reasons = [DUPLICATE_REASONS.METADATA];
        if (proposedCertificate) reasons.push(DUPLICATE_REASONS.CERTIFICATE);
        matches.push({
          tokenId,
          reasons,
          metadataCID: existing.key,
          certificateCID: proposedCertificate?.key ?? null,
        });
        return;
      }
      if (!certificateCheckPossible) return;

      stage = "TOKEN_METADATA";
      const certificate = extractCertificate(await getMetadata(existing));
      if (certificate?.key === proposedCertificate.key) {
        matches.push({
          tokenId,
          reasons: [DUPLICATE_REASONS.CERTIFICATE],
          metadataCID: existing.key,
          certificateCID: certificate.key,
        });
      }
    } catch (error) {
      failures.push(toFailure(tokenId, stage, error));
    }
  };

  // Fixed-size worker pool: token IDs are 1-based.
  let nextId = 1;
  const limit = Math.min(Math.max(Math.trunc(concurrency) || 1, 1), MAX_CONCURRENCY);
  const worker = async () => {
    while (nextId <= total) await checkToken(nextId++);
  };
  await Promise.all(Array.from({ length: Math.min(limit, total) }, worker));

  return buildResult();
}
