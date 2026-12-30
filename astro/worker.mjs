// The Worker of an Astro project. It has no address: only the check of the platform can reach it.
import { rememberAddress } from './own-address.mjs'
import { withPageCache } from './page-cache.mjs'
import { withPages } from './pages.mjs'
import astro from './bundle/entry.mjs'
// Written by packAstroServer in deploy.mjs.
import { BUILD } from './build.mjs'

export { ProjectCache } from './storage.mjs'

const render = (request, env, context) => astro.fetch(request, { ...env, ASSETS: withPages(env.ASSETS) }, context)
const answer = withPageCache(render, BUILD)

export default {
  fetch(request, env, context) {
    rememberAddress(request)
    return answer(request, env, context)
  },
}
