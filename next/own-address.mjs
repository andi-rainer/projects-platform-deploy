// Projects often load their own API at its full address while rendering. From the outside the check of the
// platform would refuse that, because the server has no session. So these requests stay inside: they go to
// this very Worker over a connection that leads nowhere else.
import { env } from 'cloudflare:workers'

const MAX_REDIRECTS = 20
const outside = globalThis.fetch

/** @type {string | undefined} */
let ownHost

/** Only the check in front of the project sends requests here, so their address is the project's. @param {Request} request */
export const rememberAddress = (request) => {
  ownHost = new URL(request.url).host
}

const isRedirect = (status) => [301, 302, 303, 307, 308].includes(status)

/**
 * Like elsewhere, what has been sent is only repeated for 307 and 308, and only if it is not a stream: keeping
 * one would need as much memory as it is long.
 * @param {Request} request @param {number} status @param {URL} target @param {BodyInit | null | undefined} body
 */
function follow(request, status, target, body) {
  const headers = new Headers(request.headers)
  const { method, redirect, signal } = request
  const becomesGet = status === 303 ? method !== 'HEAD' && method !== 'GET' : status < 303 && method === 'POST'
  if (becomesGet) {
    for (const name of ['Content-Type', 'Content-Length', 'Content-Encoding', 'Content-Language', 'Content-Location']) headers.delete(name)
    return new Request(target, { headers, redirect, signal })
  }
  if (request.body && (body == null || body instanceof ReadableStream)) {
    throw new TypeError(`The stream sent to ${request.url} cannot be repeated for a redirect`)
  }
  // It names the separator, which is a new one every time.
  if (body instanceof FormData) headers.delete('Content-Type')
  return new Request(target, { method, headers, redirect, signal, ...(request.body && { body }) })
}

/** @param {RequestInfo | URL} input @param {RequestInit} [init] */
globalThis.fetch = async (input, init) => {
  const address = input instanceof Request ? input.url : String(input)
  if (!ownHost || !URL.canParse(address) || new URL(address).host !== ownHost) return outside(input, init)

  let request = new Request(input, init)
  for (let redirects = 0; ; redirects++) {
    const response = await env.WORKER_SELF_REFERENCE.fetch(new Request(request, { redirect: 'manual' }))
    if (redirects > 0) Object.defineProperty(response, 'redirected', { value: true })
    if (!isRedirect(response.status) || request.redirect === 'manual') return response
    if (request.redirect === 'error' || redirects === MAX_REDIRECTS) throw new TypeError(`Redirect from ${request.url} was not followed`)
    const location = response.headers.get('Location')
    if (location === null) return response
    const target = new URL(location, request.url)
    request = follow(request, response.status, target, init?.body)
    if (target.host !== ownHost) {
      request.headers.delete('Authorization')
      request.headers.delete('Cookie')
      return outside(request)
    }
  }
}
