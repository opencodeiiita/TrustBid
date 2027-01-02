const BACKEND_URL =
  import.meta.env?.VITE_BACKEND_URL || "http://localhost:5000/api/v1";

/**
 * Upload asset bundle to Pinata via backend proxy
 */
export async function uploadAssetToIPFS(formData) {
  const res = await fetch(`${BACKEND_URL}/ipfs/upload`, {
    method: "POST",
    body: formData,
  });
  return res.json();
}

const DEFAULT_IPFS_GATEWAY = "https://ipfs.io/ipfs/";
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_CONCURRENCY = 4;

// Strict raw CID matcher (CIDv0 Qm... or CIDv1 base32 b.../base36 k...).
const CID_SEGMENT_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,}|k[a-z0-9]{40,})$/i;

/**
 * Normalize a trusted IPFS gateway base URL so it ends with "/".
 * Rejects non-HTTP(S) schemes.
 */
export function normalizeGatewayBase(gateway) {
  const raw = typeof gateway === "string" && gateway.trim()
    ? gateway.trim()
    : DEFAULT_IPFS_GATEWAY;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid IPFS gateway URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("IPFS gateway must use http or https protocol");
  }
  const href = parsed.toString();
  return href.endsWith("/") ? href : `${href}/`;
}

/**
 * Extract a validated IPFS CID (plus optional safe subpath) from raw CID or ipfs:// references.
 * Returns null for arbitrary HTTP(S) URLs, javascript:/data: URIs, traversal segments, or invalid strings.
 */
export function parseIpfsReference(input) {
  if (typeof input !== "string") return null;
  let trimmed = input.trim();
  if (!trimmed) return null;

  // Reject explicit non-ipfs URI schemes (http:, https:, javascript:, data:, etc.).
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    if (schemeMatch[1].toLowerCase() !== "ipfs") return null;
    trimmed = trimmed.slice(schemeMatch[0].length);
    while (trimmed.startsWith("/")) trimmed = trimmed.slice(1);
    if (trimmed.toLowerCase().startsWith("ipfs/")) {
      trimmed = trimmed.slice(5);
    }
  } else if (trimmed.toLowerCase().startsWith("/ipfs/")) {
    trimmed = trimmed.slice(6);
  }

  // Strip query string / fragment defensively.
  trimmed = trimmed.split(/[?#]/, 1)[0];
  if (!trimmed || trimmed.includes("\\")) return null;

  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length === 0) return null;

  const cid = parts[0];
  if (!CID_SEGMENT_RE.test(cid)) return null;

  for (let i = 1; i < parts.length; i++) {
    if (parts[i] === "." || parts[i] === "..") return null;
  }

  return parts.join("/");
}

/**
 * Resolve a raw CID or ipfs:// reference through the configured trusted IPFS gateway.
 * Returns null if the reference is invalid or points to an arbitrary URL.
 */
export function resolveIpfsUrl(input, gateway = DEFAULT_IPFS_GATEWAY) {
  const path = parseIpfsReference(input);
  if (!path) return null;
  const base = normalizeGatewayBase(gateway);
  return `${base}${path}`;
}

/**
 * Create a bounded-concurrency, cached, timeout-safe read-only IPFS metadata fetcher.
 */
export function createIpfsMetadataClient({
  gateway = DEFAULT_IPFS_GATEWAY,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = DEFAULT_CONCURRENCY,
} = {}) {
  const normalizedGateway = normalizeGatewayBase(gateway);
  const resolvedCache = new Map();
  const inflight = new Map();
  const queue = [];
  let active = 0;

  function drain() {
    while (active < concurrency && queue.length > 0) {
      const task = queue.shift();
      active += 1;
      task()
        .finally(() => {
          active -= 1;
          drain();
        });
    }
  }

  function schedule(fn) {
    return new Promise((resolve, reject) => {
      queue.push(async () => {
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        }
      });
      drain();
    });
  }

  async function fetchOne(metadataCID) {
    const key = parseIpfsReference(metadataCID);
    if (!key) {
      return { metadata: null, error: "Invalid metadata CID" };
    }
    if (resolvedCache.has(key)) {
      return resolvedCache.get(key);
    }
    if (inflight.has(key)) {
      return inflight.get(key);
    }

    const promise = schedule(async () => {
      const url = `${normalizedGateway}${key}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(url, {
          method: "GET",
          signal: controller.signal,
          headers: { Accept: "application/json" },
        });
        if (!response || !response.ok) {
          const status = response ? response.status : "network";
          return { metadata: null, error: `Metadata fetch failed (${status})` };
        }
        const json = await response.json();
        if (!json || typeof json !== "object" || Array.isArray(json)) {
          return { metadata: null, error: "Metadata payload is not a JSON object" };
        }

        const result = {
          metadata: {
            name: typeof json.name === "string" && json.name.trim() ? json.name.trim() : null,
            description:
              typeof json.description === "string" ? json.description.trim() : "",
            image: resolveIpfsUrl(json.image, normalizedGateway),
            certificate: resolveIpfsUrl(json.certificate, normalizedGateway),
            inspectionReport: resolveIpfsUrl(json.inspectionReport, normalizedGateway),
          },
          error: null,
        };
        resolvedCache.set(key, result);
        return result;
      } catch (err) {
        const isAbort = err?.name === "AbortError";
        return {
          metadata: null,
          error: isAbort ? "Metadata request timed out" : "Metadata unavailable",
        };
      } finally {
        clearTimeout(timer);
        inflight.delete(key);
      }
    });

    inflight.set(key, promise);
    return promise;
  }

  return {
    fetchMetadata: fetchOne,
    hasCached: (metadataCID) => {
      const key = parseIpfsReference(metadataCID);
      return key ? resolvedCache.has(key) : false;
    },
    clearCache: () => {
      resolvedCache.clear();
      inflight.clear();
    },
  };
}
