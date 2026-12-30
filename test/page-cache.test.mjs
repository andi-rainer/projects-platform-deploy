import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { withPageCache } from '../astro/page-cache.mjs'

const ADDRESS = 'https://demo.example'
let entries, rendered, answer, waiting, env, visit

beforeEach(() => {
  entries = new Map()
  rendered = 0
  waiting = []
  answer = () => new Response(`page ${rendered}`, { headers: { 'Content-Type': 'text/html' } })
  const cached = withPageCache(async () => {
    rendered++
    return answer()
  }, 'build-1')
  const context = { waitUntil: (promise) => waiting.push(promise) }
  const storage = {
    read: async (build, key) => entries.get(build + key) ?? null,
    write: async (build, key, value) => void entries.set(build + key, { value, lastModified: Date.now() }),
    remove: async (build, key) => void entries.delete(build + key),
  }
  env = {
    PAGE_CACHE_SECONDS: '900',
    PROJECT_CACHE: { getByName: () => storage },
    WORKER_SELF_REFERENCE: { fetch: (request) => cached(request, env, context) },
  }
  visit = async (path = '/de', init) => {
    const response = await cached(new Request(ADDRESS + path, init), env, context)
    const text = await response.text()
    while (waiting.length) await waiting.pop()
    return [text, response.headers.get('X-Platform-Cache')]
  }
})

const age = () => entries.forEach((entry) => (entry.lastModified -= 901_000))

test('a page is rendered once and then kept', async () => {
  assert.deepEqual(await visit(), ['page 1', 'new'])
  assert.deepEqual(await visit(), ['page 1', 'fresh'])
  assert.deepEqual(await visit('/en'), ['page 2', 'new'])
})

test('an old page is delivered once more and renewed meanwhile', async () => {
  await visit()
  age()
  assert.deepEqual(await visit(), ['page 1', 'old'])
  assert.deepEqual(await visit(), ['page 2', 'fresh'])
})

test('the last good page stays when renewing fails, but not when the page is gone', async () => {
  await visit()
  age()
  answer = () => new Response('broken', { status: 500 })
  await visit()
  assert.deepEqual(await visit(), ['page 1', 'old'])
  answer = () => new Response('gone', { status: 404 })
  await visit()
  assert.deepEqual(await visit(), ['gone', null])
})

test('what belongs to one visitor is never kept', async () => {
  for (const headers of [{ 'Set-Cookie': 'a=b' }, { 'Cache-Control': 'private' }, { 'Cache-Control': 'no-store' }, { Vary: 'Accept-Language' }, { 'Content-Type': 'application/json' }]) {
    answer = () => new Response('mine', { headers: { 'Content-Type': 'text/html', ...headers } })
    await visit()
    assert.equal(entries.size, 0, JSON.stringify(headers))
  }
})

test('visitors with cookies, searches and other methods always reach the project', async () => {
  await visit()
  for (const [path, init] of [['/de', { headers: { Cookie: 'a=b' } }], ['/de?q=1', {}], ['/de', { method: 'POST' }]]) {
    assert.equal((await visit(path, init))[1], null)
  }
  assert.equal(entries.size, 1)
})

test('it can be switched off, and a broken cache does not break the page', async () => {
  env.PROJECT_CACHE = { getByName: () => ({ read: () => Promise.reject(new Error('limit')), write: () => Promise.reject(new Error('limit')) }) }
  assert.deepEqual(await visit(), ['page 1', 'new'])
  env.PAGE_CACHE_SECONDS = '0'
  assert.deepEqual(await visit(), ['page 2', null])
  delete env.PAGE_CACHE_SECONDS
  assert.deepEqual(await visit(), ['page 3', null])
})
