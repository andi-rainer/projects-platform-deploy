// The cache of Next.js (ISR, fetch and revalidateTag) in a Durable Object of the project. Unlike R2 or KV it
// belongs to the Worker, so the platform needs no further permission for it. What the build has already
// rendered is read from the files.
import { getCloudflareContext } from '@opennextjs/cloudflare'
import rendered from '@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache'
import { D1NextModeTagCache } from '@opennextjs/cloudflare/overrides/tag-cache/d1-next-tag-cache'

const storage = () => getCloudflareContext().env.PROJECT_CACHE.getByName('cache')
const build = () => process.env.OPEN_NEXT_BUILD_ID ?? 'unknown'
const nameOf = (key, type = 'cache') => `${type}/${key}`

/** The cache only saves work. A page still has to appear when it is unavailable, e.g. at the daily limit. */
async function attempt(action) {
  try {
    return await action()
  } catch (error) {
    console.error('The cache is not available:', error)
    return null
  }
}

export const incrementalCache = {
  name: 'projects-platform',
  async get(key, type) {
    const entry = await attempt(() => storage().read(build(), nameOf(key, type)))
    if (entry) return { value: JSON.parse(entry.value), lastModified: entry.lastModified }
    return type === 'composable' ? null : rendered.get(key, type)
  },
  async set(key, value, type) {
    await attempt(() => storage().write(build(), nameOf(key, type), JSON.stringify(value)))
  },
  async delete(key) {
    await attempt(() => storage().remove(build(), nameOf(key)))
  },
}

/** OpenNext's rules for tags, with the few methods of a D1 database they need. */
class TagCache extends D1NextModeTagCache {
  getConfig() {
    const prepare = (sql) => ({ bind: (...values) => ({ sql, values, raw: () => storage().query(sql, values) }) })
    const batch = (statements) => storage().batch(statements.map(({ sql, values }) => ({ sql, values })))
    return { isDisabled: false, db: { prepare, batch } }
  }
}
export const tagCache = new TagCache()
