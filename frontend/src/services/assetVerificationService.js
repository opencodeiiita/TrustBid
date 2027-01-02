import { CID } from "multiformats/cid";
import { base32, base32upper } from "multiformats/bases/base32";
import { base58btc } from "multiformats/bases/base58";

export const DEFAULT_IPFS_GATEWAY = "https://gateway.pinata.cloud/ipfs/";
export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_CONCURRENCY = 4;

const CID_DECODER = base32.decoder.or(base32upper.decoder).or(base58btc.decoder);
const IPFS_SCHEME_PATTERN = /^ipfs:\/\/(?:ipfs\/)?([^/?#\s]+)\/?$/i;
const IPFS_PATH_PATTERN = /^\/ipfs\/([^/?#\s]+)\/?$/i;

/**
 * Extracts a raw CID token from a bare CID, `ipfs://<cid>`, `ipfs://ipfs/<cid>`,
 * or `/ipfs/<cid>` reference. Intentionally rejects arbitrary HTTP(S) URLs so
 * the service never fetches untrusted endpoints embedded in metadata.
 */
export function extractRawCid(input) {
  if (typeof input !== "string") {
    return null;
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  // Reject arbitrary HTTP/HTTPS or other schemes outright.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const ipfsMatch = trimmed.match(IPFS_SCHEME_PATTERN);
    return ipfsMatch ? ipfsMatch[1] : null;
  }

  if (trimmed.startsWith("/")) {
    const pathMatch = trimmed.match(IPFS_PATH_PATTERN);
    return pathMatch ? pathMatch[1] : null;
  }

  if (/[/?#\s]/.test(trimmed)) {
    return null;
  }

  return trimmed;
}

/**
 * Validates and normalizes any supported CID (CIDv0 base58btc, CIDv1 base32
 * lowercase/uppercase, or `ipfs://` / `/ipfs/` forms) into canonical lowercase
 * CIDv1 base32. Returns `null` if invalid or unsupported.
 */
export function normalizeCid(input) {
  const raw = extractRawCid(input);
  if (!raw) {
    return null;
  }
  try {
    const parsed = CID.parse(raw, CID_DECODER);
    return parsed.toV1().toString(base32);
  } catch {
    return null;
  }
}

/**
 * Normalizes and validates a configured trusted IPFS gateway base URL.
 */
export function normalizeGatewayBase(gateway = DEFAULT_IPFS_GATEWAY) {
  if (typeof gateway !== "string" || !gateway.trim()) {
    throw new Error("Trusted IPFS gateway URL must be a non-empty string");
  }
  const parsed = new URL(gateway.trim());
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (parsed.protocol !== "https:" && !isLocalHttp) {
    throw new Error("Trusted IPFS gateway URL must use HTTPS");
  }
  const normalized = parsed.toString();
  return normalized.endsWith("/") ? normalized : `${normalized}/`;
}

/**
 * Extracts and normalizes the optional ownership certificate CID from metadata.
 * Accepts `certificate` as a CID string, `ipfs://` URI, or object containing `.cid`.
 * Returns `{ present: false, valid: true, cid: null }` when absent/empty.
 */
export function extractCertificateCid(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return { present: false, valid: true, cid: null };
  }

  const rawCert = metadata.certificate;
  if (rawCert === undefined || rawCert === null) {
    return { present: false, valid: true, cid: null };
  }

  let candidate;
  if (typeof rawCert === "string") {
    if (rawCert.trim().length === 0) {
      return { present: false, valid: true, cid: null };
    }
    candidate = rawCert;
  } else if (typeof rawCert === "object" && !Array.isArray(rawCert)) {
    if (typeof rawCert.cid === "string" && rawCert.cid.trim().length > 0) {
      candidate = rawCert.cid;
    } else if (typeof rawCert.uri === "string" && rawCert.uri.trim().length > 0) {
      candidate = rawCert.uri;
    } else {
      return { present: true, valid: false, cid: null };
    }
  } else {
    return { present: true, valid: false, cid: null };
  }

  const normalized = normalizeCid(candidate);
  if (!normalized) {
    return { present: true, valid: false, cid: null };
  }

  return { present: true, valid: true, cid: normalized };
}

/**
 * Fetches metadata JSON for a validated CID strictly through the configured
 * trusted IPFS gateway with an end-to-end AbortController timeout.
 */
export async function fetchIpfsMetadata(
  cidInput,
  {
    gateway = DEFAULT_IPFS_GATEWAY,
    fetchFn = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}
) {
  const normalizedCid = normalizeCid(cidInput);
  if (!normalizedCid) {
    throw new Error(`Invalid IPFS CID: ${String(cidInput)}`);
  }
  if (typeof fetchFn !== "function") {
    throw new Error("A fetch implementation is required to resolve IPFS metadata");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive number");
  }

  const gatewayBase = normalizeGatewayBase(gateway);
  const url = `${gatewayBase}${normalizedCid}`;
  const controller = new AbortController();
  let timer;

  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const timeoutError = new Error(`IPFS gateway request timed out after ${timeoutMs}ms`);
      timeoutError.name = "TimeoutError";
      reject(timeoutError);
    }, timeoutMs);
  });

  const workPromise = (async () => {
    let response;
    try {
      response = await fetchFn(url, { signal: controller.signal });
    } catch (error) {
      if (
        controller.signal.aborted ||
        error?.name === "AbortError" ||
        error?.name === "TimeoutError"
      ) {
        const timeoutError = new Error(`IPFS gateway request timed out after ${timeoutMs}ms`);
        timeoutError.name = "TimeoutError";
        throw timeoutError;
      }
      throw new Error(`Failed to reach IPFS gateway for CID ${normalizedCid}: ${error.message}`, {
        cause: error,
      });
    }

    if (!response.ok) {
      throw new Error(`IPFS gateway returned HTTP ${response.status} for CID ${normalizedCid}`);
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (
        controller.signal.aborted ||
        error?.name === "AbortError" ||
        error?.name === "TimeoutError"
      ) {
        const timeoutError = new Error(`IPFS gateway request timed out after ${timeoutMs}ms`);
        timeoutError.name = "TimeoutError";
        throw timeoutError;
      }
      throw new Error(`Malformed metadata JSON for CID ${normalizedCid}`, { cause: error });
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error(`Metadata payload must be a JSON object for CID ${normalizedCid}`);
    }

    return data;
  })();

  workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array(items.length);
  let nextIndex = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current], current);
    }
  });

  await Promise.all(runners);
  return results;
}

function toTokenIdLabel(idBigInt) {
  return idBigInt <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(idBigInt) : idBigInt.toString();
}

/**
 * Advisory, read-only verification service that checks whether a proposed asset's
 * metadata CID or optional ownership certificate CID matches previously minted
 * TrustBid AssetNFTs. Does not block minting, does not modify IPFS pins, and
 * never flags duplicates solely from matching `image` CIDs.
 *
 * @param {string} proposedMetadataCid Proposed asset metadata CID or `ipfs://` URI.
 * @param {{ totalMinted: () => Promise<bigint|number>, tokenURI: (tokenId: bigint|number) => Promise<string> }} assetNftContract
 * @param {{
 *   gateway?: string,
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number,
 *   concurrency?: number,
 * }} [options]
 */
export async function verifyAssetDuplicate(
  proposedMetadataCid,
  assetNftContract,
  options = {}
) {
  const gateway = options.gateway ?? DEFAULT_IPFS_GATEWAY;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  const baseResult = {
    isDuplicate: false,
    status: "invalid_input",
    reason: null,
    reasons: [],
    advisoryWarning: null,
    proposedMetadataCid: null,
    proposedCertificateCid: null,
    matchingTokenIds: [],
    matchingMetadataTokenIds: [],
    matchingCertificateTokenIds: [],
    matchingCids: {
      metadataCids: [],
      certificateCids: [],
    },
    matches: [],
    verificationComplete: false,
    totalMinted: 0,
    scannedTokens: 0,
    failedTokens: 0,
    cacheHits: 0,
    metadataRequests: 0,
    errors: [],
  };

  const normalizedProposedCid = normalizeCid(proposedMetadataCid);
  if (!normalizedProposedCid) {
    return {
      ...baseResult,
      reason: "Invalid or unsupported proposed metadata CID",
      errors: [{ scope: "proposed", message: "Invalid or unsupported proposed metadata CID" }],
    };
  }

  if (
    !assetNftContract ||
    typeof assetNftContract.totalMinted !== "function" ||
    typeof assetNftContract.tokenURI !== "function"
  ) {
    return {
      ...baseResult,
      proposedMetadataCid: normalizedProposedCid,
      reason: "AssetNFT contract must expose totalMinted() and tokenURI(tokenId)",
      errors: [
        {
          scope: "contract",
          message: "AssetNFT contract must expose totalMinted() and tokenURI(tokenId)",
        },
      ],
    };
  }

  let validatedGateway;
  try {
    validatedGateway = normalizeGatewayBase(gateway);
  } catch (error) {
    return {
      ...baseResult,
      proposedMetadataCid: normalizedProposedCid,
      reason: error.message,
      errors: [{ scope: "gateway", message: error.message }],
    };
  }

  const errors = [];
  const metadataCache = new Map();
  let cacheHits = 0;
  let metadataRequests = 0;

  const getMetadataCached = async (cid) => {
    if (metadataCache.has(cid)) {
      cacheHits += 1;
      return metadataCache.get(cid);
    }
    metadataRequests += 1;
    const promise = fetchIpfsMetadata(cid, {
      gateway: validatedGateway,
      fetchFn,
      timeoutMs,
    });
    metadataCache.set(cid, promise);
    return promise;
  };

  let totalMintedBigInt;
  try {
    const rawTotal = await assetNftContract.totalMinted();
    totalMintedBigInt = BigInt(rawTotal);
    if (totalMintedBigInt < 0n) {
      throw new Error("totalMinted() returned a negative count");
    }
  } catch (error) {
    errors.push({ scope: "contract", message: `Failed to read totalMinted(): ${error.message}` });
    return {
      ...baseResult,
      status: "incomplete",
      proposedMetadataCid: normalizedProposedCid,
      reason: "Verification incomplete: unable to read totalMinted() from AssetNFT contract",
      errors,
    };
  }

  // Resolve proposed metadata so we can extract the optional ownership certificate CID.
  let proposedCertificateCid = null;
  let proposedMetadataResolved = false;
  try {
    const proposedMeta = await getMetadataCached(normalizedProposedCid);
    proposedMetadataResolved = true;
    const certInfo = extractCertificateCid(proposedMeta);
    if (certInfo.present && !certInfo.valid) {
      errors.push({
        scope: "proposed",
        cid: normalizedProposedCid,
        message: "Proposed metadata contains an invalid ownership certificate CID",
      });
    } else {
      proposedCertificateCid = certInfo.cid;
    }
  } catch (error) {
    errors.push({
      scope: "proposed",
      cid: normalizedProposedCid,
      message: `Failed to resolve proposed metadata: ${error.message}`,
    });
  }

  // If no tokens are minted yet, report complete only when proposed metadata resolved cleanly.
  if (totalMintedBigInt === 0n) {
    const complete = errors.length === 0;
    return {
      ...baseResult,
      status: complete ? "no_duplicate_found" : "incomplete",
      proposedMetadataCid: normalizedProposedCid,
      proposedCertificateCid,
      verificationComplete: complete,
      reason: complete
        ? null
        : "Verification incomplete: unable to validate proposed metadata",
      cacheHits,
      metadataRequests,
      errors,
    };
  }

  const tokenIds = [];
  for (let i = 1n; i <= totalMintedBigInt; i += 1n) {
    tokenIds.push(i);
  }

  const scanEntries = await mapWithConcurrency(tokenIds, concurrency, async (tokenIdBigInt) => {
    const tokenId = toTokenIdLabel(tokenIdBigInt);
    let uri;
    try {
      uri = await assetNftContract.tokenURI(tokenIdBigInt);
    } catch (error) {
      return {
        tokenId,
        ok: false,
        error: {
          scope: "tokenURI",
          tokenId,
          message: `Failed to read tokenURI(${tokenId}): ${error.message}`,
        },
      };
    }

    const existingMetadataCid = normalizeCid(uri);
    if (!existingMetadataCid) {
      return {
        tokenId,
        ok: false,
        error: {
          scope: "tokenURI",
          tokenId,
          message: `Invalid or unsupported metadata CID for token ${tokenId}`,
        },
      };
    }

    const metadataMatched = existingMetadataCid === normalizedProposedCid;
    let certificateMatched = false;
    let existingCertificateCid = null;
    let tokenError = null;

    // Only resolve existing metadata to compare ownership certificates when we have
    // a valid proposed certificate CID and the token isn't already identical metadata.
    if (proposedCertificateCid && !metadataMatched) {
      try {
        const existingMeta = await getMetadataCached(existingMetadataCid);
        const certInfo = extractCertificateCid(existingMeta);
        if (certInfo.present && !certInfo.valid) {
          tokenError = {
            scope: "metadata",
            tokenId,
            cid: existingMetadataCid,
            message: `Invalid ownership certificate CID in token ${tokenId} metadata`,
          };
        } else if (certInfo.cid) {
          existingCertificateCid = certInfo.cid;
          certificateMatched = existingCertificateCid === proposedCertificateCid;
        }
      } catch (error) {
        tokenError = {
          scope: "metadata",
          tokenId,
          cid: existingMetadataCid,
          message: `Failed to resolve metadata for token ${tokenId}: ${error.message}`,
        };
      }
    }

    return {
      tokenId,
      ok: tokenError === null,
      error: tokenError,
      metadataCid: existingMetadataCid,
      certificateCid: existingCertificateCid,
      metadataMatched,
      certificateMatched,
    };
  });

  const matchingMetadataTokenIds = [];
  const matchingCertificateTokenIds = [];
  const matches = [];
  const matchedMetaCidSet = new Set();
  const matchedCertCidSet = new Set();
  let failedTokens = 0;

  for (const entry of scanEntries) {
    if (!entry.ok) {
      failedTokens += 1;
      errors.push(entry.error);
    }
    if (entry.metadataMatched || entry.certificateMatched) {
      const reasons = [];
      if (entry.metadataMatched) {
        matchingMetadataTokenIds.push(entry.tokenId);
        matchedMetaCidSet.add(entry.metadataCid);
        reasons.push("identical_metadata_cid");
      }
      if (entry.certificateMatched) {
        matchingCertificateTokenIds.push(entry.tokenId);
        matchedCertCidSet.add(entry.certificateCid);
        reasons.push("identical_certificate_cid");
      }
      matches.push({
        tokenId: entry.tokenId,
        reasons,
        metadataCid: entry.metadataCid,
        certificateCid: entry.certificateCid,
      });
    }
  }

  const reasons = [];
  if (matchingMetadataTokenIds.length > 0) {
    reasons.push("identical_metadata_cid");
  }
  if (matchingCertificateTokenIds.length > 0) {
    reasons.push("identical_certificate_cid");
  }

  const matchingTokenIds = [
    ...new Set([...matchingMetadataTokenIds, ...matchingCertificateTokenIds]),
  ];
  const isDuplicate = matchingTokenIds.length > 0;
  const verificationComplete =
    proposedMetadataResolved && failedTokens === 0 && errors.length === 0;

  let reason = null;
  if (reasons.length === 2) {
    reason =
      "Potential duplicate detected: matching metadata CID and matching ownership certificate CID";
  } else if (reasons[0] === "identical_metadata_cid") {
    reason = "Potential duplicate detected: identical metadata CID already minted";
  } else if (reasons[0] === "identical_certificate_cid") {
    reason =
      "Potential duplicate detected: identical ownership certificate CID found in another asset";
  } else if (!verificationComplete) {
    reason =
      "Verification incomplete: some metadata or contract checks failed; uniqueness cannot be guaranteed";
  }

  let status = "no_duplicate_found";
  if (isDuplicate) {
    status = "duplicate_detected";
  } else if (!verificationComplete) {
    status = "incomplete";
  }

  return {
    isDuplicate,
    status,
    reason,
    reasons,
    advisoryWarning: isDuplicate
      ? "Advisory warning only: matching IPFS CIDs do not automatically prove fraudulent ownership."
      : null,
    proposedMetadataCid: normalizedProposedCid,
    proposedCertificateCid,
    matchingTokenIds,
    matchingMetadataTokenIds,
    matchingCertificateTokenIds,
    matchingCids: {
      metadataCids: [...matchedMetaCidSet],
      certificateCids: [...matchedCertCidSet],
    },
    matches,
    verificationComplete,
    totalMinted: toTokenIdLabel(totalMintedBigInt),
    scannedTokens: scanEntries.length - failedTokens,
    failedTokens,
    cacheHits,
    metadataRequests,
    errors,
  };
}
