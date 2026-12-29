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

/** Like the browser, what has been sent is only repeated for 307 and 308. @param {Request} request @param {Response} response @param {URL} target */
function follow(request, response, target) {
  const { status } = response
  const becomesGet = status === 303 ? request.method !== 'HEAD' : status < 303 && request.method === 'POST'
  if (!becomesGet) return new Request(target, request)
  const headers = new Headers(request.headers)
  for (const name of ['Content-Type', 'Content-Length', 'Content-Encoding', 'Content-Language']) headers.delete(name)
  return new Request(target, { headers, redirect: request.redirect, signal: request.signal })
}

/** @param {RequestInfo | URL} input @param {RequestInit} [init] */
globalThis.fetch = async (input, init) => {
  const address = input instanceof Request ? input.url : String(input)
  if (!ownHost || !URL.canParse(address) || new URL(address).host !== ownHost) return outside(input, init)

  let request = new Request(input, init)
  for (let redirects = 0; ; redirects++) {
    const repeatable = request.body ? request.clone() : request
    const response = await env.WORKER_SELF_REFERENCE.fetch(new Request(request, { redirect: 'manual' }))
    const location = [301, 302, 303, 307, 308].includes(response.status) && response.headers.get('Location')
    if (!location || request.redirect === 'manual') return response
    if (request.redirect === 'error' || redirects === MAX_REDIRECTS) throw new TypeError(`Redirect from ${request.url} was not followed`)
    const target = new URL(location, request.url)
    request = follow(repeatable, response, target)
    if (target.host !== ownHost) {
      request.headers.delete('Authorization')
      request.headers.delete('Cookie')
      return outside(request)
    }
  }
}
