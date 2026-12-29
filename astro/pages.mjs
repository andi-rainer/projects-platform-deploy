// Astro looks for a prerendered page at its address, e.g. /about, and relies on Cloudflare to find
// about/index.html. The platform delivers files only under their exact names, so that is done here.

/** @param {{ fetch: typeof fetch }} files */
export const withPages = (files) => ({
  /** @param {RequestInfo | URL} input @param {RequestInit} [init] */
  async fetch(input, init) {
    const response = await files.fetch(input, init)
    if (response.status !== 404) return response
    const url = new URL(input instanceof Request ? input.url : input)
    const path = url.pathname.replace(/\/$/, '')
    for (const name of [`${path}/index.html`, `${path}.html`]) {
      const page = await files.fetch(new URL(name, url.origin), init)
      if (page.ok) return page
    }
    return response
  },
})
