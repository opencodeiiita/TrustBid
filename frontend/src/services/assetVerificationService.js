/**
 * TrustBid asset verification service.
 *
 * Read-only, advisory duplicate detection for asset registrations. It compares a
 * proposed asset's metadata CID and ownership certificate CID against every
 * AssetNFT that was already minted, and reports potential duplicates so the UI can
 * warn a seller before an auction is created.
 *
 * Design constraints (see issue #146):
 * - Read-only: this module never mints, never writes to IPFS and never unpins.
 *   Minting and auction creation stay permissionless; nothing here can block them.
 * - Contract access is injected. No deployed address is hardcoded, so the same
 *   service works on localhost, a testnet or mainnet.
 * - Metadata is fetched through one configured trusted IPFS gateway only. URLs
 *   found inside NFT metadata (image, certificate, inspectionReport) are parsed
 *   for CIDs and never fetched, so a hostile metadata record cannot make the app
 *   call an arbitrary host.
 * - A scan that could not finish is never reported as "unique". The result carries
 *   a verdict of "duplicate", "unique" or "inconclusive" plus the failure list.
 * - Identical metadata CIDs are fetched once and shared, and gateway requests are
 *   bounded by a concurrency limit.
 *
 * What this cannot do: a CID comparison proves that two registrations point at the
 * same bytes. It does not prove who owns an asset, and it cannot detect a document
 * that was re-uploaded with edits. An identical ownership certificate is therefore
 * a warning, not a fraud finding, and an identical photograph alone is never
 * treated as a duplicate.
 */

import { ethers } from "ethers";
import { CID } from "multiformats/cid";
import { base32, base32upper } from "multiformats/bases/base32";
import { base58btc } from "multiformats/bases/base58";

/** Minimal read-only AssetNFT surface used by this service. */
export const ASSET_NFT_ABI = Object.freeze([
  "function totalMinted() view returns (uint256)",
  "function tokenURI(uint256 tokenId) view returns (string)",
]);

/**
 * Default trusted gateway. TrustBid pins through Pinata, so Pinata's public
 * gateway is the default. Callers should pass their own gateway when they have one.
 */
export const DEFAULT_TRUSTED_IPFS_GATEWAY = "https://gateway.pinata.cloud/ipfs/";

/** Per-request gateway timeout. */
export const DEFAULT_METADATA_TIMEOUT_MS = 10000;

/** Maximum number of gateway requests in flight at once. */
export const DEFAULT_FETCH_CONCURRENCY = 4;

/** Multibase decoders accepted for CID input: base32, base32 upper and base58btc. */
const CID_DECODER = base32.decoder.or(base32upper.decoder).or(base58btc.decoder);
const IPFS_SCHEME_PATTERN = /^ipfs:\/\//i;
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
const GATEWAY_PATH_PATTERN = /\/ipfs\/([^/?#]+)/i;

/** Verification outcomes. */
export const VERDICT = Object.freeze({
  DUPLICATE: "duplicate",
  UNIQUE: "unique",
  INCONCLUSIVE: "inconclusive",
});

/** Reasons reported when a duplicate is detected. */
export const DUPLICATE_REASON = Object.freeze({
  METADATA_CID: "metadata_cid",
  CERTIFICATE_CID: "certificate_cid",
  METADATA_AND_CERTIFICATE_CID: "metadata_and_certificate_cid",
});

/** Error codes raised by this service. */
export const VERIFICATION_ERROR = Object.freeze({
  INVALID_CONTRACT: "INVALID_CONTRACT",
  INVALID_METADATA_CID: "INVALID_METADATA_CID",
  INVALID_CERTIFICATE_CID: "INVALID_CERTIFICATE_CID",
  INVALID_GATEWAY: "INVALID_GATEWAY",
  SCAN_FAILED: "SCAN_FAILED",
  GATEWAY_TIMEOUT: "GATEWAY_TIMEOUT",
  GATEWAY_HTTP_ERROR: "GATEWAY_HTTP_ERROR",
  GATEWAY_REQUEST_FAILED: "GATEWAY_REQUEST_FAILED",
  INVALID_METADATA_JSON: "INVALID_METADATA_JSON",
  UNSUPPORTED_METADATA_URI: "UNSUPPORTED_METADATA_URI",
  INVALID_TOKEN_URI_CID: "INVALID_TOKEN_URI_CID",
  INVALID_CERTIFICATE_CID_IN_METADATA: "INVALID_CERTIFICATE_CID_IN_METADATA",
});

/**
 * Error type used for every failure this service raises on purpose.
 */
export class AssetVerificationError extends Error {
  /**
   * @param {string} message Human readable message.
   * @param {string} code One of {@link VERIFICATION_ERROR}.
   */
  constructor(message, code = "VERIFICATION_ERROR") {
    super(message);
    this.name = "AssetVerificationError";
    this.code = code;
  }
}

/**
 * Pulls the CID text out of an `ipfs://` URI, a bare CID, or a gateway style URL
 * such as `https://<gateway>/ipfs/<cid>`. Returns null when no CID can be found.
 * The host of a gateway URL is never used; only the CID in its path is kept.
 *
 * @param {unknown} value Candidate URI or CID.
 * @returns {string|null}
 */
export function extractCidString(value) {
  if (typeof value !== "string") {
    return null;
  }

  let raw = value.trim();
  if (!raw) {
    return null;
  }

  if (IPFS_SCHEME_PATTERN.test(raw)) {
    raw = raw.replace(IPFS_SCHEME_PATTERN, "");
    // `ipfs://ipfs/<cid>` shows up in the wild; drop the repeated segment.
    if (/^ipfs\//i.test(raw)) {
      raw = raw.slice("ipfs/".length);
    }
  } else if (URL_SCHEME_PATTERN.test(raw)) {
    const match = raw.match(GATEWAY_PATH_PATTERN);
    return match ? match[1] : null;
  }

  raw = raw.split(/[?#]/)[0];
  raw = raw.replace(/^\/+/, "");
  const segment = raw.split("/")[0];
  return segment || null;
}

/**
 * Validates and normalises a CID to one canonical string so equivalent
 * representations compare equal: CIDv0 base58, CIDv1 base32 (any case) and
 * `ipfs://` prefixed forms all reduce to the lowercase base32 CIDv1 form.
 *
 * @param {unknown} value CID or IPFS URI.
 * @returns {string|null} Canonical CID, or null when the input is not a valid CID.
 */
export function normalizeCid(value) {
  const candidate = extractCidString(value);
  if (!candidate) {
    return null;
  }

  try {
    const parsed = CID.parse(candidate, CID_DECODER);
    return parsed.toV1().toString(base32);
  } catch {
    return null;
  }
}

/**
 * True when the value parses as a supported CID.
 *
 * @param {unknown} value CID or IPFS URI.
 * @returns {boolean}
 */
export function isValidCid(value) {
  return normalizeCid(value) !== null;
}

/**
 * Normalises the trusted gateway into a base URL ending with a single slash.
 *
 * @param {string} gateway Gateway URL.
 * @returns {string}
 * @throws {AssetVerificationError} When the gateway is not an http(s) URL.
 */
export function normalizeGatewayUrl(gateway) {
  if (typeof gateway !== "string" || !gateway.trim()) {
    throw new AssetVerificationError(
      "A trusted IPFS gateway URL is required to resolve metadata",
      VERIFICATION_ERROR.INVALID_GATEWAY
    );
  }

  let parsed;
  try {
    parsed = new URL(gateway.trim());
  } catch {
    throw new AssetVerificationError(
      `Trusted IPFS gateway is not a valid URL: ${gateway}`,
      VERIFICATION_ERROR.INVALID_GATEWAY
    );
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new AssetVerificationError(
      `Trusted IPFS gateway must use http or https, received ${parsed.protocol}`,
      VERIFICATION_ERROR.INVALID_GATEWAY
    );
  }

  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path}/`;
}

/**
 * Reads the ownership certificate CID out of a metadata record.
 *
 * @param {Record<string, unknown>|null|undefined} metadata Asset metadata.
 * @returns {{present: boolean, invalid: boolean, cid: string|null, raw: unknown}}
 */
export function extractCertificateCid(metadata) {
  const raw = metadata && typeof metadata === "object" ? metadata.certificate : undefined;

  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return { present: false, invalid: false, cid: null, raw };
  }

  const cid = normalizeCid(raw);
  if (!cid) {
    return { present: true, invalid: true, cid: null, raw };
  }

  return { present: true, invalid: false, cid, raw };
}

/**
 * Fetches and parses one metadata document through the trusted gateway.
 *
 * @param {string} cid Canonical metadata CID.
 * @param {{gateway: string, fetchImpl: Function, timeoutMs: number}} options
 * @returns {Promise<Record<string, unknown>>}
 */
async function fetchMetadataJson(cid, { gateway, fetchImpl, timeoutMs }) {
  const url = `${gateway}${cid}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });

    if (!response || typeof response !== "object") {
      throw new AssetVerificationError(
        "IPFS gateway returned no response",
        VERIFICATION_ERROR.GATEWAY_REQUEST_FAILED
      );
    }

    if (!response.ok) {
      throw new AssetVerificationError(
        `IPFS gateway responded with HTTP ${response.status}`,
        VERIFICATION_ERROR.GATEWAY_HTTP_ERROR
      );
    }

    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AssetVerificationError(
        "IPFS metadata is not valid JSON",
        VERIFICATION_ERROR.INVALID_METADATA_JSON
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AssetVerificationError(
        "IPFS metadata is not a JSON object",
        VERIFICATION_ERROR.INVALID_METADATA_JSON
      );
    }

    return parsed;
  } catch (error) {
    if (error instanceof AssetVerificationError) {
      throw error;
    }
    if (controller.signal.aborted || error?.name === "AbortError") {
      throw new AssetVerificationError(
        `IPFS gateway request timed out after ${timeoutMs}ms`,
        VERIFICATION_ERROR.GATEWAY_TIMEOUT
      );
    }
    throw new AssetVerificationError(
      "IPFS gateway request failed",
      VERIFICATION_ERROR.GATEWAY_REQUEST_FAILED
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `worker` over `items` with at most `limit` promises in flight.
 *
 * @template T, R
 * @param {T[]} items Items to process.
 * @param {number} limit Maximum concurrency.
 * @param {(item: T, index: number) => Promise<R>} worker Per-item worker.
 * @returns {Promise<R[]>} Results in input order.
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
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
 * Clamps the requested concurrency to a sane integer.
 *
 * @param {unknown} value Requested concurrency.
 * @returns {number}
 */
function resolveConcurrency(value) {
  if (!Number.isFinite(value) || value < 1) {
    return DEFAULT_FETCH_CONCURRENCY;
  }
  return Math.max(1, Math.floor(value));
}

/**
 * Verifies whether a proposed asset looks like an existing AssetNFT.
 *
 * @param {object} params
 * @param {string} params.metadataCid Metadata CID (or `ipfs://` URI) of the asset being registered.
 * @param {string|null} [params.certificateCid] Ownership certificate CID of the asset being registered.
 * @param {{totalMinted: Function, tokenURI: Function}} params.assetNftContract Read-only AssetNFT contract
 *        (an ethers v6 Contract, or any object exposing the same two methods).
 * @param {string} [params.gateway] Trusted IPFS gateway base URL.
 * @param {Function} [params.fetchImpl] fetch implementation, injectable for tests.
 * @param {number} [params.timeoutMs] Per-request gateway timeout.
 * @param {number} [params.concurrency] Maximum gateway requests in flight.
 * @param {Map<string, Promise<object>>} [params.metadataCache] Cache of metadata CID to parsed JSON,
 *        reusable across calls so repeated verifications do not refetch.
 * @param {number|null} [params.maxTokenScan] Optional cap on how many tokens to inspect.
 * @returns {Promise<object>} Structured verification result.
 */
export async function verifyAssetUniqueness({
  metadataCid,
  certificateCid = null,
  assetNftContract,
  gateway = DEFAULT_TRUSTED_IPFS_GATEWAY,
  fetchImpl,
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
  concurrency = DEFAULT_FETCH_CONCURRENCY,
  metadataCache,
  maxTokenScan = null,
} = {}) {
  if (
    !assetNftContract ||
    typeof assetNftContract.totalMinted !== "function" ||
    typeof assetNftContract.tokenURI !== "function"
  ) {
    throw new AssetVerificationError(
      "assetNftContract must expose totalMinted() and tokenURI(tokenId)",
      VERIFICATION_ERROR.INVALID_CONTRACT
    );
  }

  const proposedMetadataCid = normalizeCid(metadataCid);
  if (!proposedMetadataCid) {
    throw new AssetVerificationError(
      "Proposed asset metadata CID is missing or invalid",
      VERIFICATION_ERROR.INVALID_METADATA_CID
    );
  }

  let proposedCertificateCid = null;
  const hasProposedCertificate =
    certificateCid !== null &&
    certificateCid !== undefined &&
    !(typeof certificateCid === "string" && !certificateCid.trim());

  if (hasProposedCertificate) {
    proposedCertificateCid = normalizeCid(certificateCid);
    if (!proposedCertificateCid) {
      throw new AssetVerificationError(
        "Proposed ownership certificate CID is invalid",
        VERIFICATION_ERROR.INVALID_CERTIFICATE_CID
      );
    }
  }

  const gatewayUrl = normalizeGatewayUrl(gateway);
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw new AssetVerificationError(
      "No fetch implementation is available to reach the IPFS gateway",
      VERIFICATION_ERROR.GATEWAY_REQUEST_FAILED
    );
  }

  const cache = metadataCache instanceof Map ? metadataCache : new Map();
  const limit = resolveConcurrency(concurrency);

  let total;
  try {
    total = BigInt(await assetNftContract.totalMinted());
  } catch (error) {
    throw new AssetVerificationError(
      `Unable to read totalMinted() from the AssetNFT contract: ${error?.message ?? error}`,
      VERIFICATION_ERROR.SCAN_FAILED
    );
  }

  // AssetNFT mints with `tokenId = ++_nextTokenId`, so IDs are 1..totalMinted.
  let tokenCount = total > 0n ? Number(total) : 0;
  let truncated = false;
  if (Number.isFinite(maxTokenScan) && maxTokenScan > 0 && maxTokenScan < tokenCount) {
    tokenCount = Math.floor(maxTokenScan);
    truncated = true;
  }
  const tokenIds = Array.from({ length: tokenCount }, (_value, index) => index + 1);

  const failures = [];
  const matches = [];
  let verifiedTokenCount = 0;

  const inspectToken = async (tokenId) => {
    let tokenUri;
    try {
      tokenUri = await assetNftContract.tokenURI(tokenId);
    } catch (error) {
      failures.push({
        tokenId,
        stage: "tokenURI",
        code: VERIFICATION_ERROR.SCAN_FAILED,
        message: `tokenURI(${tokenId}) failed: ${error?.message ?? error}`,
      });
      return;
    }

    const existingMetadataCid = normalizeCid(tokenUri);
    if (!existingMetadataCid) {
      const looksLikeUrl = typeof tokenUri === "string" && URL_SCHEME_PATTERN.test(tokenUri.trim());
      failures.push({
        tokenId,
        stage: "tokenURI",
        code: looksLikeUrl
          ? VERIFICATION_ERROR.UNSUPPORTED_METADATA_URI
          : VERIFICATION_ERROR.INVALID_TOKEN_URI_CID,
        message: looksLikeUrl
          ? `tokenURI(${tokenId}) is not an IPFS reference and is not fetched`
          : `tokenURI(${tokenId}) does not contain a valid CID`,
      });
      return;
    }

    const matchedOn = [];
    if (existingMetadataCid === proposedMetadataCid) {
      matchedOn.push("metadataCid");
    }

    let existingCertificateCid = null;

    if (!cache.has(existingMetadataCid)) {
      cache.set(
        existingMetadataCid,
        fetchMetadataJson(existingMetadataCid, {
          gateway: gatewayUrl,
          fetchImpl: doFetch,
          timeoutMs,
        })
      );
    }

    try {
      const metadata = await cache.get(existingMetadataCid);
      verifiedTokenCount += 1;

      const certificate = extractCertificateCid(metadata);
      if (certificate.invalid) {
        failures.push({
          tokenId,
          stage: "certificate",
          code: VERIFICATION_ERROR.INVALID_CERTIFICATE_CID_IN_METADATA,
          message: `Token ${tokenId} metadata has an invalid ownership certificate reference`,
        });
      } else if (certificate.cid) {
        existingCertificateCid = certificate.cid;
        if (proposedCertificateCid && certificate.cid === proposedCertificateCid) {
          matchedOn.push("certificateCid");
        }
      }
    } catch (error) {
      // One unavailable metadata document must not stop the whole scan, and the
      // metadata CID comparison above still stands.
      failures.push({
        tokenId,
        stage: "metadata",
        code: error?.code || VERIFICATION_ERROR.GATEWAY_REQUEST_FAILED,
        message: error?.message || "Metadata could not be retrieved",
      });
    }

    if (matchedOn.length > 0) {
      matches.push({
        tokenId,
        metadataCid: existingMetadataCid,
        certificateCid: existingCertificateCid,
        matchedOn,
      });
    }
  };

  await mapWithConcurrency(tokenIds, limit, inspectToken);

  matches.sort((a, b) => a.tokenId - b.tokenId);

  const matchingTokenIds = matches.map((match) => match.tokenId);
  const matchingMetadataCids = [...new Set(matches.filter((m) => m.matchedOn.includes("metadataCid")).map((m) => m.metadataCid))];
  const matchingCertificateCids = [
    ...new Set(matches.filter((m) => m.matchedOn.includes("certificateCid")).map((m) => m.certificateCid)),
  ];

  const metadataMatched = matchingMetadataCids.length > 0;
  const certificateMatched = matchingCertificateCids.length > 0;

  let reason = null;
  if (metadataMatched && certificateMatched) {
    reason = DUPLICATE_REASON.METADATA_AND_CERTIFICATE_CID;
  } else if (metadataMatched) {
    reason = DUPLICATE_REASON.METADATA_CID;
  } else if (certificateMatched) {
    reason = DUPLICATE_REASON.CERTIFICATE_CID;
  }

  const metadataIncomplete = failures.some((failure) => failure.stage === "tokenURI");
  const certificateIncomplete = failures.some(
    (failure) =>
      failure.stage === "tokenURI" ||
      failure.stage === "metadata" ||
      failure.stage === "certificate"
  );

  const scanComplete = failures.length === 0 && !truncated;
  const isDuplicate = matches.length > 0;
  const verdict = isDuplicate
    ? VERDICT.DUPLICATE
    : scanComplete
      ? VERDICT.UNIQUE
      : VERDICT.INCONCLUSIVE;

  return {
    verdict,
    isDuplicate,
    scanComplete,
    reason,
    matchingTokenIds,
    matchingMetadataCids,
    matchingCertificateCids,
    matches,
    proposed: {
      metadataCid: proposedMetadataCid,
      certificateCid: proposedCertificateCid,
    },
    checks: {
      metadata: metadataIncomplete ? "incomplete" : "complete",
      certificate: certificateIncomplete
        ? "incomplete"
        : proposedCertificateCid
          ? "complete"
          : "skipped_no_proposed_certificate",
    },
    scannedTokenCount: tokenIds.length,
    verifiedTokenCount,
    failedTokenCount: failures.length,
    failures,
    truncated,
    gateway: gatewayUrl,
  };
}

/**
 * Builds a read-only ethers v6 contract reader for AssetNFT. The caller supplies
 * the address, so nothing here is tied to a deployed instance.
 *
 * @param {string} address AssetNFT contract address.
 * @param {import("ethers").Provider} provider Read-only provider.
 * @returns {import("ethers").Contract}
 */
export function createAssetNftReader(address, provider) {
  if (typeof address !== "string" || !ethers.isAddress(address)) {
    throw new AssetVerificationError(
      "A valid AssetNFT contract address is required",
      VERIFICATION_ERROR.INVALID_CONTRACT
    );
  }
  if (!provider) {
    throw new AssetVerificationError(
      "A provider is required to read the AssetNFT contract",
      VERIFICATION_ERROR.INVALID_CONTRACT
    );
  }

  return new ethers.Contract(address, ASSET_NFT_ABI, provider);
}
