import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { atRoot, contentType, listFiles } from '../deploy.mjs'

test('build tools build for the root of the address', () => {
  const cases = {
    'vue-tsc --noEmit && vite build': 'vue-tsc --noEmit && vite build --base=/',
    'vite build --base=/repo/ --mode x && node after.js': 'vite build --base=/ --mode x && node after.js',
    'run-p type-check "build-only {@}" --': 'run-p type-check "build-only {@}" --',
    'ng build --configuration production': 'ng build --base-href=/ --configuration production',
    'astro check && astro build': 'astro check && astro build --base=/',
    'nuxt build': 'nuxt generate',
    'next build': 'next build',
  }
  for (const [script, expected] of Object.entries(cases)) {
    assert.equal(atRoot(script).replace(/\s+/g, ' ').trim(), expected)
  }
})

test('files get the type browsers insist on', () => {
  assert.equal(contentType('a/page.html'), 'text/html; charset=utf-8')
  assert.equal(contentType('app.MJS'), 'text/javascript; charset=utf-8')
  assert.equal(contentType('logo.svg'), 'image/svg+xml')
  assert.equal(contentType('CNAME'), 'application/null')
  assert.equal(contentType('a.constructor'), 'application/null')
})

test('links are not followed', () => {
  const folder = mkdtempSync(join(tmpdir(), 'files-'))
  mkdirSync(join(folder, 'a', 'b'), { recursive: true })
  writeFileSync(join(folder, 'a', 'b', 'c.txt'), '')
  symlinkSync('/etc/passwd', join(folder, 'file'))
  symlinkSync('/etc', join(folder, 'folder'))
  assert.deepEqual(listFiles(folder), ['a/b/c.txt'])
  rmSync(folder, { recursive: true })
})
