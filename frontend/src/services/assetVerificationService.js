/**
 * Advisory duplicate detection for TrustBid asset registrations.
 *
 * The service is read-only. It never mints, never rejects and never changes an
 * AssetNFT; it only reads `totalMinted()` and `tokenURI(tokenId)` from a
 * configured AssetNFT contract instance and reports whether a proposed asset
 * looks like an asset that was already registered.
 *
 * A match is advisory: an identical ownership certificate is a warning for the
 * auction form, not proof of fraud, and an identical photograph alone is never
 * treated as a duplicate.
 *
 * CIDs are parsed here rather than through a package so the frontend bundle and
 * lockfile stay untouched: CIDv0 (base58btc, dag-pb) and CIDv1 (base32btc or
 * base58btc) are both accepted and normalised to one CIDv1 base32 key, so
 * equivalent representations compare equal instead of as raw strings.
 */

export const DEFAULT_IPFS_GATEWAY = "https://ipfs.io/ipfs/";
export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_MAX_CONCURRENCY = 4;

export const MATCH_REASON = {
  METADATA: "metadata-cid",
  CERTIFICATE: "certificate-cid",
};

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const DAG_PB_CODE = 0x70;
const SHA2_256_CODE = 0x12;
const SHA2_256_LENGTH = 32;

function decodeBase58(value) {
  let num = 0n;
  for (const char of value) {
    const index = BASE58_ALPHABET.indexOf(char);
    if (index === -1) {
      return null;
    }
    num = num * 58n + BigInt(index);
  }

  const bytes = [];
  while (num > 0n) {
    bytes.unshift(Number(num & 0xffn));
    num >>= 8n;
  }

  for (const char of value) {
    if (char !== "1") {
      break;
    }
    bytes.unshift(0);
  }

  return Uint8Array.from(bytes);
}

function decodeBase32(value) {
  let bits = 0;
  let buffer = 0;
  const bytes = [];

  for (const char of value.toLowerCase()) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) {
      return null;
    }
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }

  return Uint8Array.from(bytes);
}

function encodeBase32(bytes) {
  let bits = 0;
  let buffer = 0;
  let output = "";

  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(buffer >> bits) & 0x1f];
      buffer &= (1 << bits) - 1;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(buffer << (5 - bits)) & 0x1f];
  }

  return output;
}

function readVarint(bytes, offset) {
  let value = 0;
  let shift = 0;
  let position = offset;

  while (position < bytes.length) {
    const byte = bytes[position];
    position += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return { value, offset: position };
    }
    shift += 7;
    if (shift > 49) {
      return null;
    }
  }

  return null;
}

function encodeVarint(value) {
  const bytes = [];
  let remaining = value;
  do {
    let byte = remaining % 128;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) {
      byte |= 0x80;
    }
    bytes.push(byte);
  } while (remaining > 0);
  return bytes;
}

function canonicalFromMultihash(multihashBytes, codec) {
  const prefix = [...encodeVarint(1), ...encodeVarint(codec), ...multihashBytes];
  return `b${encodeBase32(Uint8Array.from(prefix))}`;
}

/**
 * Parses a CIDv0 or CIDv1 string into a canonical CIDv1 base32 key.
 */
function parseCid(value) {
  if (value.startsWith("Qm")) {
    const bytes = decodeBase58(value);
    if (!bytes || bytes.length !== 34) {
      return null;
    }
    if (bytes[0] !== SHA2_256_CODE || bytes[1] !== SHA2_256_LENGTH) {
      return null;
    }
    return canonicalFromMultihash(Array.from(bytes), DAG_PB_CODE);
  }

  const multibase = value[0];
  let raw;
  if (multibase === "b" || multibase === "B") {
    raw = decodeBase32(value.slice(1));
  } else if (multibase === "z") {
    raw = decodeBase58(value.slice(1));
  } else {
    return null;
  }

  if (!raw || raw.length < 4) {
    return null;
  }

  const version = readVarint(raw, 0);
  if (!version || version.value !== 1) {
    return null;
  }
  const codec = readVarint(raw, version.offset);
  if (!codec) {
    return null;
  }
  const hashCode = readVarint(raw, codec.offset);
  if (!hashCode) {
    return null;
  }
  const digestLength = readVarint(raw, hashCode.offset);
  if (!digestLength) {
    return null;
  }
  if (digestLength.value <= 0 || digestLength.value > raw.length) {
    return null;
  }

  const digest = raw.slice(digestLength.offset, digestLength.offset + digestLength.value);
  if (digest.length !== digestLength.value) {
    return null;
  }
  if (digestLength.offset + digestLength.value !== raw.length) {
    return null;
  }

  const multihash = [...encodeVarint(hashCode.value), ...encodeVarint(digestLength.value), ...digest];
  return canonicalFromMultihash(multihash, codec.value);
}

/**
 * Accepts a bare CID, `ipfs://<cid>`, `/ipfs/<cid>` or a gateway URL that ends
 * in `/ipfs/<cid>` and returns the canonical CIDv1 string for comparison.
 */
export function normalizeCid(value) {
  if (typeof value !== "string") {
    return { valid: false, cid: null, error: "CID must be a string" };
  }

  let candidate = value.trim();
  if (candidate.length === 0) {
    return { valid: false, cid: null, error: "CID is empty" };
  }

  const gatewayIndex = candidate.indexOf("/ipfs/");
  if (gatewayIndex !== -1) {
    candidate = candidate.slice(gatewayIndex + "/ipfs/".length);
  } else if (candidate.startsWith("ipfs://")) {
    candidate = candidate.slice("ipfs://".length);
  } else if (candidate.startsWith("ipfs:/")) {
    candidate = candidate.slice("ipfs:/".length);
  } else if (candidate.startsWith("/ipfs/")) {
    candidate = candidate.slice("/ipfs/".length);
  }

  candidate = candidate.split(/[?#]/)[0].replace(/\/+$/, "");
  if (candidate.length === 0) {
    return { valid: false, cid: null, error: "CID is empty" };
  }

  const canonical = parseCid(candidate);
  if (!canonical) {
    return { valid: false, cid: null, error: `Malformed IPFS CID: ${value}` };
  }

  return { valid: true, cid: canonical, error: null };
}

/**
 * Builds a metadata URL on the configured trusted gateway. URLs embedded in
 * metadata are never fetched, only the CID the caller supplies or the tokenURI
 * resolves to.
 */
export function buildGatewayUrl(gateway, cid) {
  const base = String(gateway || DEFAULT_IPFS_GATEWAY).replace(/\/+$/, "");
  return `${base}/${cid}`;
}

async function fetchJsonWithTimeout(url, { fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response || response.ok !== true) {
      const status = response && response.status !== undefined ? response.status : "no response";
      throw new Error(`Gateway request failed: ${status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Loads metadata JSON for a canonical CID, reusing one request per CID for the
 * whole scan.
 */
async function loadMetadata(cid, cache, options) {
  if (cache.has(cid)) {
    return cache.get(cid);
  }

  const request = (async () => {
    const url = buildGatewayUrl(options.gateway, cid);
    const metadata = await fetchJsonWithTimeout(url, options);
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new Error("Metadata is not a JSON object");
    }
    return metadata;
  })();

  cache.set(cid, request);
  return request;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;

  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await worker(items[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}

/**
 * Verifies a proposed asset against every AssetNFT already minted.
 *
 * @param {object} params
 * @param {string} params.metadataCid   CID of the proposed asset metadata.
 * @param {string} [params.certificateCid] CID of the proposed ownership certificate.
 * @param {object} params.contract      Configured AssetNFT contract instance
 *                                      exposing `totalMinted()` and `tokenURI(tokenId)`.
 * @returns {Promise<object>} structured verification result. `scanned` is false
 *          whenever part of the scan could not be completed, and
 *          `safeToTreatAsUnique` is only true when the scan finished with no match.
 */
export async function verifyAssetUniqueness({
  metadataCid,
  certificateCid = null,
  contract,
  gateway = DEFAULT_IPFS_GATEWAY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxConcurrency = DEFAULT_MAX_CONCURRENCY,
  fetchImpl = globalThis.fetch,
} = {}) {
  const proposedMetadata = normalizeCid(metadataCid);
  if (!proposedMetadata.valid) {
    return incompleteResult("Invalid proposed metadata CID", proposedMetadata.error);
  }

  let proposedCertificate = { valid: true, cid: null, error: null };
  if (certificateCid !== null && certificateCid !== undefined && certificateCid !== "") {
    proposedCertificate = normalizeCid(certificateCid);
    if (!proposedCertificate.valid) {
      return incompleteResult("Invalid proposed ownership certificate CID", proposedCertificate.error);
    }
  }

  if (!contract || typeof contract.totalMinted !== "function" || typeof contract.tokenURI !== "function") {
    return incompleteResult(
      "AssetNFT contract instance is not configured",
      "contract must expose totalMinted() and tokenURI()"
    );
  }

  if (typeof fetchImpl !== "function") {
    return incompleteResult("No metadata fetcher available", "fetchImpl must be a function");
  }

  let totalMinted;
  try {
    totalMinted = Number(await contract.totalMinted());
  } catch (error) {
    return incompleteResult("Could not read the minted asset count", errorMessage(error));
  }

  if (!Number.isFinite(totalMinted) || totalMinted < 0) {
    return incompleteResult("Minted asset count is not a number", `totalMinted() returned ${totalMinted}`);
  }

  const tokenIds = [];
  for (let tokenId = 1; tokenId <= totalMinted; tokenId += 1) {
    tokenIds.push(tokenId);
  }

  const options = { gateway, timeoutMs, fetchImpl };
  const cache = new Map();
  const failures = [];

  const scanned = await mapWithConcurrency(tokenIds, maxConcurrency, async (tokenId) => {
    let metadataUri;
    try {
      metadataUri = await contract.tokenURI(tokenId);
    } catch (error) {
      failures.push({ tokenId, stage: "tokenURI", reason: errorMessage(error) });
      return null;
    }

    const existingMetadata = normalizeCid(metadataUri);
    if (!existingMetadata.valid) {
      failures.push({ tokenId, stage: "tokenURI", reason: existingMetadata.error });
      return null;
    }

    if (existingMetadata.cid === proposedMetadata.cid) {
      return {
        tokenId,
        reason: MATCH_REASON.METADATA,
        metadataCid: existingMetadata.cid,
        certificateCid: null,
      };
    }

    if (!proposedCertificate.cid) {
      return { tokenId, reason: null, metadataCid: existingMetadata.cid, certificateCid: null };
    }

    let metadata;
    try {
      metadata = await loadMetadata(existingMetadata.cid, cache, options);
    } catch (error) {
      failures.push({ tokenId, stage: "metadata", reason: errorMessage(error) });
      return null;
    }

    const existingCertificate = normalizeCid(metadata.certificate);
    if (!existingCertificate.valid) {
      // A missing certificate is normal; a malformed one is a data problem.
      if (metadata.certificate !== undefined && metadata.certificate !== null && metadata.certificate !== "") {
        failures.push({ tokenId, stage: "certificate", reason: existingCertificate.error });
        return null;
      }
      return { tokenId, reason: null, metadataCid: existingMetadata.cid, certificateCid: null };
    }

    return {
      tokenId,
      reason: existingCertificate.cid === proposedCertificate.cid ? MATCH_REASON.CERTIFICATE : null,
      metadataCid: existingMetadata.cid,
      certificateCid: existingCertificate.cid,
    };
  });

  const matches = [];
  for (const entry of scanned) {
    if (!entry || !entry.reason) {
      continue;
    }
    matches.push({
      tokenId: entry.tokenId,
      reason: entry.reason,
      metadataCid: entry.metadataCid,
      certificateCid: entry.certificateCid,
    });
  }
  matches.sort((a, b) => a.tokenId - b.tokenId);

  const reasons = [];
  if (matches.some((match) => match.reason === MATCH_REASON.METADATA)) {
    reasons.push(MATCH_REASON.METADATA);
  }
  if (matches.some((match) => match.reason === MATCH_REASON.CERTIFICATE)) {
    reasons.push(MATCH_REASON.CERTIFICATE);
  }

  const duplicateDetected = matches.length > 0;
  const complete = failures.length === 0;

  return {
    duplicateDetected,
    reasons,
    matches,
    proposed: {
      metadataCid: proposedMetadata.cid,
      certificateCid: proposedCertificate.cid,
    },
    checkedCount: tokenIds.length,
    failedCount: failures.length,
    failures,
    scanned: complete,
    incomplete: !complete,
    safeToTreatAsUnique: complete && !duplicateDetected,
    warning: buildWarning(duplicateDetected, complete, matches),
  };
}

function buildWarning(duplicateDetected, complete, matches) {
  if (!complete) {
    return "Verification could not finish, so this asset cannot be treated as unique.";
  }
  if (!duplicateDetected) {
    return null;
  }
  const tokenList = matches.map((match) => `#${match.tokenId}`).join(", ");
  return `Possible duplicate of AssetNFT ${tokenList}. Review before creating the auction.`;
}

function incompleteResult(reason, detail) {
  return {
    duplicateDetected: false,
    reasons: [],
    matches: [],
    proposed: null,
    checkedCount: 0,
    failedCount: 0,
    failures: [],
    scanned: false,
    incomplete: true,
    safeToTreatAsUnique: false,
    warning: "Verification could not finish, so this asset cannot be treated as unique.",
    error: { reason, detail },
  };
}

function errorMessage(error) {
  if (error && typeof error.message === "string" && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}
