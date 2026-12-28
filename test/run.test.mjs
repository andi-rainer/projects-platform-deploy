// Runs the three steps against a platform and a GitHub token service made up here.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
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

before(async () => {
  server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    const { pathname, searchParams } = new URL(request.url, origin)
    const answer = (value, status = 200) => response.writeHead(status).end(JSON.stringify(value))
    if (pathname === '/token') return answer({ value: `for ${searchParams.get('audience')}` })
    if (refuse) return answer({ error: 'Kein Projekt ist mit diesem Repo verbunden.' }, 403)
    if (pathname === '/api/deploy/projects') return answer([PROJECT])
    if (pathname === '/api/deploy') {
      started = { ...JSON.parse(body), authorization: request.headers.authorization }
      return answer({ token: 'upload', missing: started.files.map(({ hash }) => hash) })
    }
    if (pathname === '/api/deploy/finish') finished = true
    else uploaded.push(body)
    answer({})
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  origin = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

beforeEach(() => {
  refuse = false
  finished = false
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
      fs.writeFileSync('dist/_headers', '/*\\n  X-Robots-Tag: noindex\\n')`,
  }
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, 'app', name), content)
})

const github = () => ({ ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/token?v=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret' })

/** Like a job: gets only the variables the workflow hands to it. */
function step(name, env) {
  const child = spawn(process.execPath, [SCRIPT, name], {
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
  assert.equal(started.notFound, 'single-page-application')
  assert.deepEqual(started.headers, [{ path: '/*', set: [['X-Robots-Tag', 'noindex']], unset: [] }])
  assert.deepEqual(started.files.map(({ path }) => path).sort(), ['index.html', 'logo:1.svg'])
  assert.equal(uploaded.length, 2)
  const page = uploaded.find((content) => content.includes('<img'))
  assert.ok(page.includes('BASE_PATH'))
  assert.ok(!page.includes('ACTIONS_ID_TOKEN'))
  assert.ok(finished)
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
  assert.ok(uploaded.includes('page'))
  assert.ok(!started.files.some(({ path }) => path.startsWith('folder/')))
  assert.ok(!uploaded.some((content) => content.includes('root:')))
  rmSync(repo, { recursive: true })
})

test("the platform's explanation shows up on GitHub", async () => {
  refuse = true
  const { code, output } = await step('settings', { ...github(), PLATFORM: origin, GITHUB_OUTPUT: join(repo, 'output') })
  assert.equal(code, 1)
  assert.match(output, /::error::Kein Projekt ist mit diesem Repo verbunden/)
  rmSync(repo, { recursive: true })
})
