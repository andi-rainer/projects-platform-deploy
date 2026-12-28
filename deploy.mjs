// Builds the projects of a repo and uploads them to a Projects-Platform. The jobs in
// .github/workflows/deploy.yml run it in three steps, so that code of the project and its
// dependencies never runs where the upload token can be requested:
//
//   settings  asks the platform which projects belong to this repo and branch
//   build     installs and builds them and packs the finished files, without any credentials
//   upload    sends the files to the platform and never executes them
//
// To try a build without uploading, run this in the folder of a project:
// `node deploy.mjs check --path=<path> [--script=…] [--output=…]`
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const OUTPUT_DIRS = ['dist', 'build', 'out', '.output/public', 'public', 'web', 'www', 'site']
const NEXT_CONFIGS = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.mts']
const LOCKFILES = {
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
}
/** These render on a server unless the project itself says otherwise. */
const SERVER_FRAMEWORKS = [
  '@sveltejs/kit',
  '@react-router/dev',
  '@remix-run/dev',
  '@tanstack/react-start',
  '@tanstack/solid-start',
  '@solidjs/start',
]

const MAX_FILE_SIZE = 25 * 1024 * 1024
const PARALLEL_UPLOADS = 6

class DeployError extends Error {}

function run(command, args, options = {}) {
  console.log(`\n> ${command} ${args.join(' ')}`)
  const { status, error } = spawnSync(command, args, { stdio: 'inherit', shell: process.platform === 'win32', ...options })
  if (status !== 0) throw new DeployError(`"${command} ${args.join(' ')}" ist fehlgeschlagen.${error ? ` ${error.message}` : ''}`)
}

/** Makes the known build tools emit their files for the given base path. */
export function withBasePath(script, base) {
  const setFlag = (text, tool, flag) =>
    text.replace(new RegExp(`(?<![\\w-])${tool}(?![\\w:-])([^&|;"]*)`, 'g'), (_, args) => {
      const others = args.replace(new RegExp(`\\s${flag}(=|\\s+)\\S+`, 'g'), '')
      return `${tool} ${flag}=${base}${others}`
    })
  let result = setFlag(script, 'vite build', '--base')
  result = setFlag(result, 'astro build', '--base')
  result = setFlag(result, 'ng build', '--base-href')
  return result.replace(/(?<![\w-])nux[ti] build(?![\w:-])/g, 'nuxt generate')
}

/**
 * Prefixes root-relative references such as "/logo.png" that build tools leave alone.
 * Only touches complete string or url() values that name a file which really exists in the build.
 */
export function prefixFileReferences(text, files, slug) {
  return text.replace(
    /(?<!\+\s*)(["'`(])\/(?!\/)([^"'`()\\\s?#]+\.[a-z0-9]+)(?=[\\"'`)\s?#])/gi,
    (match, open, path) => (files.has(path) ? `${open}/${slug}/${path}` : match),
  )
}

/** Never follows links, which readdir's own recursion does. */
export const listFiles = (directory, below = '') =>
  readdirSync(join(directory, below), { withFileTypes: true }).flatMap((entry) => {
    const path = below + entry.name
    if (entry.isDirectory()) return listFiles(directory, `${path}/`)
    return entry.isFile() ? [path] : []
  })

function prefixBuildOutput(output, slug) {
  const names = listFiles(output)
  const files = new Set(names)
  const texts = names.filter((name) => /\.(html|js|mjs|css|txt|json|webmanifest)$/.test(name))
  const contents = new Map(texts.map((name) => [name, readFileSync(join(output, name), 'utf8')]))
  const hashed = files.has('ngsw.json') || [...contents].some(([name, text]) => name.endsWith('.html') && /\sintegrity=/.test(text))
  if (hashed) {
    console.log('Dateien sind mit Prüfsummen gesichert, Pfade wie "/logo.png" bleiben deshalb unverändert.')
    return
  }
  let changed = 0
  for (const [name, text] of contents) {
    const result = prefixFileReferences(text, files, slug)
    if (result === text) continue
    writeFileSync(join(output, name), result)
    changed++
  }
  if (changed > 0) console.log(`Pfade wie "/logo.png" in ${changed} Dateien auf /${slug}/ umgestellt.`)
}

function findOutput(preferred) {
  const nested = existsSync('dist')
    ? readdirSync('dist', { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap(({ name }) => [`dist/${name}/browser`, `dist/${name}`])
    : []
  const candidates = preferred ? [preferred] : [...OUTPUT_DIRS, ...nested]
  const found = candidates.find((directory) => existsSync(join(directory, 'index.html')))
  if (found) return found
  throw new DeployError(
    preferred
      ? `Im Ausgabeordner "${preferred}" liegt keine index.html.`
      : 'Kein Ordner mit einer fertigen index.html gefunden. Den Ausgabeordner in der Verwaltung unter „Verbinden“ eintragen, z. B. public. Nur mit „.“ wird das ganze Repo veröffentlicht.',
  )
}

/** Next.js has no flags for this, so its config is wrapped for the duration of the build. */
function wrapNextConfig(slug, undo) {
  const existing = NEXT_CONFIGS.find((name) => existsSync(name))
  const original = existing && existing.replace('next.config', 'next.config.original')
  if (existing) renameSync(existing, original)
  writeFileSync(
    'next.config.mjs',
    `${original ? `import original from './${original}'` : 'const original = {}'}
export default async (phase, context) => {
  const config = typeof original === 'function' ? await original(phase, context) : original
  return {
    ...config,
    output: 'export',
    distDir: '.next',
    basePath: '/${slug}',
    images: { ...config.images, unoptimized: true },
  }
}
`,
  )
  undo.push(() => {
    rmSync('next.config.mjs')
    if (existing) renameSync(original, existing)
  })
}

/** The lockfile may lie further up, e.g. in a monorepo. */
function findPackageManager() {
  for (let directory = process.cwd(); ; directory = dirname(directory)) {
    const lockfile = Object.keys(LOCKFILES).find((name) => existsSync(join(directory, name)))
    if (lockfile) return { name: LOCKFILES[lockfile], directory, locked: true }
    if (existsSync(join(directory, '.git')) || directory === dirname(directory)) break
  }
  return { name: 'npm', directory: process.cwd(), locked: false }
}

function install({ name, directory, locked }) {
  if (name === 'bun') run('npm', ['install', '--global', 'bun'])
  if (name === 'pnpm' || name === 'yarn') {
    // Picks the version named in package.json.
    run('npm', ['install', '--global', '--force', 'corepack'])
    run('corepack', ['enable'])
    process.env.COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'
  }
  run(name, name === 'npm' && locked ? ['ci'] : ['install'], { cwd: directory })
}

/** Returns the output folder if the framework determines it. */
function build(slug, manifest, script, output, packageManager, undo) {
  const env = { ...process.env, BASE_PATH: `/${slug}/` }
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies }
  const server = SERVER_FRAMEWORKS.find((name) => name in dependencies)
  if (server) {
    if (!output) {
      throw new DeployError(`${server} rendert normalerweise auf einem Server. Den statischen Export einrichten, den Pfad aus BASE_PATH lesen und den Ausgabeordner in der Verwaltung eintragen.`)
    }
    return run(packageManager, ['run', script], { env })
  }

  const base = `/${slug}/`
  const source = readFileSync('package.json', 'utf8')
  const scripts = Object.fromEntries(
    Object.entries(manifest.scripts).map(([name, command]) => [name, withBasePath(command, base)]),
  )
  writeFileSync('package.json', JSON.stringify({ ...manifest, scripts }, null, 2))
  undo.push(() => writeFileSync('package.json', source))
  if ('next' in dependencies) wrapNextConfig(slug, undo)

  run(packageManager, ['run', script], {
    env: { ...env, NUXT_APP_BASE_URL: base, PUBLIC_URL: base.slice(0, -1) },
  })
  if ('next' in dependencies) return 'out'
  if ('nuxt' in dependencies) return '.output/public'
}

/** Reads the _headers format of Cloudflare and Netlify. */
export function parseHeaders(text) {
  const rules = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    if (!/^\s/.test(line)) {
      rules.push({ path: line.trim(), set: [], unset: [] })
      continue
    }
    const rule = rules.at(-1)
    const [, removed, name, value] = /^\s+(?:!\s*(\S+)|([^:\s]+):\s*(.*?))\s*$/.exec(line) ?? []
    if (!rule || !(removed || name)) throw new DeployError(`Zeile in _headers nicht verstanden: ${line.trim()}`)
    if (removed) rule.unset.push(removed)
    else rule.set.push([name, value])
  }
  // Rules for a complete address belong to another host.
  return rules.filter(({ path }) => path.startsWith('/'))
}

/** Builds one project and copies its finished files to the target folder. */
function buildProject({ path, directory, script, output }, target, installed) {
  const root = process.cwd()
  const undo = []
  try {
    if (directory) {
      if (!existsSync(directory)) throw new DeployError(`Den Ordner "${directory}" gibt es im Repo nicht.`)
      process.chdir(directory)
    }
    const manifest = existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')) : {}
    manifest.scripts ??= {}
    if (script && !manifest.scripts[script]) throw new DeployError(`In package.json gibt es kein Skript "${script}".`)

    if (manifest.scripts[script || 'build']) {
      const packageManager = findPackageManager()
      if (installed && !installed.has(packageManager.directory)) {
        install(packageManager)
        installed.add(packageManager.directory)
      }
      const known = build(path, manifest, script || 'build', output, packageManager.name, undo)
      output ||= known
    }

    const source = resolve(findOutput(output))
    cpSync(source, target, {
      recursive: true,
      dereference: true,
      filter: (path) => path === source || !/^(\.(?!well-known$)|node_modules$)/.test(basename(path)),
    })
    prefixBuildOutput(target, path)
    console.log(`\n${listFiles(target).length} Dateien aus "${source}".`)
  } finally {
    for (const step of undo.reverse()) step()
    process.chdir(root)
  }
}

/** What the platform has to know about the files. Links are skipped, so nothing outside the folder gets in. */
function describeFiles(target) {
  const special = (name) => {
    const file = join(target, name)
    const text = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, 'utf8') : ''
    rmSync(file, { force: true, recursive: true })
    return text
  }
  const headers = parseHeaders(special('_headers'))
  if (special('_redirects')) console.log('Hinweis: _redirects wird nicht unterstützt und deshalb ignoriert.')

  const files = listFiles(target).map((name) => {
    const content = readFileSync(join(target, name))
    if (content.length > MAX_FILE_SIZE) throw new DeployError(`${name} ist größer als 25 MB.`)
    return { path: name, hash: createHash('sha256').update(content).digest('hex'), size: content.length }
  })
  const names = files.map(({ path }) => path)
  const pages = names.filter((name) => extname(name) === '.html')
  const notFound = names.includes('404.html') ? '404-page' : pages.length === 1 ? 'single-page-application' : 'none'
  console.log(`${files.length} Dateien, unbekannte Pfade: ${notFound}.`)
  return { headers, files, notFound }
}

/** Proves to the platform which repo and branch this run belongs to, without a stored secret. */
async function workflowToken(platform) {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: token } = process.env
  if (!url || !token) throw new DeployError('Dem Workflow fehlt "permissions: id-token: write".')
  const response = await request(`${url}&audience=${encodeURIComponent(platform)}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  return (await response.json()).value
}

/** Retries what can pass by itself, so one dropped connection does not end a deployment. */
async function request(url, init, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, init).catch((error) => error)
    if (response instanceof Response && response.ok) return response
    const temporary = !(response instanceof Response) || response.status >= 500 || response.status === 429
    if (!temporary || attempt === attempts) {
      const body = response instanceof Response ? await response.json().catch(() => null) : null
      const details = Object.values(body?.fields ?? {}).join(' ')
      throw new DeployError([body?.error ?? `Keine Antwort von ${new URL(url).host} (${response.status ?? response.message}).`, details].join(' ').trim())
    }
    await new Promise((done) => setTimeout(done, 500 * 2 ** attempt))
  }
}

async function uploadProject(platform, path, target) {
  const { headers, files, notFound } = describeFiles(target)
  const response = await request(`${platform}/api/deploy`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await workflowToken(platform)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, notFound, headers, files }),
  })
  const { token, missing } = await response.json()
  console.log(`${missing.length} neue oder geänderte Dateien werden hochgeladen.`)

  const names = new Map(files.map((file) => [file.hash, file.path]))
  const queue = [...missing]
  const authorization = { Authorization: `Bearer ${token}` }
  await Promise.all(
    Array.from({ length: PARALLEL_UPLOADS }, async () => {
      for (let hash = queue.pop(); hash; hash = queue.pop()) {
        await request(`${platform}/api/deploy/files/${hash}`, {
          method: 'PUT',
          headers: { ...authorization, 'Content-Type': 'application/octet-stream' },
          body: readFileSync(join(target, names.get(hash))),
        })
      }
    }),
  )
  await request(`${platform}/api/deploy/finish`, { method: 'POST', headers: { ...authorization, 'Content-Type': 'application/json' } })
  console.log(`✔ Online: ${platform}/${path}/`)
}

function platformAddress() {
  const address = process.env.PLATFORM ?? ''
  if (!/^https?:\/\//.test(address)) throw new DeployError('Die Eingabe "platform" braucht die Adresse der Plattform.')
  return new URL(address).origin
}

/** Taken from the platform's own answer and never from the build. */
const projects = () => JSON.parse(process.env.PROJECTS)

/** Runs a step with a folder that is gone afterwards. */
async function inWorkspace(step) {
  const workspace = mkdtempSync(join(tmpdir(), 'project-deploy-'))
  try {
    await step(workspace)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
}

const steps = {
  async settings() {
    const platform = platformAddress()
    const response = await request(`${platform}/api/deploy/projects`, {
      headers: { Authorization: `Bearer ${await workflowToken(platform)}` },
    })
    const found = await response.json()
    for (const { path } of found) console.log(`/${path}`)
    appendFileSync(process.env.GITHUB_OUTPUT, `projects=${JSON.stringify(found)}\n`)
  },

  /** One archive instead of single files keeps unusual names intact. */
  build: () =>
    inWorkspace((workspace) => {
      const installed = new Set()
      for (const [index, project] of projects().entries()) {
        console.log(`\n=== /${project.path} ===`)
        const target = join(workspace, String(index))
        mkdirSync(target)
        buildProject(project, target, installed)
      }
      run('tar', ['-czf', process.env.ARCHIVE, '-C', workspace, '.'])
    }),

  upload: () =>
    inWorkspace(async (workspace) => {
      const platform = platformAddress()
      run('tar', ['-xzf', process.env.ARCHIVE, '-C', workspace, '--no-same-owner'])
      for (const [index, { path }] of projects().entries()) {
        console.log(`\n=== /${path} ===`)
        await uploadProject(platform, path, join(workspace, String(index)))
      }
    }),

  check: ({ path, script, output }) =>
    inWorkspace((workspace) => {
      if (!path) throw new DeployError('Bitte den Pfad auf der Plattform angeben: check --path=mein-projekt')
      buildProject({ path, script, output }, workspace, null)
      for (const file of describeFiles(workspace).files.slice(0, 50)) console.log(`  /${path}/${file.path}`)
    }),
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { path: { type: 'string' }, script: { type: 'string' }, output: { type: 'string' } },
  })
  const step = steps[positionals[0]]
  if (!step) throw new DeployError(`Unbekannter Schritt. Möglich sind: ${Object.keys(steps).join(', ')}.`)
  await step(values)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main()
  } catch (error) {
    if (!(error instanceof DeployError)) throw error
    console.error(process.env.GITHUB_ACTIONS ? `::error::${error.message}` : `\n✘ ${error.message}`)
    process.exitCode = 1
  }
}
