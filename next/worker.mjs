// The Worker of a Next.js project. It has no address: only the check of the platform can reach it.
import './prepare.mjs'
import { rememberAddress } from './own-address.mjs'
import next from './worker.js'
// Loaded here already, because starting a Worker may take a second, but answering a request only 10 ms on
// the free plan. OpenNext itself would wait for the first request.
import './server-functions/default/handler.mjs'

export { ProjectCache } from './storage.mjs'

const FILES = '/_next/static/'
/** Prepared pages, which next/cache.mjs reads. Nobody gets them past the middleware of the project. */
const INTERNAL = '/cdn-cgi/'

/** @param {string} path */
function decode(path) {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

export default {
  async fetch(request, env, context) {
    const { pathname } = new URL(request.url)
    if (decode(pathname).toLowerCase().startsWith(INTERNAL)) return new Response('Not found', { status: 404 })
    // Their names change with their content. Skipping Next.js saves the scarce CPU time of the free plan.
    if (pathname.startsWith(FILES)) {
      const file = await env.ASSETS.fetch(request)
      const response = new Response(file.body, file)
      if (file.ok) response.headers.set('Cache-Control', 'private, max-age=31536000, immutable')
      return response
    }
    rememberAddress(request)
    return next.fetch(request, env, context)
  },
}
