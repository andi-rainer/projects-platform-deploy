import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withPages } from '../astro/pages.mjs'

const FILES = ['/about/index.html', '/imprint.html', '/index.html', '/style.css']
const files = withPages({
  fetch: async (input) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input)
    return FILES.includes(pathname) ? new Response(pathname) : new Response('nothing', { status: 404 })
  },
})
const open = async (path) => {
  const response = await files.fetch(`https://demo.example${path}`)
  return response.ok ? response.text() : response.status
}

test('prerendered pages are found at their address', async () => {
  assert.equal(await open('/about'), '/about/index.html')
  assert.equal(await open('/about/'), '/about/index.html')
  assert.equal(await open('/imprint'), '/imprint.html')
  assert.equal(await open('/'), '/index.html')
})

test('files and unknown addresses stay as they are', async () => {
  assert.equal(await open('/style.css'), '/style.css')
  assert.equal(await open('/nothing'), 404)
})
