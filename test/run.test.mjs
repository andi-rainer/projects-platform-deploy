// Runs the three steps against a platform, Cloudflare, Vercel and a GitHub token service made up here.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../deploy.mjs', import.meta.url))
const PROJECT = { path: 'group/demo', directory: 'app', script: '', output: '' }

let server
let origin
let repo
let refuse
let started
let uploaded
let finished
let withdrawn
let known
let siteHeaders
let onVercel

before(async () => {
  server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const bytes = Buffer.concat(chunks)
    const body = bytes.toString()
    const { pathname, searchParams } = new URL(request.url, origin)
    const answer = (value, status = 200) => response.writeHead(status).end(JSON.stringify(value))
    if (pathname === '/token') return answer({ value: `for ${searchParams.get('audience')}` })
    if (refuse) return answer({ error: 'Kein Projekt ist mit diesem Repo verbunden.' }, 403)
    if (pathname === '/api/deploy/projects') return answer([PROJECT])
    if (pathname === '/api/deploy' || pathname === '/api/deploy/preview') {
      started = { ...JSON.parse(body), path: searchParams.get('path'), server: searchParams.get('server'), authorization: request.headers.authorization }
      const hashes = [...new Set(Object.values(started.manifest).map(({ hash }) => hash))]
      const buckets = known ? [] : hashes.map((hash) => [hash])
      if (onVercel) return answer({ token: 'upload', vercel: { uploadUrl: `${origin}/vercel?teamId=team`, token: 'only this project' } }, 201)
      const cloudflare = { result: { jwt: known ? 'all there' : 'may upload', buckets } }
      return answer({ token: 'upload', uploadUrl: `${origin}/cloudflare?base64=true`, cloudflare }, 201)
    }
    if (pathname === '/cloudflare') {
      assert.equal(request.headers.authorization, 'Bearer may upload')
      const form = await new Response(body, { headers: { 'Content-Type': request.headers['content-type'] } }).formData()
      for (const [hash, file] of form) {
        uploaded.push({ hash, type: file.type, text: Buffer.from(await file.text(), 'base64').toString() })
      }
      const isLast = uploaded.length === Object.keys(started.manifest).length
      return answer({ result: isLast ? { jwt: 'all there' } : {} }, isLast ? 201 : 202)
    }
    if (pathname === '/vercel') {
      assert.equal(request.headers.authorization, 'Bearer only this project')
      assert.equal(createHash('sha1').update(body).digest('hex'), request.headers['x-vercel-digest'])
      if (body === 'refused') return answer({ error: { code: 'forbidden', message: 'Not allowed' } }, 403)
      uploaded.push({ hash: request.headers['x-vercel-digest'], text: body })
      return answer({})
    }
    if (pathname === '/api/deploy/finish') {
      finished = { ...JSON.parse(body), authorization: request.headers.authorization }
      if (onVercel) {
        const missing = JSON.parse(finished.files).map(([, sha]) => sha).filter((sha) => !uploaded.some(({ hash }) => hash === sha))
        if (missing.length > 0) return answer({ missing })
      }
      return answer({ address: `${origin}/site`, withdrawToken: 'take back' })
    }
    if (pathname === '/api/deploy/finish/server') {
      const size = Number(request.headers['x-settings-size'])
      finished = { ...JSON.parse(bytes.subarray(0, size)), code: bytes.subarray(size).toString(), authorization: request.headers.authorization }
      return answer({ address: `${origin}/site` })
    }
    if (pathname === '/api/deploy/withdraw') {
      withdrawn = searchParams.get('path')
      return response.writeHead(204).end()
    }
    if (pathname === '/api/deploy/preview/withdraw') {
      withdrawn = request.headers.authorization
      return response.writeHead(204).end()
    }
    if (pathname === '/site/') return response.writeHead(200, siteHeaders).end('page')
    answer({}, 404)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  origin = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

beforeEach(() => {
  refuse = false
  finished = null
  withdrawn = null
  known = false
  onVercel = false
  siteHeaders = { 'X-Projects-Platform': 'checked' }
  uploaded = []
  repo = mkdtempSync(join(tmpdir(), 'repo-'))
  mkdirSync(join(repo, 'app'))
  const files = {
    'package.json': JSON.stringify({ scripts: { build: 'node build.js' } }),
    // Also shows what the code of a project gets to see.
    'build.js': `
      const fs = require('fs')
      fs.mkdirSync('dist')
      fs.writeFileSync('dist/index.html', '<img src="/logo:1.svg">' + JSON.stringify(Object.keys(process.env)))
      fs.writeFileSync('dist/logo:1.svg', '<svg/>')
      fs.writeFileSync('dist/_headers', '/*\\n  X-Robots-Tag: noindex\\n')
      fs.writeFileSync('dist/_redirects', '/old /new 301')`,
  }
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, 'app', name), content)
})

const github = () => ({ ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/token?v=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret' })

/** Like a job: gets only the variables the workflow hands to it. */
function step(name, env, ...args) {
  const child = spawn(process.execPath, [SCRIPT, name, ...args], {
    cwd: repo,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_ACTIONS: 'true', ...env },
  })
  let output = ''
  child.stdout.on('data', (data) => (output += data))
  child.stderr.on('data', (data) => (output += data))
  return new Promise((done) => child.on('close', (code) => done({ code, output })))
}

test('settings, build and upload work hand in hand', async () => {
  const GITHUB_OUTPUT = join(repo, 'output')
  const settings = await step('settings', { ...github(), PLATFORM: `${origin}/`, GITHUB_OUTPUT })
  assert.equal(settings.code, 0, settings.output)
  const PROJECTS = readFileSync(GITHUB_OUTPUT, 'utf8').trim().replace('projects=', '')
  assert.deepEqual(JSON.parse(PROJECTS), [PROJECT])

  const ARCHIVE = join(repo, 'files.tar.gz')
  const build = await step('build', { PROJECTS, ARCHIVE })
  assert.equal(build.code, 0, build.output)

  const upload = await step('upload', { ...github(), PLATFORM: origin, PROJECTS, ARCHIVE })
  assert.equal(upload.code, 0, upload.output)
  assert.equal(started.path, 'group/demo')
  assert.equal(started.authorization, `Bearer for ${origin}`)
  assert.deepEqual(Object.keys(started.manifest).sort(), ['/index.html', '/logo:1.svg'])
  assert.match(started.manifest['/index.html'].hash, /^[0-9a-f]{32}$/)
  assert.deepEqual(finished, {
    files: 'all there',
    notFound: 'single-page-application',
    headers: '/*\n  X-Robots-Tag: noindex\n',
    redirects: '/old /new 301',
    authorization: 'Bearer upload',
  })
  const page = uploaded.find(({ hash }) => hash === started.manifest['/index.html'].hash)
  const logo = uploaded.find(({ hash }) => hash === started.manifest['/logo:1.svg'].hash)
  assert.deepEqual([page.type, logo.type, logo.text], ['text/html; charset=utf-8', 'image/svg+xml', '<svg/>'])
  // References stay as they are, since the project has an address of its own.
  assert.ok(page.text.includes('<img src="/logo:1.svg">'))
  assert.ok(page.text.includes('BASE_PATH'))
  assert.ok(!page.text.includes('ACTIONS_ID_TOKEN'))
  assert.equal(withdrawn, null)
  rmSync(repo, { recursive: true })
})

test('links in the archive cannot pull other files into the upload', async () => {
  const files = join(repo, 'files')
  mkdirSync(join(files, '0'), { recursive: true })
  writeFileSync(join(files, '0', 'index.html'), 'page')
  symlinkSync('/etc/passwd', join(files, '0', 'secret.txt'))
  symlinkSync('/etc/passwd', join(files, '0', '_headers'))
  symlinkSync('/etc', join(files, '0', 'folder'))
  const ARCHIVE = join(repo, 'files.tar.gz')
  await new Promise((done) => spawn('tar', ['-czf', ARCHIVE, '-C', files, '.']).on('close', done))
  const upload = await step('upload', { ...github(), PLATFORM: origin, PROJECTS: JSON.stringify([PROJECT]), ARCHIVE })
  assert.equal(upload.code, 0, upload.output)
  assert.ok(uploaded.some(({ text }) => text === 'page'))
  assert.ok(!Object.keys(started.manifest).some((path) => path.startsWith('/folder/')))
  assert.ok(![...uploaded.map(({ text }) => text), finished.headers].some((content) => content.includes('root:')))
  rmSync(repo, { recursive: true })
})

/** An archive with a single page, as the build step leaves it. */
async function archivePage(page = 'page') {
  mkdirSync(join(repo, 'files', '0'), { recursive: true })
  writeFileSync(join(repo, 'files', '0', 'index.html'), page)
  const ARCHIVE = join(repo, 'files.tar.gz')
  await new Promise((done) => spawn('tar', ['-czf', ARCHIVE, '-C', join(repo, 'files'), '.']).on('close', done))
  return { ...github(), PLATFORM: origin, PROJECTS: JSON.stringify([PROJECT]), ARCHIVE }
}

test('code for a server goes to the platform, never among the files', async () => {
  mkdirSync(join(repo, 'files', '0-server'), { recursive: true })
  writeFileSync(join(repo, 'files', '0-server', 'entry.js'), 'export default "ü"')
  const upload = await step('upload', await archivePage())
  assert.equal(upload.code, 0, upload.output)
  assert.equal(started.server, '1')
  assert.deepEqual(Object.keys(started.manifest), ['/index.html'])
  assert.deepEqual(finished, {
    files: 'all there',
    headers: '',
    redirects: '',
    compatibilityDate: '2026-12-17',
    modules: [{ name: 'entry.js', size: 19 }],
    code: 'export default "ü"',
    authorization: 'Bearer upload',
  })
  rmSync(repo, { recursive: true })
})

/** Leaves the same behind as Astro with @astrojs/cloudflare. */
function astroProject(bindings) {
  const output = '.cloudflare/output/v1/workers/default'
  writeFileSync(
    join(repo, 'app', 'build.js'),
    `
      const fs = require('fs')
      fs.mkdirSync('${output}/bundle/chunks', { recursive: true })
      fs.mkdirSync('${output}/assets', { recursive: true })
      fs.writeFileSync('${output}/worker.config.json', '${JSON.stringify({ env: bindings })}')
      fs.writeFileSync('${output}/bundle/entry.mjs', 'import { page } from "./chunks/page.mjs"; export default { fetch: () => new Response(page) }')
      fs.writeFileSync('${output}/bundle/chunks/page.mjs', 'export const page = "from the server"')
      fs.writeFileSync('${output}/assets/style.css', 'body{}')`,
  )
  return { PROJECTS: JSON.stringify([{ ...PROJECT, server: true }]), ARCHIVE: join(repo, 'files.tar.gz') }
}

test('Astro with a server becomes a single file next to its assets', async () => {
  const env = astroProject({ ASSETS: { type: 'assets' } })
  const build = await step('build', env)
  assert.equal(build.code, 0, build.output)
  const upload = await step('upload', { ...github(), PLATFORM: origin, ...env })
  assert.equal(upload.code, 0, upload.output)
  assert.equal(started.server, '1')
  assert.deepEqual(Object.keys(started.manifest), ['/style.css'])
  assert.deepEqual(finished.modules.map(({ name }) => name), ['entry.js'])
  assert.match(finished.code, /from the server/)
  // The platform refuses a Worker without it.
  assert.match(finished.code, /as ProjectCache/)
  rmSync(repo, { recursive: true })
})

test('Astro without a page for the server stays static', async () => {
  const env = astroProject({ ASSETS: { type: 'assets' } })
  const script = join(repo, 'app', 'build.js')
  writeFileSync(
    script,
    `${readFileSync(script, 'utf8')}
      fs.rmSync('.cloudflare/output/v1/workers/default/bundle', { recursive: true })
      fs.writeFileSync('.cloudflare/output/v1/workers/default/assets/index.html', 'static')`,
  )
  const build = await step('build', env)
  assert.equal(build.code, 0, build.output)
  assert.doesNotMatch(build.output, /wrangler/)
  rmSync(repo, { recursive: true })
})

test('Astro hears which bindings the platform does not have', async () => {
  const { code, output } = await step('build', astroProject({ ASSETS: { type: 'assets' }, SESSION: { type: 'kv' } }))
  assert.equal(code, 1)
  assert.match(output, /::error::Astro erwartet SESSION/)
  rmSync(repo, { recursive: true })
})

test('nothing is sent again that Cloudflare already has', async () => {
  known = true
  const upload = await step('upload', await archivePage())
  assert.equal(upload.code, 0, upload.output)
  assert.deepEqual(uploaded, [])
  assert.equal(finished.files, 'all there')
  rmSync(repo, { recursive: true })
})

test('Vercel gets only the files it asks for', async () => {
  onVercel = true
  const env = await archivePage()
  for (const attempt of ['first', 'second']) {
    const upload = await step('upload', env)
    assert.equal(upload.code, 0, `${attempt}: ${upload.output}`)
    assert.deepEqual(uploaded.map(({ text }) => text), ['page'])
  }
  assert.deepEqual(JSON.parse(finished.files), [['index.html', createHash('sha1').update('page').digest('hex'), 4]])
  assert.equal(finished.notFound, 'single-page-application')
  rmSync(repo, { recursive: true })
})

test("Vercel's explanation shows up on GitHub", async () => {
  onVercel = true
  const { code, output } = await step('upload', await archivePage('refused'))
  assert.equal(code, 1)
  assert.match(output, /::error::Not allowed/)
  rmSync(repo, { recursive: true })
})

test('a project that answers without the check is taken offline', async () => {
  siteHeaders = {}
  const { code, output } = await step('upload', { ...(await archivePage()), PROBE_SECONDS: '1' })
  assert.equal(code, 1)
  assert.match(output, /::error::.*ohne Zugangsprüfung/)
  assert.equal(withdrawn, 'group/demo')
  rmSync(repo, { recursive: true })
})

test("the platform's explanation shows up on GitHub", async () => {
  refuse = true
  const { code, output } = await step('settings', { ...github(), PLATFORM: origin, GITHUB_OUTPUT: join(repo, 'output') })
  assert.equal(code, 1)
  assert.match(output, /::error::Kein Projekt ist mit diesem Repo verbunden/)
  rmSync(repo, { recursive: true })
})

function finishedFolder() {
  mkdirSync(join(repo, 'dist'))
  writeFileSync(join(repo, 'dist', 'index.html'), 'page')
  writeFileSync(join(repo, 'dist', '.env'), 'SECRET=1')
  symlinkSync('/etc/passwd', join(repo, 'dist', 'secret.txt'))
  return { PLATFORM: origin, UPLOAD_TOKEN: 'one upload' }
}

test('a preview goes online with the token of the platform and leaves the folder as it is', async () => {
  const env = finishedFolder()
  writeFileSync(join(repo, 'dist', '_headers'), '/*\n  X-Test: 1\n')
  const { code, output } = await step('preview', env, 'dist')
  assert.equal(code, 0, output)
  assert.equal(started.authorization, 'Bearer one upload')
  assert.deepEqual(Object.keys(started.manifest), ['/index.html'])
  assert.equal(finished.authorization, 'Bearer one upload')
  assert.match(finished.headers, /X-Test/)
  assert.ok(readFileSync(join(repo, 'dist', '_headers'), 'utf8'))
  assert.equal(withdrawn, null)
  rmSync(repo, { recursive: true })
})

test('a preview works on Vercel too', async () => {
  onVercel = true
  const { code, output } = await step('preview', finishedFolder(), 'dist')
  assert.equal(code, 0, output)
  assert.deepEqual(uploaded.map(({ text }) => text), ['page'])
  rmSync(repo, { recursive: true })
})

test('a preview that answers without the check is taken offline', async () => {
  siteHeaders = {}
  const { code, output } = await step('preview', { ...finishedFolder(), PROBE_SECONDS: '1' }, 'dist')
  assert.equal(code, 1)
  assert.match(output, /ohne Zugangsprüfung/)
  assert.equal(withdrawn, 'Bearer take back')
  rmSync(repo, { recursive: true })
})

test('a preview needs a finished folder', async () => {
  const { code, output } = await step('preview', { PLATFORM: origin, UPLOAD_TOKEN: 'one upload' }, 'app')
  assert.equal(code, 1)
  assert.match(output, /keine index\.html/)
  rmSync(repo, { recursive: true })
})
