import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listFiles, parseHeaders, prefixFileReferences, withBasePath } from '../deploy.mjs'

test('build tools get the base path', () => {
  const cases = {
    'vue-tsc --noEmit && vite build': 'vue-tsc --noEmit && vite build --base=/demo/',
    'vite build --base=./ --mode x && node after.js': 'vite build --base=/demo/ --mode x && node after.js',
    'run-p type-check "build-only {@}" --': 'run-p type-check "build-only {@}" --',
    'ng build --configuration production': 'ng build --base-href=/demo/ --configuration production',
    'astro check && astro build': 'astro check && astro build --base=/demo/',
    'nuxt build': 'nuxt generate',
    'next build': 'next build',
  }
  for (const [script, expected] of Object.entries(cases)) {
    assert.equal(withBasePath(script, '/demo/').replace(/\s+/g, ' ').trim(), expected)
  }
})

test('only references to existing files get the prefix', () => {
  const files = new Set(['logo.png', 'demo/nested.png'])
  const cases = {
    '<img src="/logo.png">': '<img src="/demo/logo.png">',
    'url(/logo.png)': 'url(/demo/logo.png)',
    '{\\"src\\":\\"/logo.png\\"}': '{\\"src\\":\\"/demo/logo.png\\"}',
    'fetch("/logo.png?v=1")': 'fetch("/demo/logo.png?v=1")',
    // Already prefixed, built from a variable, missing or external.
    '"/demo/logo.png"': '"/demo/logo.png"',
    'base + "/logo.png"': 'base + "/logo.png"',
    '`${base}/logo.png`': '`${base}/logo.png`',
    '"/missing.png"': '"/missing.png"',
    '"//cdn.example/logo.png"': '"//cdn.example/logo.png"',
  }
  for (const [text, expected] of Object.entries(cases)) {
    assert.equal(prefixFileReferences(text, files, 'demo'), expected)
  }
})

test('_headers files are understood', () => {
  const text = `# Kommentar
/*
  X-Frame-Options: DENY
  Content-Security-Policy: default-src 'none'; img-src data: blob:

/assets/*
  ! X-Frame-Options
https://example.com/*
  X-Robots-Tag: noindex
`
  assert.deepEqual(parseHeaders(text), [
    {
      path: '/*',
      set: [
        ['X-Frame-Options', 'DENY'],
        ['Content-Security-Policy', "default-src 'none'; img-src data: blob:"],
      ],
      unset: [],
    },
    { path: '/assets/*', set: [], unset: ['X-Frame-Options'] },
  ])
  assert.throws(() => parseHeaders('  X-Ohne: Pfad'), /_headers/)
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
