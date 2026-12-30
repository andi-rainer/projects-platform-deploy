// Keeps finished pages, because rendering one often takes more CPU time than the free plan allows. How long
// is set on the platform, per project. An older page is still delivered, while a request of its own, with CPU
// time of its own, renders the next one. If that fails, the older page stays.

/** Asks for a page that is not taken from the cache. Its value is the build, which nobody outside knows. */
const RENEW = 'X-Platform-Renew'
/** Shows where a page came from: fresh, old or new. */
const SOURCE = 'X-Platform-Cache'
const nameOf = (url) => `page/${url.pathname}`

/**
 * Only what is the same for everybody. A search could have any number of values, and cookies mean that the
 * project may know the visitor.
 * @param {Request} request @param {URL} url
 */
const mayRead = (request, url) =>
  request.method === 'GET' && !url.search && !request.headers.has('Cookie') && !request.headers.has('Authorization') && !request.headers.has('Range')

/** @param {Response} response */
const mayKeep = ({ status, headers }) =>
  status === 200 &&
  /^text\/html\b/i.test(headers.get('Content-Type') ?? '') &&
  !headers.has('Set-Cookie') &&
  !/\b(no-store|no-cache|private)\b/i.test(headers.get('Cache-Control') ?? '') &&
  /^(\s*accept-encoding\s*)?$/i.test(headers.get('Vary') ?? '')

/** The cache only saves work. A page still has to appear when it is unavailable, e.g. at the daily limit. */
async function attempt(action) {
  try {
    return await action()
  } catch (error) {
    console.error('The page cache is not available:', error)
    return null
  }
}

/** @param {Response} response @param {string} source */
function mark(response, source) {
  const marked = new Response(response.body, response)
  marked.headers.set(SOURCE, source)
  return marked
}

/**
 * @param {(request: Request, env: any, context: any) => Promise<Response>} render
 * @param {string} build Pages of another build are never delivered.
 */
export function withPageCache(render, build) {
  /** Pages this instance is renewing at the moment. */
  const renewing = new Set()

  return async (request, env, context) => {
    const seconds = Number(env.PAGE_CACHE_SECONDS)
    const url = new URL(request.url)
    if (!(seconds > 0) || !mayRead(request, url)) return render(request, env, context)

    const storage = env.PROJECT_CACHE.getByName('cache')
    const name = nameOf(url)
    const isRenewal = request.headers.get(RENEW) === build

    if (!isRenewal) {
      const entry = await attempt(() => storage.read(build, name))
      if (entry) {
        const isOld = Date.now() - entry.lastModified > seconds * 1000
        if (isOld && !renewing.has(name)) {
          renewing.add(name)
          const headers = new Headers(request.headers)
          headers.set(RENEW, build)
          context.waitUntil(
            env.WORKER_SELF_REFERENCE.fetch(new Request(url, { headers, redirect: 'manual' }))
              .then((response) => response.arrayBuffer())
              .catch((error) => console.error('The page could not be renewed:', error))
              .finally(() => renewing.delete(name)),
          )
        }
        const { headers, body } = JSON.parse(entry.value)
        return mark(new Response(body, { headers }), isOld ? 'old' : 'fresh')
      }
    }

    const response = await render(request, env, context)
    if (mayKeep(response)) {
      const copy = response.clone()
      context.waitUntil(attempt(async () => storage.write(build, name, JSON.stringify({ headers: [...copy.headers], body: await copy.text() }))))
      return mark(response, 'new')
    }
    // The page is gone or has become personal. After an error of the project the last good one stays.
    if (isRenewal && response.status < 500) await attempt(() => storage.remove(build, name))
    return response
  }
}
