/**
 * Read-only duplicate detection for AssetNFT registrations.
 *
 * The result is advisory. Nothing here blocks minting, and matching CIDs only
 * show that the same bytes were referenced before, not who owns the asset.
 * A changed copy of a document has a different CID and will not be found.
 */
import { CID } from "multiformats/cid";
import { base32, base32upper } from "multiformats/bases/base32";
import { base36, base36upper } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";

export const MATCH_REASONS = Object.freeze({
  METADATA: "METADATA_CID",
  CERTIFICATE: "CERTIFICATE_CID",
});

const DEFAULT_GATEWAY = "https://gateway.pinata.cloud/ipfs/";
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_TOKENS = 1000;
const DEFAULT_MAX_BYTES = 256 * 1024;

const multibase = base32.decoder
  .or(base32upper.decoder)
  .or(base36.decoder)
  .or(base36upper.decoder)
  .or(base58btc.decoder);

/**
 * Reduce an IPFS reference to one canonical form, so that for example a CIDv0
 * and the CIDv1 of the same content compare equal.
 *
 * Accepts a bare CID, `ipfs://CID[/path]`, `/ipfs/CID[/path]` or a gateway URL
 * with `/ipfs/` in its path. The host of a gateway URL is thrown away.
 *
 * @param {unknown} value
 * @returns {string | null} `<CIDv1 base32>[/path]`, or null if not valid.
 */
export function normalizeCid(value) {
  if (typeof value !== "string") return null;

  const reference = value
    .trim()
    .replace(/[?#].*$/s, "")
    .replace(/^ipfs:\/\/(ipfs\/)?/i, "")
    .replace(/^https?:\/\/[^/]+\/ipfs\//i, "")
    .replace(/^\/ipfs\//i, "");

  const [root, ...segments] = reference.split("/").filter(Boolean);
  if (!root) return null;

  try {
    // CIDv0 ("Qm...") has no multibase prefix, so it needs no decoder.
    const cid = root.startsWith("Qm") ? CID.parse(root) : CID.parse(root, multibase);
    const path = segments.map((segment) => {
      const decoded = decodeURIComponent(segment);
      if (decoded === "." || decoded === "..") throw new Error("Relative path");
      return encodeURIComponent(decoded);
    });
    return [cid.toV1().toString(), ...path].join("/");
  } catch {
    return null;
  }
}

function resolveGateway(gatewayUrl) {
  const url = new URL(gatewayUrl);
  const isLocal = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(isLocal && url.protocol === "http:")) {
    throw new Error("The IPFS gateway must use HTTPS");
  }
  return url.href.endsWith("/") ? url.href : `${url.href}/`;
}

async function readLimitedText(response, maxBytes) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();

    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Metadata is too large");
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** Fetch one metadata document and return its certificate reference. */
async function fetchCertificate(reference, { gateway, fetchFn, timeoutMs, maxBytes }) {
  let text;
  try {
    const response = await fetchFn(`${gateway}${reference}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Gateway returned ${response.status}`);
    text = await readLimitedText(response, maxBytes);
  } catch (error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      throw new Error("Gateway request timed out", { cause: error });
    }
    throw error;
  }

  let metadata;
  try {
    metadata = JSON.parse(text);
  } catch (error) {
    throw new Error("Metadata is not valid JSON", { cause: error });
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Metadata is not a JSON object");
  }

  const { certificate } = metadata;
  if (certificate === undefined || certificate === null || certificate === "") {
    return null;
  }

  const normalized = normalizeCid(certificate);
  if (!normalized) throw new Error("Certificate CID is not valid");
  return normalized;
}

async function runWithLimit(total, limit, task) {
  let next = 1;
  const worker = async () => {
    while (next <= total) {
      const current = next;
      next += 1;
      await task(current);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, total) }, worker));
}

/**
 * Compare a proposed asset with every minted AssetNFT.
 *
 * `scanComplete: false` means some data could not be checked. In that case
 * `isDuplicate: false` must not be read as proof that the asset is new.
 *
 * @param {string} proposedMetadata CID or `ipfs://` URI of the new metadata.
 * @param {{ totalMinted: () => Promise<bigint>, tokenURI: (id: number) => Promise<string> }} assetNft
 *        A configured ethers v6 AssetNFT contract instance.
 * @param {object} [options]
 * @param {string} [options.gatewayUrl] Trusted gateway ending in `/ipfs/`.
 * @param {typeof fetch} [options.fetchFn]
 * @param {number} [options.timeoutMs] Limit for each gateway request.
 * @param {number} [options.concurrency] Tokens checked at the same time.
 * @param {number} [options.maxTokens] Most tokens checked in one scan.
 * @param {number} [options.maxBytes] Largest metadata document accepted.
 */
export async function verifyAsset(proposedMetadata, assetNft, options = {}) {
  const {
    gatewayUrl = import.meta.env?.VITE_IPFS_GATEWAY || DEFAULT_GATEWAY,
    fetchFn = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    concurrency = DEFAULT_CONCURRENCY,
    maxTokens = DEFAULT_MAX_TOKENS,
    maxBytes = DEFAULT_MAX_BYTES,
  } = options;

  const request = { gateway: resolveGateway(gatewayUrl), fetchFn, timeoutMs, maxBytes };
  const matches = [];
  const failures = [];
  const fail = (tokenId, stage, message) => failures.push({ tokenId, stage, message });

  // One request per distinct document, even when many tokens point to it.
  const cache = new Map();
  const certificateOf = (reference) => {
    if (!cache.has(reference)) cache.set(reference, fetchCertificate(reference, request));
    return cache.get(reference);
  };

  const proposed = { metadataCid: normalizeCid(proposedMetadata), certificateCid: null };
  let tokensTotal = null;
  let tokensChecked = 0;

  const result = () => {
    matches.sort((a, b) => a.tokenId - b.tokenId);
    failures.sort((a, b) => (a.tokenId ?? 0) - (b.tokenId ?? 0));
    return {
      isDuplicate: matches.length > 0,
      scanComplete: failures.length === 0,
      reasons: [...new Set(matches.flatMap((match) => match.reasons))],
      proposed,
      matches,
      tokensTotal,
      tokensChecked,
      failures,
    };
  };

  if (!proposed.metadataCid) {
    fail(null, "input", "Proposed metadata CID is not valid");
    return result();
  }

  try {
    tokensTotal = Number(await assetNft.totalMinted());
  } catch {
    fail(null, "contract", "Could not read totalMinted()");
    return result();
  }
  if (tokensTotal === 0) return result();

  try {
    proposed.certificateCid = await certificateOf(proposed.metadataCid);
  } catch (error) {
    fail(null, "proposed-metadata", error.message);
  }

  if (tokensTotal > maxTokens) {
    fail(null, "limit", `Only the first ${maxTokens} of ${tokensTotal} tokens were checked`);
  }

  await runWithLimit(Math.min(tokensTotal, maxTokens), Math.max(1, concurrency), async (tokenId) => {
    let metadataCid;
    try {
      metadataCid = normalizeCid(await assetNft.tokenURI(tokenId));
    } catch {
      fail(tokenId, "contract", "Could not read tokenURI()");
      return;
    }
    if (!metadataCid) {
      fail(tokenId, "token-uri", "Token URI is not a valid IPFS reference");
      return;
    }

    const reasons = [];
    if (metadataCid === proposed.metadataCid) reasons.push(MATCH_REASONS.METADATA);

    let certificateCid = null;
    try {
      certificateCid = await certificateOf(metadataCid);
      tokensChecked += 1;
    } catch (error) {
      fail(tokenId, "metadata", error.message);
    }
    if (certificateCid && certificateCid === proposed.certificateCid) {
      reasons.push(MATCH_REASONS.CERTIFICATE);
    }

    if (reasons.length > 0) {
      matches.push({ tokenId, reasons, metadataCid, certificateCid });
    }
  });

  return result();
}
