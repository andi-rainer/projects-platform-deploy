// OpenNext sets these when the first request arrives, which is too late for next/worker.mjs.
globalThis.__dirname ??= ''
globalThis.__filename ??= ''
import.meta.url ??= 'file:///worker.js'
