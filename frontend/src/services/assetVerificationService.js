/**
 * Read-only Asset Verification Service (IPFS CID & Ownership Certificate Detection)
 *
 * Compares a proposed TrustBid asset metadata CID and its optional ownership
 * certificate CID against previously minted AssetNFT tokens (`totalMinted()`,
 * `tokenURI(tokenId)` starting at tokenId 1).
 *
 * Security & Design Guarantees:
 * - Advisory only: TrustBid minting and auction creation remain permissionless.
 * - Never blindly fetches arbitrary URLs embedded inside NFT metadata; all IPFS
 *   reads go exclusively through a validated, configurable trusted gateway.
 * - Uses `multiformats` CID parsing and canonical CIDv1 normalization so
 *   equivalent representations (`ipfs://`, `/ipfs/`, CIDv0, CIDv1 base32/upper/
 *   base58btc/base16/base36) compare consistently.
 * - Never flags duplicates solely on matching `image` fields.
 * - Deduplicates repeated metadata CID fetches, bounds concurrency, enforces
 *   end-to-end request timeouts, and never reports incomplete scans as unique.
 */
import { CID } from "multiformats/cid";
import { base16, base16upper } from "multiformats/bases/base16";
import { base32, base32upper } from "multiformats/bases/base32";
import { base36, base36upper } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";
import { base64url } from "multiformats/bases/base64";

const CID_DECODER = base32.decoder
  .or(base32upper.decoder)
  .or(base58btc.decoder)
  .or(base16.decoder)
  .or(base16upper.decoder)
  .or(base36.decoder)
  .or(base36upper.decoder)
  .or(base64url.decoder);

export const DEFAULT_IPFS_GATEWAY = "https://gateway.pinata.cloud";
export const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
export const DEFAULT_MAX_CONCURRENCY = 5;

export const DUPLICATE_REASONS = Object.freeze({
  METADATA_CID_MATCH: "METADATA_CID_MATCH",
  CERTIFICATE_CID_MATCH: "CERTIFICATE_CID_MATCH",
});

const SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;

function hasControlOrWhitespace(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return /\s/.test(value);
}

function getConfiguredEnvGateway() {
  try {
    return import.meta?.env?.VITE_IPFS_GATEWAY ?? "";
  } catch {
    return "";
  }
}

/**
 * Validates and normalizes a trusted IPFS gateway base URL.
 * Strips trailing `/ipfs` or `/` segments so callers consistently build
 * `<gatewayBase>/ipfs/<cid>`. Rejects non-HTTP(S) protocols, credentials,
 * query strings, and fragments.
 */
export function getTrustedIpfsGateway(gatewayUrl) {
  const raw =
    typeof gatewayUrl === "string" && gatewayUrl.trim()
      ? gatewayUrl.trim()
      : getConfiguredEnvGateway().trim() || DEFAULT_IPFS_GATEWAY;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { valid: false, baseUrl: null, error: "Trusted IPFS gateway URL is invalid" };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      valid: false,
      baseUrl: null,
      error: "Trusted IPFS gateway must use https:// or http://",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      valid: false,
      baseUrl: null,
      error: "Trusted IPFS gateway URL must not contain credentials",
    };
  }

  if (parsed.search || parsed.hash) {
    return {
      valid: false,
      baseUrl: null,
      error: "Trusted IPFS gateway URL must not contain query parameters or fragments",
    };
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname === "/ipfs" || pathname.endsWith("/ipfs")) {
    pathname = pathname.slice(0, -"/ipfs".length);
  }

  return {
    valid: true,
    baseUrl: `${parsed.origin}${pathname}`,
    error: null,
  };
}

/**
 * Parses and validates an IPFS CID or IPFS URI (`<cid>`, `ipfs://<cid>`,
 * `ipfs://ipfs/<cid>`, `/ipfs/<cid>`, or `ipfs/<cid>`, with optional safe subpath).
 * Rejects arbitrary HTTP(S) URLs, query strings, fragments, and path traversal.
 */
export function parseIpfsReference(input) {
  if (typeof input !== "string") {
    return { valid: false, error: "IPFS reference must be a string" };
  }

  const trimmed = input.trim();
  if (!trimmed) {
    return { valid: false, error: "IPFS reference must be non-empty" };
  }

  if (hasControlOrWhitespace(trimmed)) {
    return {
      valid: false,
      error: "IPFS reference must not contain whitespace or control characters",
    };
  }

  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
    return {
      valid: false,
      error: "IPFS reference must not contain query parameters, fragments, or backslashes",
    };
  }

  let remainder = trimmed;
  const schemeMatch = remainder.match(SCHEME_PATTERN);
  if (schemeMatch) {
    if (schemeMatch[1].toLowerCase() !== "ipfs") {
      return {
        valid: false,
        error: `Unsupported URI scheme "${schemeMatch[1]}://"; only IPFS CIDs and ipfs:// or /ipfs/ references are allowed`,
      };
    }
    remainder = remainder.slice(schemeMatch[0].length);
    if (/^ipfs\//i.test(remainder)) {
      remainder = remainder.slice("ipfs/".length);
    }
  } else if (/^\/ipfs\//i.test(remainder)) {
    remainder = remainder.slice("/ipfs/".length);
  } else if (/^ipfs\//i.test(remainder)) {
    remainder = remainder.slice("ipfs/".length);
  }

  if (!remainder || remainder.startsWith("/")) {
    return { valid: false, error: "IPFS reference is missing a valid CID" };
  }

  const slashIndex = remainder.indexOf("/");
  const cidPart = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
  const rawSubpath = slashIndex === -1 ? "" : remainder.slice(slashIndex + 1);

  let normalizedSubpath = "";
  if (rawSubpath) {
    const cleaned = rawSubpath.replace(/\/+$/, "");
    if (cleaned) {
      const segments = cleaned.split("/");
      if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
        return { valid: false, error: "IPFS subpath contains invalid path segments" };
      }
      normalizedSubpath = `/${segments.join("/")}`;
    }
  }

  let parsedCid;
  try {
    parsedCid = CID.parse(cidPart, CID_DECODER);
  } catch {
    return { valid: false, error: `Invalid IPFS CID: "${cidPart}"` };
  }

  if (!parsedCid.multihash?.digest || parsedCid.multihash.digest.length === 0) {
    return { valid: false, error: `Invalid CID multihash digest: "${cidPart}"` };
  }

  const canonicalCid = parsedCid.toV1().toString();
  const canonicalKey = `${canonicalCid}${normalizedSubpath}`;

  return {
    valid: true,
    cid: parsedCid,
    version: parsedCid.version,
    rawCid: cidPart,
    canonicalCid,
    subpath: normalizedSubpath,
    canonicalKey,
    canonicalUri: `ipfs://${canonicalKey}`,
    error: null,
  };
}

/**
 * Returns true if the input is a valid supported IPFS CID or IPFS URI.
 */
export function isValidIpfsCid(input) {
  return parseIpfsReference(input).valid;
}

/**
 * Normalizes any supported CID/IPFS URI representation into its canonical
 * CIDv1 base32 lowercase key (plus safe subpath if present), or null if invalid.
 */
export function normalizeIpfsCid(input) {
  const parsed = parseIpfsReference(input);
  return parsed.valid ? parsed.canonicalKey : null;
}

/**
 * Returns true when both inputs parse as valid IPFS references and resolve to
 * the exact same canonical CIDv1 key.
 */
export function areEquivalentIpfsCids(cidA, cidB) {
  const parsedA = parseIpfsReference(cidA);
  const parsedB = parseIpfsReference(cidB);
  return parsedA.valid && parsedB.valid && parsedA.canonicalKey === parsedB.canonicalKey;
}

/**
 * Builds a trusted gateway fetch URL for a validated IPFS reference.
 * Throws if either the CID/URI or trusted gateway URL is invalid.
 */
export function buildIpfsGatewayUrl(cidOrUri, gatewayUrl) {
  const gateway = getTrustedIpfsGateway(gatewayUrl);
  if (!gateway.valid) {
    throw new Error(gateway.error);
  }
  const parsed = parseIpfsReference(cidOrUri);
  if (!parsed.valid) {
    throw new Error(parsed.error);
  }
  return `${gateway.baseUrl}/ipfs/${parsed.canonicalKey}`;
}

function parseTotalMinted(rawTotal) {
  if (typeof rawTotal === "bigint") {
    if (rawTotal < 0n || rawTotal > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { valid: false, value: 0, error: "Contract totalMinted() returned an out-of-range bigint" };
    }
    return { valid: true, value: Number(rawTotal), error: null };
  }

  if (typeof rawTotal === "number") {
    if (!Number.isInteger(rawTotal) || rawTotal < 0 || !Number.isSafeInteger(rawTotal)) {
      return { valid: false, value: 0, error: "Contract totalMinted() returned an invalid number" };
    }
    return { valid: true, value: rawTotal, error: null };
  }

  if (typeof rawTotal === "string" && /^\d+$/.test(rawTotal.trim())) {
    const parsed = Number(rawTotal.trim());
    if (!Number.isSafeInteger(parsed)) {
      return { valid: false, value: 0, error: "Contract totalMinted() exceeds MAX_SAFE_INTEGER" };
    }
    return { valid: true, value: parsed, error: null };
  }

  return { valid: false, value: 0, error: "Contract totalMinted() returned an unsupported type" };
}

async function mapWithConcurrency(items, concurrencyLimit, worker) {
  const results = new Array(items.length);
  if (items.length === 0) {
    return results;
  }

  let nextIndex = 0;
  const workerCount = Math.min(concurrencyLimit, items.length);

  async function runWorker() {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function extractOptionalString(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function parseCertificateField(rawCertificate) {
  if (rawCertificate === undefined || rawCertificate === null) {
    return { certificateCid: null, error: null };
  }

  if (typeof rawCertificate === "string" && rawCertificate.trim() === "") {
    return { certificateCid: null, error: null };
  }

  if (typeof rawCertificate !== "string") {
    return {
      certificateCid: null,
      error: "Metadata certificate field must be an IPFS CID/URI string or null",
    };
  }

  const parsed = parseIpfsReference(rawCertificate);
  if (!parsed.valid) {
    return {
      certificateCid: null,
      error: `Invalid ownership certificate CID: ${parsed.error}`,
    };
  }

  return { certificateCid: parsed.canonicalKey, error: null };
}

function parseAssetMetadataObject(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      ok: false,
      code: "INVALID_METADATA_SHAPE",
      message: "Asset metadata JSON must be a plain object",
      metadata: null,
      certificateCid: null,
    };
  }

  const { certificateCid, error: certificateError } = parseCertificateField(
    payload.certificate
  );

  const normalizedMetadata = {
    name: extractOptionalString(payload.name),
    description: extractOptionalString(payload.description),
    image: extractOptionalString(payload.image),
    certificate: extractOptionalString(payload.certificate),
    inspectionReport: extractOptionalString(payload.inspectionReport),
  };

  if (certificateError) {
    return {
      ok: false,
      code: "INVALID_CERTIFICATE_CID",
      message: certificateError,
      metadata: normalizedMetadata,
      certificateCid: null,
    };
  }

  return {
    ok: true,
    code: null,
    message: null,
    metadata: normalizedMetadata,
    certificateCid,
  };
}

/**
 * Fetches and validates an IPFS metadata JSON document exclusively from the
 * configured trusted gateway under an end-to-end timeout covering both
 * headers and response body parsing.
 */
async function fetchMetadataFromTrustedGateway(gatewayBaseUrl, canonicalKey, { fetchFn, timeoutMs }) {
  const url = `${gatewayBaseUrl}/ipfs/${canonicalKey}`;
  const controller = new AbortController();
  const { signal } = controller;

  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const timeoutError = new Error(
        `IPFS gateway request timed out after ${timeoutMs}ms for CID ${canonicalKey}`
      );
      timeoutError.name = "TimeoutError";
      reject(timeoutError);
    }, timeoutMs);
  });

  const workPromise = (async () => {
    const response = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
    });

    if (!response || typeof response.ok !== "boolean") {
      return {
        ok: false,
        code: "GATEWAY_INVALID_RESPONSE",
        message: `IPFS gateway returned an invalid response object for CID ${canonicalKey}`,
        metadata: null,
        certificateCid: null,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        code: "GATEWAY_HTTP_ERROR",
        message: `IPFS gateway returned HTTP ${response.status} for CID ${canonicalKey}`,
        metadata: null,
        certificateCid: null,
      };
    }

    let rawText;
    if (typeof response.text === "function") {
      rawText = await response.text();
    } else if (typeof response.json === "function") {
      const jsonObj = await response.json();
      return parseAssetMetadataObject(jsonObj);
    } else {
      return {
        ok: false,
        code: "GATEWAY_INVALID_RESPONSE",
        message: `IPFS gateway response body is unreadable for CID ${canonicalKey}`,
        metadata: null,
        certificateCid: null,
      };
    }

    let parsedJson;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        code: "INVALID_METADATA_JSON",
        message: `IPFS metadata for CID ${canonicalKey} is not valid JSON`,
        metadata: null,
        certificateCid: null,
      };
    }

    return parseAssetMetadataObject(parsedJson);
  })();

  // Prevent unhandled rejection if timeout settles first while work rejects later.
  workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } catch (error) {
    if (
      signal.aborted ||
      error?.name === "AbortError" ||
      error?.name === "TimeoutError"
    ) {
      return {
        ok: false,
        code: "GATEWAY_TIMEOUT",
        message: `IPFS gateway request timed out for CID ${canonicalKey}`,
        metadata: null,
        certificateCid: null,
      };
    }

    return {
      ok: false,
      code: "GATEWAY_NETWORK_ERROR",
      message: error?.message || `Failed to fetch IPFS metadata for CID ${canonicalKey}`,
      metadata: null,
      certificateCid: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

function createBaseResult({
  rawMetadataCid,
  normalizedMetadataCid = null,
  totalMinted = 0,
}) {
  return {
    isDuplicate: false,
    scanComplete: false,
    isVerifiedUnique: false,
    advisoryOnly: true,
    reasons: [],
    reasonMessages: [],
    matchingTokenIds: [],
    matchingCids: {
      metadataCids: [],
      certificateCids: [],
    },
    matches: [],
    proposed: {
      rawMetadataCid: typeof rawMetadataCid === "string" ? rawMetadataCid : String(rawMetadataCid ?? ""),
      normalizedMetadataCid,
      normalizedCertificateCid: null,
      metadata: null,
    },
    totalMinted,
    scannedTokens: 0,
    failedTokens: 0,
    uniqueMetadataRequests: 0,
    errors: [],
  };
}

function finalizeResult(result) {
  const uniqueTokenIds = [...new Set(result.matches.map((m) => m.tokenId))].sort((a, b) => a - b);
  const uniqueReasons = [...new Set(result.matches.map((m) => m.reason))];
  const uniqueReasonMessages = [...new Set(result.matches.map((m) => m.reasonMessage))];

  const metadataCids = [
    ...new Set(
      result.matches
        .filter((m) => m.reason === DUPLICATE_REASONS.METADATA_CID_MATCH && m.metadataCid)
        .map((m) => m.metadataCid)
    ),
  ];
  const certificateCids = [
    ...new Set(
      result.matches
        .filter((m) => m.reason === DUPLICATE_REASONS.CERTIFICATE_CID_MATCH && m.certificateCid)
        .map((m) => m.certificateCid)
    ),
  ];

  result.matchingTokenIds = uniqueTokenIds;
  result.reasons = uniqueReasons;
  result.reasonMessages = uniqueReasonMessages;
  result.matchingCids = {
    metadataCids,
    certificateCids,
  };
  result.isDuplicate = result.matches.length > 0;
  result.scanComplete = result.errors.length === 0 && result.failedTokens === 0;
  result.isVerifiedUnique = result.scanComplete && !result.isDuplicate;
  return result;
}

/**
 * Verifies a proposed asset's metadata CID against existing AssetNFT tokens on-chain.
 *
 * @param {string} proposedMetadataCid - Proposed IPFS CID or IPFS URI (`ipfs://...`, `/ipfs/...`, or raw CID).
 * @param {{ totalMinted: () => Promise<bigint|number|string>, tokenURI: (tokenId: number) => Promise<string> }} assetNftContract
 * @param {{
 *   gatewayUrl?: string,
 *   timeoutMs?: number,
 *   concurrency?: number,
 *   fetchFn?: typeof fetch,
 * }} [options]
 * @returns {Promise<object>} Structured verification summary with duplicate flags, reasons, token IDs, matching CIDs, and scan completeness.
 */
export async function verifyAssetRegistration(
  proposedMetadataCid,
  assetNftContract,
  options = {}
) {
  const parsedProposed = parseIpfsReference(proposedMetadataCid);
  const result = createBaseResult({
    rawMetadataCid: proposedMetadataCid,
    normalizedMetadataCid: parsedProposed.valid ? parsedProposed.canonicalKey : null,
  });

  if (!parsedProposed.valid) {
    result.errors.push({
      scope: "input",
      tokenId: null,
      cid: null,
      code: "INVALID_PROPOSED_CID",
      message: parsedProposed.error,
    });
    return finalizeResult(result);
  }

  const gateway = getTrustedIpfsGateway(options.gatewayUrl);
  if (!gateway.valid) {
    result.errors.push({
      scope: "input",
      tokenId: null,
      cid: parsedProposed.canonicalKey,
      code: "INVALID_GATEWAY_URL",
      message: gateway.error,
    });
    return finalizeResult(result);
  }

  if (
    !assetNftContract ||
    typeof assetNftContract.totalMinted !== "function" ||
    typeof assetNftContract.tokenURI !== "function"
  ) {
    result.errors.push({
      scope: "contract",
      tokenId: null,
      cid: parsedProposed.canonicalKey,
      code: "INVALID_CONTRACT",
      message: "AssetNFT contract instance must provide totalMinted() and tokenURI(tokenId)",
    });
    return finalizeResult(result);
  }

  const fetchFn = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    result.errors.push({
      scope: "input",
      tokenId: null,
      cid: parsedProposed.canonicalKey,
      code: "FETCH_UNAVAILABLE",
      message: "No fetch implementation available for IPFS gateway requests",
    });
    return finalizeResult(result);
  }

  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  const concurrency =
    Number.isInteger(options.concurrency) && options.concurrency > 0
      ? options.concurrency
      : DEFAULT_MAX_CONCURRENCY;

  let rawTotalMinted;
  try {
    rawTotalMinted = await assetNftContract.totalMinted();
  } catch (error) {
    result.errors.push({
      scope: "contract",
      tokenId: null,
      cid: parsedProposed.canonicalKey,
      code: "CONTRACT_CALL_FAILED",
      message: error?.message || "Failed to query totalMinted() from AssetNFT contract",
    });
    return finalizeResult(result);
  }

  const totalMintedCheck = parseTotalMinted(rawTotalMinted);
  if (!totalMintedCheck.valid) {
    result.errors.push({
      scope: "contract",
      tokenId: null,
      cid: parsedProposed.canonicalKey,
      code: "CONTRACT_INVALID_RESPONSE",
      message: totalMintedCheck.error,
    });
    return finalizeResult(result);
  }

  const totalMinted = totalMintedCheck.value;
  result.totalMinted = totalMinted;

  if (totalMinted === 0) {
    return finalizeResult(result);
  }

  // Deduplicated in-flight/completed metadata fetch cache keyed by canonical CIDv1.
  const metadataCache = new Map();
  let uniqueMetadataRequests = 0;

  function getMetadataCached(canonicalKey) {
    if (!metadataCache.has(canonicalKey)) {
      uniqueMetadataRequests += 1;
      const promise = fetchMetadataFromTrustedGateway(gateway.baseUrl, canonicalKey, {
        fetchFn,
        timeoutMs,
      });
      metadataCache.set(canonicalKey, promise);
    }
    return metadataCache.get(canonicalKey);
  }

  // AssetNFT uses 1-based sequential token IDs from 1 to totalMinted.
  const tokenIds = Array.from({ length: totalMinted }, (_, index) => index + 1);

  // Kick off proposed metadata fetch alongside bounded on-chain tokenURI reads.
  const proposedMetadataPromise = getMetadataCached(parsedProposed.canonicalKey);

  const tokenRecords = await mapWithConcurrency(tokenIds, concurrency, async (tokenId) => {
    let rawUri;
    try {
      rawUri = await assetNftContract.tokenURI(tokenId);
    } catch (error) {
      return {
        tokenId,
        ok: false,
        code: "TOKEN_URI_CALL_FAILED",
        message: error?.message || `Failed to retrieve tokenURI(${tokenId})`,
        rawUri: null,
        metadataCid: null,
      };
    }

    const parsedUri = parseIpfsReference(rawUri);
    if (!parsedUri.valid) {
      return {
        tokenId,
        ok: false,
        code: "INVALID_TOKEN_URI",
        message: `Token #${tokenId} has invalid tokenURI: ${parsedUri.error}`,
        rawUri: typeof rawUri === "string" ? rawUri : String(rawUri ?? ""),
        metadataCid: null,
      };
    }

    return {
      tokenId,
      ok: true,
      code: null,
      message: null,
      rawUri,
      metadataCid: parsedUri.canonicalKey,
    };
  });

  const nonMatchingValidTokens = [];

  for (const record of tokenRecords) {
    if (!record.ok) {
      result.failedTokens += 1;
      result.errors.push({
        scope: "token_uri",
        tokenId: record.tokenId,
        cid: null,
        code: record.code,
        message: record.message,
      });
      continue;
    }

    if (record.metadataCid === parsedProposed.canonicalKey) {
      result.scannedTokens += 1;
      result.matches.push({
        tokenId: record.tokenId,
        reason: DUPLICATE_REASONS.METADATA_CID_MATCH,
        reasonMessage: `Metadata CID matches existing AssetNFT #${record.tokenId}`,
        metadataCid: record.metadataCid,
        certificateCid: null,
        tokenUri: record.rawUri,
      });
    } else {
      nonMatchingValidTokens.push(record);
    }
  }

  const proposedMetadataResult = await proposedMetadataPromise;
  result.proposed.metadata = proposedMetadataResult.metadata;
  result.proposed.normalizedCertificateCid = proposedMetadataResult.certificateCid;

  if (!proposedMetadataResult.ok) {
    result.errors.push({
      scope: "proposed_metadata",
      tokenId: null,
      cid: parsedProposed.canonicalKey,
      code: proposedMetadataResult.code,
      message: proposedMetadataResult.message,
    });
    result.uniqueMetadataRequests = uniqueMetadataRequests;
    return finalizeResult(result);
  }

  // Enrich exact metadata matches with the proposed certificate CID when available.
  if (proposedMetadataResult.certificateCid) {
    for (const match of result.matches) {
      if (match.reason === DUPLICATE_REASONS.METADATA_CID_MATCH) {
        match.certificateCid = proposedMetadataResult.certificateCid;
      }
    }
  }

  // If proposed asset has no ownership certificate, non-matching metadata tokens
  // cannot collide on certificate CID, so they are complete without extra fetches.
  if (!proposedMetadataResult.certificateCid) {
    result.scannedTokens += nonMatchingValidTokens.length;
  } else if (nonMatchingValidTokens.length > 0) {
    const uniqueTokenMetadataCids = [
      ...new Set(nonMatchingValidTokens.map((token) => token.metadataCid)),
    ];

    const fetchedEntries = await mapWithConcurrency(
      uniqueTokenMetadataCids,
      concurrency,
      async (cid) => [cid, await getMetadataCached(cid)]
    );

    const resolvedByCid = new Map(fetchedEntries);

    for (const token of nonMatchingValidTokens) {
      const metaResult = resolvedByCid.get(token.metadataCid);
      if (!metaResult || !metaResult.ok) {
        result.failedTokens += 1;
        result.errors.push({
          scope: "token_metadata",
          tokenId: token.tokenId,
          cid: token.metadataCid,
          code: metaResult?.code || "METADATA_FETCH_FAILED",
          message: metaResult?.message || `Failed to load metadata for AssetNFT #${token.tokenId}`,
        });
        continue;
      }

      result.scannedTokens += 1;

      if (
        metaResult.certificateCid &&
        metaResult.certificateCid === proposedMetadataResult.certificateCid
      ) {
        result.matches.push({
          tokenId: token.tokenId,
          reason: DUPLICATE_REASONS.CERTIFICATE_CID_MATCH,
          reasonMessage: `Ownership certificate CID matches existing AssetNFT #${token.tokenId}`,
          metadataCid: token.metadataCid,
          certificateCid: metaResult.certificateCid,
          tokenUri: token.rawUri,
        });
      }
    }
  }

  result.uniqueMetadataRequests = uniqueMetadataRequests;
  return finalizeResult(result);
}
