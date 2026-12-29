// Tells OpenNext where a Next.js project keeps its cache. deploy.mjs puts the path of the adapter in place
// of the package name, because the project itself does not depend on it.
import { defineCloudflareConfig } from '@opennextjs/cloudflare'
import queue from '@opennextjs/cloudflare/overrides/queue/memory-queue'
import { incrementalCache, tagCache } from './cache.mjs'

export default defineCloudflareConfig({ incrementalCache, tagCache, queue, enableCacheInterception: true })
