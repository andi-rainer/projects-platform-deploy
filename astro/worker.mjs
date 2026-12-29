// The Worker of an Astro project. It has no address: only the check of the platform can reach it.
import { rememberAddress } from './own-address.mjs'
import astro from './bundle/entry.mjs'
// Astro would load its pages with the first request. Starting a Worker may take a second, but answering a
// request only 10 ms on the free plan. packAstroServer in deploy.mjs writes this file.
import './preload.mjs'

// The platform connects every project with a server to a cache of this name. Astro does not use it.
export { ProjectCache } from './storage.mjs'

export default {
  fetch(request, env, context) {
    rememberAddress(request)
    return astro.fetch(request, env, context)
  },
}
