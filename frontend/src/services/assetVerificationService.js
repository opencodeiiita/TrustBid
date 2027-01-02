import { CID } from 'multiformats/cid'
import { base32, base32upper } from 'multiformats/bases/base32'
import { base36, base36upper } from 'multiformats/bases/base36'
import { base58btc } from 'multiformats/bases/base58'

const bases = base32.decoder.or(base32upper).or(base36).or(base36upper).or(base58btc)
const maxBytes = 256 * 1024

// Only whole objects are comparable. A path inside a directory is not its root.
export function normalizeCid(value) {
  if (typeof value !== 'string' || value.length > 512) return null
  const raw = value.trim().replace(/^ipfs:\/\/(?:ipfs\/)?/i, '').replace(/\/$/, '')
  try {
    const cid = CID.parse(raw, bases)
    if (!cid.multihash.size) return null
    return cid.toV1().toString()
  } catch {
    return null
  }
}

function gatewayRoot(gateway) {
  const url = new URL(gateway)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new TypeError('Expected a trusted HTTPS gateway without credentials, query or fragment')
  }
  return url.href.replace(/\/+$/, '').replace(/\/ipfs$/, '') + '/ipfs/'
}

// Include body consumption in the deadline. Ethers view calls do not expose
// an AbortSignal, so also race the promise for providers that never settle.
async function timed(operation, timeoutMs) {
  const controller = new AbortController()
  let timer
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('timeout'))
        controller.abort()
      }, timeoutMs)
    })
    return await Promise.race([operation(controller.signal), deadline])
  } finally {
    clearTimeout(timer)
  }
}

async function readCertificate(url, signal) {
  const response = await fetch(url, { signal, credentials: 'omit', redirect: 'error' })
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel()
    throw new Error('gateway')
  }

  // Content-Length can be absent or refer to compressed bytes.
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  let text = ''
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxBytes) throw new Error('oversize')
    text += decoder.decode(chunk, { stream: true })
  }
  const data = JSON.parse(text + decoder.decode())
  if (!data || typeof data.name !== 'string' || !data.name.trim() ||
      typeof data.description !== 'string' || !normalizeCid(data.image) ||
      (data.inspectionReport != null && !normalizeCid(data.inspectionReport))) {
    throw new Error('metadata')
  }
  if (data.certificate == null) return null
  const certificate = normalizeCid(data.certificate)
  if (!certificate) throw new Error('certificate')
  return certificate
}

/**
 * Read-only advisory scan of IDs 1..totalMinted at scan start.
 * A match is not proof of fraud. Only interpret a negative after checking
 * complete. IDs are decimal strings so the result can be serialized directly.
 * Pass a configured ethers v6 AssetNFT and a trusted HTTPS gateway origin.
 */
export async function verifyAsset(metadataCid, contract, {
  gateway = 'https://ipfs.io', concurrency = 4, timeoutMs = 8000, maxTokens = 1000,
} = {}) {
  const root = gatewayRoot(gateway)
  for (const [value, limit] of [[concurrency, 16], [timeoutMs, 120000], [maxTokens, 100000]]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > limit) {
      throw new RangeError('Invalid verification limits')
    }
  }
  const proposed = normalizeCid(metadataCid)
  const matches = []
  const failures = []
  let total = null
  let scanned = 0
  let certificateCid = null

  function result() {
    return {
      potentialDuplicate: matches.length > 0,
      complete: !failures.length && String(scanned) === total,
      metadataCid: proposed, certificateCid, total, scanned, matches, failures,
    }
  }
  if (!proposed) {
    failures.push({ stage: 'proposed-cid' })
    return result()
  }

  const cache = new Map()
  function lookup(cid) {
    if (!cache.has(cid)) {
      // Cache pending reads as well as failures, scoped to this invocation.
      cache.set(cid, timed(signal => readCertificate(root + cid, signal), timeoutMs)
        .then(certificate => ({ certificate }))
        .catch(error => ({ stage: error.message === 'timeout' ? 'gateway-timeout' : 'invalid-or-unavailable-metadata' })))
    }
    return cache.get(cid)
  }

  const proposal = await lookup(proposed)
  if (proposal.stage) failures.push({ stage: proposal.stage, metadataCid: proposed })
  else certificateCid = proposal.certificate

  try {
    const count = await timed(() => contract.totalMinted(), timeoutMs)
    if (typeof count !== 'bigint' && !Number.isSafeInteger(count)) throw new TypeError()
    if (count < 0) throw new RangeError()
    total = String(count)
  } catch {
    failures.push({ stage: 'totalMinted' })
    return result()
  }

  const limit = Number(BigInt(total) > BigInt(maxTokens) ? maxTokens : total)
  if (String(limit) !== total) failures.push({ stage: 'scan-limit' })

  async function inspect(id) {
    const tokenId = String(id)
    let cid
    try {
      cid = normalizeCid(await timed(() => contract.tokenURI(id), timeoutMs))
    } catch {
      return { failure: { tokenId, stage: 'tokenURI' } }
    }
    if (!cid) return { failure: { tokenId, stage: 'metadata-cid' } }

    const reasons = []
    if (cid === proposed) reasons.push('metadata')
    const record = await lookup(cid)
    if (record.stage && cid !== proposed) return { failure: { tokenId, metadataCid: cid, stage: record.stage } }
    if (certificateCid && record.certificate === certificateCid) reasons.push('certificate')
    return reasons.length ? { match: { tokenId, metadataCid: cid, certificateCid, reasons } } : {}
  }

  // Small batches keep request counts bounded and output in token order.
  while (scanned < limit) {
    const length = Math.min(concurrency, limit - scanned)
    const batch = await Promise.all(Array.from({ length }, (_, i) => inspect(scanned + i + 1)))
    for (const { match, failure } of batch) {
      if (match) matches.push(match)
      if (failure) failures.push(failure)
    }
    scanned += length
  }
  return result()
}
