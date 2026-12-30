// Builds the projects of a repo and uploads them to a Projects-Platform. The jobs in
// .github/workflows/deploy.yml run it in three steps, so that code of the project and its
// dependencies never runs where the upload token can be requested:
//
//   settings  asks the platform which projects belong to this repo and branch
//   build     installs and builds them and packs the finished files, without any credentials
//   upload    sends the files to Cloudflare or Vercel, wherever the platform runs, with a permission from the platform, and never executes them
//
// AI agents use a fourth one for previews without a repo. The platform gives them the complete command:
//
//   preview   uploads a finished folder, with a token that is good for this one upload
//
// To try a build without uploading, run this in the folder of a project:
// `node deploy.mjs check [--script=…] [--output=…] [--server]`
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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
const MAX_FILES = 20_000
/** What the platform can pass on. */
const MAX_SERVER_SIZE = 25 * 1024 * 1024
/** For the Workers of projects with a server. The code is built for exactly this date. */
const COMPATIBILITY_DATE = '2026-12-17'
/** The platform sets these for every Worker with a server, and no others. */
const PLATFORM_FLAGS = ['nodejs_compat', 'global_fetch_strictly_public']
/** Adapter, configuration and Worker for Next.js, installed into a folder of their own. */
const NEXT_TOOLS = join(dirname(fileURLToPath(import.meta.url)), 'next')
/** The Worker around the one that Astro builds. */
const ASTRO_TOOLS = join(dirname(fileURLToPath(import.meta.url)), 'astro')
/** Where @astrojs/cloudflare puts its Worker. */
const ASTRO_OUTPUT = '.cloudflare/output/v1/workers/default'
const PARALLEL_UPLOADS = 3
/** How often Vercel may name missing files, in case it does not name all at once. */
const VERCEL_ROUNDS = 5
/** How long the provider may take until a new address works. */
const PROBE_SECONDS = Number(process.env.PROBE_SECONDS ?? 90)
/** Set by the check in front of every project, on every answer. */
const CHECK_HEADER = 'X-Projects-Platform'

/** What browsers insist on; Cloudflare delivers a file with the type it was uploaded with. */
const TYPES = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', xml: 'text/xml', vtt: 'text/vtt', ics: 'text/calendar',
  json: 'application/json', map: 'application/json', geojson: 'application/geo+json', webmanifest: 'application/manifest+json',
  wasm: 'application/wasm', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', rtf: 'application/rtf',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', ico: 'image/vnd.microsoft.icon', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', aac: 'audio/aac',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
/** "application/null" is Cloudflare's word for delivering a file without a type. */
export function contentType(name) {
  const extension = extname(name).slice(1).toLowerCase()
  const type = Object.hasOwn(TYPES, extension) ? TYPES[extension] : 'application/null'
  return type.startsWith('text/') ? `${type}; charset=utf-8` : type
}

class DeployError extends Error {}

function run(command, args, options = {}) {
  console.log(`\n> ${command} ${args.join(' ')}`)
  const { status, error } = spawnSync(command, args, { stdio: 'inherit', shell: process.platform === 'win32', ...options })
  if (status !== 0) throw new DeployError(`"${command} ${args.join(' ')}" ist fehlgeschlagen.${error ? ` ${error.message}` : ''}`)
}

/**
 * Every project has an address of its own and runs at its root. A build script may still name another
 * path, e.g. from GitHub Pages. Nuxt has to generate files instead of a server.
 */
export function atRoot(script) {
  const setFlag = (text, tool, flag) =>
    text.replace(new RegExp(`(?<![\\w-])${tool}(?![\\w:-])([^&|;"]*)`, 'g'), (_, args) => {
      const others = args.replace(new RegExp(`\\s${flag}(=|\\s+)\\S+`, 'g'), '')
      return `${tool} ${flag}=/${others}`
    })
  let result = setFlag(script, 'vite build', '--base')
  result = setFlag(result, 'astro build', '--base')
  result = setFlag(result, 'ng build', '--base-href')
  return result.replace(/(?<![\w-])nux[ti] build(?![\w:-])/g, 'nuxt generate')
}

/** Never follows links, which readdir's own recursion does. */
export const listFiles = (directory, below = '') =>
  readdirSync(join(directory, below), { withFileTypes: true }).flatMap((entry) => {
    const path = below + entry.name
    if (entry.isDirectory()) return listFiles(directory, `${path}/`)
    return entry.isFile() ? [path] : []
  })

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

/**
 * Next.js has no flags for this, so its config is wrapped for the duration of the build. With `server` only
 * projects that ask for a static export themselves get one.
 */
function wrapNextConfig(undo, server) {
  const existing = NEXT_CONFIGS.find((name) => existsSync(name))
  const original = existing && existing.replace('next.config', 'next.config.original')
  if (existing) renameSync(existing, original)
  writeFileSync(
    'next.config.mjs',
    `${original ? `import original from './${original}'` : 'const original = {}'}
export default async (phase, context) => {
  const config = typeof original === 'function' ? await original(phase, context) : original
  const output = ${server} && config.output !== 'export' ? 'standalone' : 'export'
  return {
    ...config,
    output,
    distDir: '.next',
    basePath: '',
    assetPrefix: undefined,
    images: { ...config.images, ...(output === 'export' && { unoptimized: true }) },
  }
}
`,
  )
  undo.push(() => {
    rmSync('next.config.mjs')
    if (existing) renameSync(original, existing)
  })
}

/** The versions the adapter knows, see peerDependencies of @opennextjs/cloudflare. */
export function runsOnServer(version) {
  const [major, minor, patch] = version.split(/[.-]/).map(Number)
  const isSince = (wantedMinor, wantedPatch) => minor > wantedMinor || (minor === wantedMinor && patch >= wantedPatch)
  return major > 16 || (major === 16 && isSince(5, 2)) || (major === 15 && isSince(5, 31))
}

/** Turns the finished build of Next.js into the code of a Worker in `server`. Returns the folder with its files. */
function packNextServer(server, undo) {
  const output = resolve('.open-next')
  const tools = mkdtempSync(join(tmpdir(), 'projects-platform-next-'))
  undo.push(() => {
    rmSync(tools, { recursive: true, force: true })
    rmSync(output, { recursive: true, force: true })
  })
  cpSync(NEXT_TOOLS, tools, { recursive: true, filter: (path) => basename(path) !== 'node_modules' })
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: tools })

  // Its bindings are only for bundling. The real ones come from the platform.
  const config = join(tools, 'wrangler.json')
  writeFileSync(
    config,
    JSON.stringify({
      name: 'server',
      main: join(output, 'entry.mjs'),
      compatibility_date: COMPATIBILITY_DATE,
      compatibility_flags: PLATFORM_FLAGS,
      assets: { directory: join(output, 'assets'), binding: 'ASSETS', run_worker_first: true, html_handling: 'none', not_found_handling: 'none' },
      durable_objects: { bindings: [{ name: 'PROJECT_CACHE', class_name: 'ProjectCache' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['ProjectCache'] }],
      services: [{ binding: 'WORKER_SELF_REFERENCE', service: 'server' }],
    }),
  )
  const env = { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', NEXT_TELEMETRY_DISABLED: '1' }
  const call = (script, args) => run(process.execPath, [join(tools, 'node_modules', script), ...args], { env, shell: false })

  call('@opennextjs/cloudflare/dist/cli/index.js', ['build', '--skipNextBuild', '-c', config, '--openNextConfigPath', join(tools, 'open-next.config.mjs')])
  cpSync(join(tools, 'worker.mjs'), join(output, 'entry.mjs'))
  for (const name of ['prepare.mjs', 'own-address.mjs', 'storage.mjs']) cpSync(join(tools, name), join(output, name))
  if (existsSync(join(output, 'cache'))) {
    cpSync(join(output, 'cache'), join(output, 'assets/cdn-cgi/_next_cache'), { recursive: true })
  }
  const bundle = join(tools, 'bundle')
  call('wrangler/bin/wrangler.js', ['deploy', '-c', config, '--dry-run', '--minify', '--outdir', bundle])
  mkdirSync(server)
  for (const name of listFiles(bundle).filter((name) => /\.(js|wasm)$/.test(name))) cpSync(join(bundle, name), join(server, name))
  return join(output, 'assets')
}

/** Turns the Worker that Astro has built into a single file in `server`. Returns the folder with its files. */
function packAstroServer(server, undo) {
  const { compatibilityFlags = [], env: bindings = {} } = JSON.parse(readFileSync(join(ASTRO_OUTPUT, 'worker.config.json'), 'utf8'))
  const missing = Object.keys(bindings).filter((name) => name !== 'ASSETS')
  if (missing.length > 0) {
    throw new DeployError(`Astro erwartet ${missing.join(', ')} von Cloudflare, das bietet die Plattform nicht. In astro.config "session: false" und "imageService: 'passthrough'" setzen.`)
  }
  const unknownFlags = compatibilityFlags.filter((flag) => !PLATFORM_FLAGS.includes(flag))
  if (unknownFlags.length > 0) console.log(`Hinweis: Diese Einstellungen für Cloudflare übernimmt die Plattform nicht: ${unknownFlags.join(', ')}.`)
  const tools = mkdtempSync(join(tmpdir(), 'projects-platform-astro-'))
  undo.push(() => rmSync(tools, { recursive: true, force: true }))
  cpSync(NEXT_TOOLS, tools, { recursive: true, filter: (path) => basename(path) !== 'node_modules' })
  cpSync(join(ASTRO_TOOLS, 'worker.mjs'), join(tools, 'entry.mjs'))
  for (const name of ['pages.mjs', 'page-cache.mjs']) cpSync(join(ASTRO_TOOLS, name), join(tools, name))
  writeFileSync(join(tools, 'build.mjs'), `export const BUILD = '${randomUUID()}'\n`)
  cpSync(join(ASTRO_OUTPUT, 'bundle'), join(tools, 'bundle'), { recursive: true })
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: tools })
  const config = join(tools, 'wrangler.json')
  writeFileSync(
    config,
    JSON.stringify({
      name: 'server',
      main: join(tools, 'entry.mjs'),
      compatibility_date: COMPATIBILITY_DATE,
      compatibility_flags: PLATFORM_FLAGS,
      durable_objects: { bindings: [{ name: 'PROJECT_CACHE', class_name: 'ProjectCache' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['ProjectCache'] }],
    }),
  )
  const packed = join(tools, 'packed')
  run(process.execPath, [join(tools, 'node_modules/wrangler/bin/wrangler.js'), 'deploy', '-c', config, '--dry-run', '--minify', '--outdir', packed], {
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
    shell: false,
  })
  mkdirSync(server)
  for (const name of listFiles(packed).filter((name) => /\.(js|wasm)$/.test(name))) cpSync(join(packed, name), join(server, name))
  return resolve(ASTRO_OUTPUT, 'assets')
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
function build(manifest, script, output, { name: packageManager, directory }, server, undo) {
  // BASE_PATH is for projects that read their path from it.
  const env = { ...process.env, BASE_PATH: '/' }
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies }
  const framework = SERVER_FRAMEWORKS.find((name) => name in dependencies)
  if (framework) {
    if (!output) {
      throw new DeployError(`${framework} rendert normalerweise auf einem Server. Den statischen Export einrichten und den Ausgabeordner in der Verwaltung eintragen.`)
    }
    return run(packageManager, ['run', script], { env })
  }

  const source = readFileSync('package.json', 'utf8')
  const scripts = Object.fromEntries(
    Object.entries(manifest.scripts).map(([name, command]) => [name, atRoot(command)]),
  )
  writeFileSync('package.json', JSON.stringify({ ...manifest, scripts }, null, 2))
  undo.push(() => writeFileSync('package.json', source))
  // From an earlier build.
  rmSync(ASTRO_OUTPUT, { recursive: true, force: true })
  let nextOnServer = false
  if ('next' in dependencies) {
    const { version } = createRequire(resolve('package.json'))('next/package.json')
    // An output folder in the settings means that the project comes as files.
    nextOnServer = Boolean(server) && !output && runsOnServer(version)
    if (server && !output && !nextOnServer) {
      console.log(`Hinweis: Next.js ${version} läuft hier nur als statischer Export. Mit Server geht es ab 15.5.31 oder 16.5.2.`)
    }
    wrapNextConfig(undo, nextOnServer)
    rmSync('out', { recursive: true, force: true })
    // Where the dependencies lie. The adapter looks for them in the same place.
    env.NEXT_PRIVATE_OUTPUT_TRACE_ROOT = directory
  }

  run(packageManager, ['run', script], {
    env: { ...env, NUXT_APP_BASE_URL: '/', PUBLIC_URL: '' },
  })
  if (nextOnServer && !existsSync('out/index.html')) return packNextServer(server, undo)
  if (!output && existsSync(join(ASTRO_OUTPUT, 'assets'))) {
    // Without a page for the server the adapter leaves only files.
    if (!existsSync(join(ASTRO_OUTPUT, 'bundle'))) return join(ASTRO_OUTPUT, 'assets')
    if (server) return packAstroServer(server, undo)
  }
  if ('next' in dependencies) return 'out'
  if ('nuxt' in dependencies) return '.output/public'
}

/** Next to the files, so that the two never mix. */
const serverOf = (target) => `${target}-server`

/** Leaves out hidden files, which may hold secrets, and dependencies. */
function copyFiles(source, target, { followLinks = true } = {}) {
  cpSync(source, target, {
    recursive: true,
    dereference: followLinks,
    filter: (path) => path === source || !/^(\.(?!well-known$)|node_modules$)/.test(basename(path)),
  })
  console.log(`\n${listFiles(target).length} Dateien aus "${source}".`)
}

/**
 * Builds one project and copies its finished files to the target folder. If the platform can run code on a
 * server and the project has some, it goes to serverOf(target).
 */
function buildProject({ directory, script, output, server }, target, installed) {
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
      const known = build(manifest, script || 'build', output, packageManager, server && serverOf(target), undo)
      output ||= known
    }

    copyFiles(existsSync(serverOf(target)) ? output : resolve(findOutput(output)), target)
  } finally {
    for (const step of undo.reverse()) step()
    process.chdir(root)
  }
}

/** What the provider has to know about the files. Links are skipped, so nothing outside the folder gets in. */
function describeFiles(target) {
  const special = (name) => {
    const file = join(target, name)
    const text = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, 'utf8') : ''
    rmSync(file, { force: true, recursive: true })
    return text
  }
  const headers = special('_headers')
  const redirects = special('_redirects')

  const names = listFiles(target)
  if (names.length > MAX_FILES) throw new DeployError(`Mehr als ${MAX_FILES.toLocaleString('de')} Dateien sind nicht möglich.`)
  const manifest = {}
  const files = new Map()
  for (const name of names) {
    const content = readFileSync(join(target, name))
    if (content.length > MAX_FILE_SIZE) throw new DeployError(`${name} ist größer als 25 MB.`)
    // The type belongs to it, because Cloudflare keeps it together with the content.
    const hash = createHash('sha256').update(content).update(`\0${contentType(name)}`).digest('hex').slice(0, 32)
    manifest[`/${name}`] = { hash, size: content.length }
    files.set(hash, name)
  }
  const pages = names.filter((name) => extname(name) === '.html')
  const notFound = names.includes('404.html') ? '404-page' : pages.length === 1 ? 'single-page-application' : 'none'
  console.log(`${names.length} Dateien, unbekannte Pfade: ${notFound}.`)
  return { headers, redirects, manifest, files, notFound }
}

/** The code of a project with a server, or null. */
function readServer(target) {
  const directory = serverOf(target)
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return null
  const modules = listFiles(directory).map((name) => ({ name, content: readFileSync(join(directory, name)) }))
  const size = modules.reduce((sum, { content }) => sum + content.length, 0)
  const megabytes = (size / 1024 / 1024).toLocaleString('de', { maximumFractionDigits: 1 })
  if (size > MAX_SERVER_SIZE) throw new DeployError(`Der Servercode ist ${megabytes} MB groß, möglich sind 25 MB.`)
  console.log(`Servercode: ${megabytes} MB.`)
  return modules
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
      const details = [...Object.values(body?.fields ?? {}), ...(body?.errors ?? []).map(({ message }) => message)].join(' ')
      // Vercel wraps its message in an object.
      throw new DeployError([body?.error?.message ?? body?.error ?? `Keine Antwort von ${new URL(url).host} (${response.status ?? response.message}).`, details].join(' ').trim())
    }
    await new Promise((done) => setTimeout(done, 500 * 2 ** attempt))
  }
}

/** Runs a few tasks at the same time until none is left. */
async function inParallel(tasks, run) {
  const queue = [...tasks]
  await Promise.all(
    Array.from({ length: PARALLEL_UPLOADS }, async () => {
      while (queue.length > 0) await run(queue.pop())
    }),
  )
}

/** Sends the files Cloudflare does not have yet and returns its confirmation that all have arrived. */
async function sendFiles(uploadUrl, { jwt, buckets }, target, files) {
  const count = buckets.flat().length
  console.log(count === 0 ? 'Alle Dateien sind schon bei Cloudflare.' : `${count} neue oder geänderte Dateien werden hochgeladen.`)
  // Without anything to send, the permission is already the confirmation.
  let confirmation = count === 0 ? jwt : null
  await inParallel(buckets, async (bucket) => {
    const body = new FormData()
    for (const hash of bucket) {
      const name = files.get(hash)
      body.set(hash, new File([readFileSync(join(target, name)).toString('base64')], hash, { type: contentType(name) }))
    }
    const response = await request(uploadUrl, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body })
    // Comes with whichever part arrives last.
    confirmation = (await response.json()).result?.jwt ?? confirmation
  })
  if (!confirmation) throw new DeployError('Cloudflare hat den Empfang der Dateien nicht bestätigt. Bitte noch einmal starten.')
  return confirmation
}

/**
 * Vercel only says which files it needs once it knows all of them. So the platform is asked to publish
 * first, and again after the missing files have been sent.
 */
async function publishOnVercel({ uploadUrl, token }, target, manifest, finish) {
  const list = []
  const names = new Map()
  for (const [path, { size }] of Object.entries(manifest)) {
    const name = path.slice(1)
    const sha = createHash('sha1').update(readFileSync(join(target, name))).digest('hex')
    list.push([name, sha, size])
    names.set(sha, name)
  }
  for (let round = 0; round < VERCEL_ROUNDS; round++) {
    const result = await finish(JSON.stringify(list))
    if (!result.missing) return result
    console.log(`${result.missing.length} neue oder geänderte Dateien werden hochgeladen.`)
    await inParallel(result.missing, async (sha) => {
      if (!names.has(sha)) throw new DeployError('Vercel fragt nach einer Datei, die nicht zum Projekt gehört.')
      await request(uploadUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'x-vercel-digest': sha },
        body: readFileSync(join(target, names.get(sha))),
      })
    })
  }
  throw new DeployError('Vercel hat nicht alle Dateien angenommen. Bitte noch einmal starten.')
}

/**
 * Opens the project the way a stranger would and makes sure that the check of the platform answers.
 * Returns "checked", "open" if the files come without it, or "unknown" if the address does not work yet.
 */
async function probe(address) {
  let result = 'unknown'
  for (const end = Date.now() + PROBE_SECONDS * 1000; Date.now() < end; await new Promise((done) => setTimeout(done, 2000))) {
    // Another address every time, so that no cache answers.
    const response = await fetch(`${address}/?probe=${Date.now()}`, { redirect: 'manual', headers: { Accept: 'text/html' } }).catch(() => null)
    if (response?.headers.has(CHECK_HEADER)) return 'checked'
    // While an address is new, the provider answers with errors.
    result = response?.ok ? 'open' : 'unknown'
  }
  return result
}

/**
 * Sends the files and publishes them. Returns the platform's answer, and `open` if the address turned out
 * to deliver files without the check.
 */
async function publish(platform, target, start) {
  const { headers, redirects, manifest, files, notFound } = describeFiles(target)
  const modules = readServer(target)
  const { token, uploadUrl, cloudflare, vercel } = await start(JSON.stringify({ manifest }), Boolean(modules))

  const finish = async (proof) => {
    if (modules) {
      const settings = Buffer.from(
        JSON.stringify({
          files: proof,
          headers,
          redirects,
          compatibilityDate: COMPATIBILITY_DATE,
          modules: modules.map(({ name, content }) => ({ name, size: content.length })),
        }),
      )
      const finished = await request(`${platform}/api/deploy/finish/server`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-Settings-Size': String(settings.length) },
        body: Buffer.concat([settings, ...modules.map(({ content }) => content)]),
      })
      return finished.json()
    }
    const finished = await request(`${platform}/api/deploy/finish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: proof, notFound, headers, redirects }),
    })
    return finished.json()
  }
  const result = vercel
    ? await publishOnVercel(vercel, target, manifest, finish)
    : await finish(await sendFiles(uploadUrl, cloudflare.result, target, files))

  const state = await probe(result.address)
  if (state === 'unknown') console.log(`Hinweis: ${result.address} antwortet noch nicht. Bei einer neuen Adresse kann das ein paar Minuten dauern.`)
  return { ...result, open: state === 'open' }
}

const failOpen = (address) => {
  throw new DeployError(`${address} hat Dateien ohne Zugangsprüfung ausgeliefert und wurde deshalb abgeschaltet.`)
}

async function uploadProject(platform, path, target) {
  const query = `?path=${encodeURIComponent(path)}`
  const asRun = async () => ({ Authorization: `Bearer ${await workflowToken(platform)}`, 'Content-Type': 'application/json' })
  const { address, open } = await publish(platform, target, async (body, server) =>
    (await request(`${platform}/api/deploy${query}${server ? '&server=1' : ''}`, { method: 'POST', headers: await asRun(), body })).json(),
  )
  if (open) {
    await request(`${platform}/api/deploy/withdraw${query}`, { method: 'POST', headers: await asRun() })
    failOpen(address)
  }
  console.log(`✔ Online: ${platform}/${path}/ (${address})`)
}

async function uploadPreview(platform, token, target) {
  const authorize = (value) => ({ Authorization: `Bearer ${value}`, 'Content-Type': 'application/json' })
  const { address, open, withdrawToken } = await publish(platform, target, async (body) => ({
    ...(await (await request(`${platform}/api/deploy/preview`, { method: 'POST', headers: authorize(token), body })).json()),
    token,
  }))
  if (open) {
    await request(`${platform}/api/deploy/preview/withdraw`, { method: 'POST', headers: authorize(withdrawToken) })
    failOpen(address)
  }
  console.log(`✔ Preview online: ${address}`)
}

function platformAddress() {
  const address = process.env.PLATFORM ?? ''
  if (!/^https?:\/\//.test(address)) throw new DeployError('Die Eingabe "platform" (PLATFORM) braucht die Adresse der Plattform.')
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

  preview: (_, folder) =>
    inWorkspace(async (workspace) => {
      const token = process.env.UPLOAD_TOKEN
      if (!token) throw new DeployError('Es fehlt UPLOAD_TOKEN. Den Befehl dafür gibt die Plattform aus.')
      if (!folder || !existsSync(join(folder, 'index.html'))) {
        throw new DeployError(`Im Ordner "${folder ?? ''}" liegt keine index.html. Gib den Ordner mit dem fertigen Build an, z. B. dist.`)
      }
      // Links could lead out of the folder, and here nobody has reviewed them in a repo.
      copyFiles(resolve(folder), workspace, { followLinks: false })
      await uploadPreview(platformAddress(), token, workspace)
    }),

  check: ({ script, output, server }) =>
    inWorkspace((workspace) => {
      const target = join(workspace, 'files')
      mkdirSync(target)
      buildProject({ script, output, server }, target, null)
      readServer(target)
      for (const path of Object.keys(describeFiles(target).manifest).slice(0, 50)) console.log(`  ${path}`)
    }),
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { script: { type: 'string' }, output: { type: 'string' }, server: { type: 'boolean' } },
  })
  const step = steps[positionals[0]]
  if (!step) throw new DeployError(`Unbekannter Schritt. Möglich sind: ${Object.keys(steps).join(', ')}.`)
  await step(values, positionals[1])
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
