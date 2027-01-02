import { CID } from "multiformats/cid";
import { base32, base32upper } from "multiformats/bases/base32";
import { base36, base36upper } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";

const cidDecoder = base32.decoder
  .or(base32upper.decoder)
  .or(base36.decoder)
  .or(base36upper.decoder)
  .or(base58btc.decoder);
const MAX_METADATA_BYTES = 64 * 1024;
const RPC_TIMEOUT = Symbol("RPC timeout");

function normalizeCid(reference) {
  if (typeof reference !== "string") return null;
  const value = reference.trim().replace(/^ipfs:\/\//i, "");
  // Only accept a root CID. URLs, paths, and query strings cannot select what we fetch.
  if (!/^[A-Za-z0-9]{1,256}$/.test(value)) return null;
  try {
    return CID.parse(value, cidDecoder).toV1().toString(base32);
  } catch {
    return null;
  }
}

function gatewayDirectory(gateway) {
  const url = new URL(gateway);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new TypeError("Use a trusted HTTPS IPFS gateway without credentials, a query, or a fragment.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/ipfs") ? `${path}/` : `${path}/ipfs/`;
  return url;
}

async function readMetadata(response) {
  // Limit the bytes read even if the server omits or lies about Content-Length.
  if (!response.body || Number(response.headers.get("content-length")) > MAX_METADATA_BYTES) {
    return { code: "INVALID_METADATA" };
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_METADATA_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_METADATA_BYTES) return { code: "INVALID_METADATA" };
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    // Cancellation is best effort so a stalled stream cannot hold up the result.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  let metadata;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    metadata = JSON.parse(json);
  } catch {
    return { code: "INVALID_METADATA" };
  }
  if (
    !metadata ||
    typeof metadata.name !== "string" || !metadata.name.trim() ||
    typeof metadata.description !== "string" ||
    typeof metadata.image !== "string" || !metadata.image.trim()
  ) {
    return { code: "INVALID_METADATA" };
  }
  if (metadata.certificate == null) return { certificateCid: null };
  const certificateCid = normalizeCid(metadata.certificate);
  return certificateCid ? { certificateCid } : { code: "INVALID_CERTIFICATE_CID" };
}

async function fetchMetadata(cid, gateway, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  let timeout;
  const request = async () => {
    try {
      const response = await fetchImpl(new URL(cid, gateway), {
        signal: controller.signal,
        redirect: "error",
        credentials: "omit",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return { code: "GATEWAY_REQUEST_FAILED" };
      return await readMetadata(response);
    } catch {
      return { code: "GATEWAY_REQUEST_FAILED" };
    } finally {
      // Release the connection for an oversized response or unexpected body.
      controller.abort();
    }
  };
  try {
    return await Promise.race([
      new Promise((resolve) => {
        timeout = setTimeout(() => {
          resolve({ code: "GATEWAY_TIMEOUT" });
          controller.abort();
        }, timeoutMs);
      }),
      request(),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function readContract(read, timeoutMs) {
  let timeout;
  try {
    return await Promise.race([
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve(RPC_TIMEOUT), timeoutMs);
      }),
      Promise.resolve().then(read),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Compare a proposed metadata CID against the AssetNFTs minted when the scan begins.
 * A match is advisory. complete=false means some checks could not be performed.
 * Token IDs are exact decimal strings and CIDs are normalized to CIDv1 base32.
 * The gateway is trusted application configuration, never a value from metadata.
 * rpcTimeoutMs defaults to the same duration as the gateway's timeoutMs.
 */
export async function verifyAsset(
  proposedMetadataCid,
  assetNFT,
  {
    gateway = "https://ipfs.io",
    fetchImpl = globalThis.fetch,
    concurrency = 4,
    timeoutMs = 5000,
    rpcTimeoutMs = timeoutMs,
  } = {},
) {
  const metadataCid = normalizeCid(proposedMetadataCid);
  const matches = [];
  const failures = [];
  const result = (certificateCid = null) => {
    const byTokenId = (a, b) => Number(BigInt(a.tokenId ?? 0) - BigInt(b.tokenId ?? 0));
    matches.sort(byTokenId);
    failures.sort(byTokenId);
    return {
      potentialDuplicate: matches.length > 0,
      complete: failures.length === 0,
      proposed: { metadataCid, certificateCid },
      matches,
      failures,
    };
  };
  if (!metadataCid) {
    failures.push({ stage: "proposed", code: "INVALID_METADATA_CID" });
    return result();
  }
  if (typeof assetNFT?.totalMinted !== "function" || typeof assetNFT?.tokenURI !== "function") {
    throw new TypeError("Provide a configured AssetNFT contract.");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new RangeError("Concurrency must be an integer from 1 to 16.");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    throw new RangeError("Timeout must be an integer from 1 to 120000 milliseconds.");
  }
  if (!Number.isInteger(rpcTimeoutMs) || rpcTimeoutMs < 1 || rpcTimeoutMs > 120000) {
    throw new RangeError("RPC timeout must be an integer from 1 to 120000 milliseconds.");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("Provide a fetch implementation.");
  const trustedGateway = gatewayDirectory(gateway);

  let count;
  try {
    count = await readContract(() => assetNFT.totalMinted(), rpcTimeoutMs);
  } catch {
    failures.push({ stage: "totalMinted", code: "MINT_COUNT_UNAVAILABLE" });
    return result();
  }
  if (count === RPC_TIMEOUT) {
    failures.push({ stage: "totalMinted", code: "RPC_TIMEOUT" });
    return result();
  }
  if (typeof count !== "bigint" || count < 0n) {
    failures.push({ stage: "totalMinted", code: "MINT_COUNT_UNAVAILABLE" });
    return result();
  }
  if (count === 0n) return result();

  const metadataRequests = new Map();
  function lookup(cid) {
    // Cache the promise so concurrent tokens sharing a CID make just one request.
    if (!metadataRequests.has(cid)) {
      metadataRequests.set(cid, fetchMetadata(cid, trustedGateway, fetchImpl, timeoutMs));
    }
    return metadataRequests.get(cid);
  }

  const proposed = await lookup(metadataCid);
  const certificateCid = proposed.certificateCid ?? null;
  if (proposed.code) failures.push({ stage: "proposed", code: proposed.code, metadataCid });

  async function checkToken(id) {
    const tokenId = id.toString();
    let reference;
    try {
      reference = await readContract(() => assetNFT.tokenURI(id), rpcTimeoutMs);
    } catch {
      failures.push({ stage: "tokenURI", code: "TOKEN_URI_UNAVAILABLE", tokenId });
      return;
    }
    if (reference === RPC_TIMEOUT) {
      failures.push({ stage: "tokenURI", code: "RPC_TIMEOUT", tokenId });
      return RPC_TIMEOUT;
    }
    const existingCid = normalizeCid(reference);
    if (!existingCid) {
      failures.push({ stage: "tokenURI", code: "INVALID_METADATA_CID", tokenId });
      return;
    }

    const reasons = [];
    if (existingCid === metadataCid) reasons.push("METADATA_CID_MATCH");
    let matchingCertificateCid = null;
    // If the proposed certificate is missing or unreadable, only CID matches can be checked.
    if (certificateCid) {
      const existing = await lookup(existingCid);
      if (existing.code) {
        failures.push({ stage: "existing", code: existing.code, tokenId, metadataCid: existingCid });
      } else if (existing.certificateCid === certificateCid) {
        reasons.push("CERTIFICATE_CID_MATCH");
        matchingCertificateCid = certificateCid;
      }
    }
    if (reasons.length) {
      matches.push({ tokenId, metadataCid: existingCid, certificateCid: matchingCertificateCid, reasons });
    }
  }

  let nextToken = 1n;
  const workerCount = count < BigInt(concurrency) ? Number(count) : concurrency;
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextToken <= count) {
      const id = nextToken++;
      // Ethers reads cannot be cancelled here. Retire this worker so a stalled
      // request still occupies its slot while the other workers keep scanning.
      if (await checkToken(id) === RPC_TIMEOUT) break;
    }
  }));
  if (nextToken <= count) {
    failures.push({
      stage: "scan",
      code: "TOKENS_UNSCANNED",
      firstTokenId: nextToken.toString(),
      lastTokenId: count.toString(),
    });
  }
  return result(certificateCid);
}
