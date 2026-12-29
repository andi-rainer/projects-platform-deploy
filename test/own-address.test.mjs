// The Worker that calls its own address, with a server and an internet made up here.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'

const OWN = 'https://demo.example'
let inside
let outside

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  outside.push([request.url, request.headers.get('Authorization')])
  return new Response('from outside')
}
globalThis.testServer = async (request) => {
  const body = await request.text()
  inside.push([request.method, new URL(request.url).pathname, body])
  const [, status, to] = /^\/(\d+)\/(.*)/.exec(new URL(request.url).pathname) ?? []
  return status ? new Response(null, { status: Number(status), headers: { Location: decodeURIComponent(to) } }) : new Response('from inside')
}
registerHooks({
  resolve: (name, context, next) =>
    name === 'cloudflare:workers'
      ? { url: 'data:text/javascript,export const env = { WORKER_SELF_REFERENCE: { fetch: (request) => globalThis.testServer(request) } }', shortCircuit: true }
      : next(name, context),
})
const { rememberAddress } = await import('../next/own-address.mjs')

beforeEach(() => {
  inside = []
  outside = []
  rememberAddress(new Request(`${OWN}/page`))
})

test('only the own address stays inside', async () => {
  assert.equal(await (await fetch(`${OWN}/api/a?b=1`)).text(), 'from inside')
  assert.equal(await (await fetch(new URL('/api', OWN), { method: 'POST', body: 'hi' })).text(), 'from inside')
  assert.equal(await (await fetch(new Request(`${OWN}/api`))).text(), 'from inside')
  assert.deepEqual(inside, [['GET', '/api/a', ''], ['POST', '/api', 'hi'], ['GET', '/api', '']])
  for (const url of ['https://other.example/', 'https://demo.example.evil.example/', 'https://platform.example/']) {
    assert.equal(await (await fetch(url)).text(), 'from outside', url)
  }
  assert.equal(outside.length, 3)
})

test('redirects are followed like elsewhere, and leave the Worker when they lead away', async () => {
  await fetch(`${OWN}/302/%2Fnext`, { method: 'POST', body: 'hi' })
  await fetch(`${OWN}/307/%2Fnext`, { method: 'POST', body: 'hi' })
  assert.deepEqual(inside.map(([method, , body]) => [method, body]), [['POST', 'hi'], ['GET', ''], ['POST', 'hi'], ['POST', 'hi']])

  const away = encodeURIComponent('https://other.example/x')
  assert.equal(await (await fetch(`${OWN}/302/${away}`, { headers: { Authorization: 'secret' } })).text(), 'from outside')
  assert.deepEqual(outside, [['https://other.example/x', null]])
  assert.equal((await fetch(`${OWN}/302/${away}`, { redirect: 'manual' })).status, 302)
  await assert.rejects(fetch(`${OWN}/302/${away}`, { redirect: 'error' }), TypeError)
  assert.equal(outside.length, 1)
})
