import test from 'node:test'
import assert from 'node:assert/strict'
import { CID } from 'multiformats/cid'
import { create } from 'multiformats/hashes/digest'
import { base36 } from 'multiformats/bases/base36'
import { normalizeCid, verifyAsset } from './assetVerificationService.js'

const example = n => CID.createV0(create(0x12, new Uint8Array(32).fill(n)))
const [a, b, c, cert, photo] = [1, 2, 3, 4, 5].map(n => example(n).toV1().toString())
const asset = (certificate = null) => ({
  name: 'Demo', description: 'Sample only', image: 'ipfs://' + photo,
  certificate, inspectionReport: null,
})

function fixture(t, ids, records = {}) {
  const reads = []
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    reads.push(url)
    const record = records[url.split('/').at(-1)]
    if (typeof record === 'function') return record(options)
    if (!record) return new Response(null, { status: 503 })
    return Response.json(record)
  })
  const contract = {
    totalMinted: async () => BigInt(ids.length),
    tokenURI: async id => {
      calls.push(id)
      const value = ids[id - 1]
      if (value instanceof Error) throw value
      return value
    },
  }
  return { reads, calls, contract, scan: options => verifyAsset(a, contract, options) }
}

test('CIDv0, base36, uppercase base32 and IPFS URI converge', () => {
  for (const value of [example(1).toString(), example(1).toV1().toString(base36),
    a.toUpperCase(), 'ipfs://ipfs/' + a + '/', 'ipfs://' + a]) {
    assert.equal(normalizeCid(value), a)
  }
})

test('malformed proposal, directory path and arbitrary URLs never fetch', async t => {
  const { reads, contract } = fixture(t, [a])
  for (const value of [null, '', 'Qmbroken', a + '/file', 'https://example.org/' + a, a + '?x=1']) {
    const result = await verifyAsset(value, contract)
    assert.equal(result.complete, false)
    assert.equal(result.failures[0].stage, 'proposed-cid')
  }
  assert.deepEqual(reads, [])
})

test('zero mints is complete with no token reads', async t => {
  const { scan, calls } = fixture(t, [], { [a]: asset() })
  const result = await scan()
  assert.equal(result.complete, true)
  assert.equal(result.potentialDuplicate, false)
  assert.deepEqual(calls, [])
})

test('same CID without certificates matches metadata alone', async t => {
  const { scan, reads } = fixture(t, ['ipfs://' + example(1)], { [a]: asset() })
  const result = await scan()
  assert.deepEqual(result.matches[0].reasons, ['metadata'])
  assert.equal(reads.length, 1)
})

test('multiple matches retain both reasons in token order and share pending reads', async t => {
  const { scan, reads, calls } = fixture(t, [b, a, example(2).toString(), c], {
    [a]: asset('ipfs://' + cert), [b]: asset(example(4).toString()), [c]: asset(),
  })
  const result = await scan()
  assert.equal(result.complete, true)
  assert.equal(result.potentialDuplicate, true)
  assert.deepEqual(calls, [1, 2, 3, 4])
  assert.equal(reads.length, 3)
  assert.deepEqual(result.matches, [b, a, b].map((metadataCid, i) => ({
    tokenId: String(i + 1), metadataCid, certificateCid: cert,
    reasons: i === 1 ? ['metadata', 'certificate'] : ['certificate'],
  })))
})

test('same image with distinct or missing certificates is not a duplicate', async t => {
  const { scan } = fixture(t, [b, c], { [a]: asset(cert), [b]: asset(b), [c]: asset(undefined) })
  const result = await scan()
  assert.equal(result.complete, true)
  assert.equal(result.potentialDuplicate, false)
})

test('RPC, invalid CID and gateway failures preserve later matches', async t => {
  const { scan, reads } = fixture(t, [new Error(), 'invalid', b, b, c], {
    [a]: asset(cert), [c]: asset(cert),
  })
  const result = await scan({ concurrency: 2 })
  assert.equal(result.complete, false)
  assert.deepEqual(result.failures.map(f => f.tokenId), ['1', '2', '3', '4'])
  assert.equal(result.matches[0].tokenId, '5')
  assert.equal(reads.length, 3)
})

test('gateway outage still permits positive metadata evidence', async t => {
  const { scan } = fixture(t, [a])
  const result = await scan()
  assert.equal(result.complete, false)
  assert.deepEqual(result.matches[0].reasons, ['metadata'])
})

test('invalid metadata, certificate or JSON never implies uniqueness', async t => {
  const { scan } = fixture(t, [b, c, photo], {
    [a]: asset(), [b]: {}, [c]: asset('https://example.org'), [photo]: () => new Response('{'),
  })
  const result = await scan()
  assert.equal(result.complete, false)
  assert.equal(result.failures.length, 3)
  assert.equal(result.potentialDuplicate, false)
})

test('deadline aborts stalled body reads', async t => {
  let signal
  const { scan } = fixture(t, [b], { [a]: asset(), [b]: options => {
    signal = options.signal
    return new Response(new ReadableStream())
  } })
  const result = await scan({ timeoutMs: 30 })
  assert.equal(signal.aborted, true)
  assert.equal(result.complete, false)
  assert.equal(result.failures[0].stage, 'gateway-timeout')
})

test('oversized JSON rejected even without a length header', async t => {
  const { scan } = fixture(t, [b], { [a]: asset(), [b]: { ...asset(), description: 'x'.repeat(262144) } })
  assert.equal((await scan()).complete, false)
})

test('trusted gateway only, redirects and cookies disabled', async t => {
  let options
  const { scan, reads } = fixture(t, [], { [a]: opts => {
    options = opts
    return Response.json(asset())
  } })
  await assert.rejects(scan({ gateway: 'http://example.org' }))
  await assert.rejects(scan({ gateway: 'https://user@example.org' }))
  await scan({ gateway: 'https://example.org/ipfs/' })
  assert.deepEqual(reads, ['https://example.org/ipfs/' + a])
  assert.equal(options.redirect, 'error')
  assert.equal(options.credentials, 'omit')
})

test('stalled RPC and failed count both report incomplete', async t => {
  const { contract, scan } = fixture(t, [new Promise(() => {})], { [a]: asset() })
  assert.equal((await scan({ timeoutMs: 30 })).failures[0].stage, 'tokenURI')
  contract.totalMinted = async () => { throw new Error() }
  assert.equal((await scan()).failures[0].stage, 'totalMinted')
})

test('huge bigint supply remains exact and truncated scan is explicit', async t => {
  const { scan, contract } = fixture(t, [a], { [a]: asset() })
  contract.totalMinted = async () => 2n ** 80n
  const result = await scan({ maxTokens: 1 })
  assert.equal(result.total, String(2n ** 80n))
  assert.equal(result.complete, false)
  assert.equal(result.scanned, 1)
  assert.equal(result.failures[0].stage, 'scan-limit')
})

test('bounds concurrent reads and rejects unsafe settings', async t => {
  let active = 0
  let peak = 0
  const read = async () => {
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, 10))
    active--
    return Response.json(asset())
  }
  const { scan } = fixture(t, [b, c, photo], { [a]: asset(), [b]: read, [c]: read, [photo]: read })
  await assert.rejects(scan({ concurrency: 0 }))
  await assert.rejects(scan({ timeoutMs: Infinity }))
  await scan({ concurrency: 2 })
  assert.equal(peak, 2)
})
