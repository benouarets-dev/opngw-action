import { ApiError } from "./errors.js"

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>
export type Sleep = (ms: number) => Promise<void>

export const USER_AGENT = "opngw-action/1"

/** Statuses worth a second try: the control plane restarting or GitHub's keys not loading. */
const RETRY = new Set([502, 503, 504])
const ATTEMPTS = 3

/** A console origin as the audience and API base: `https://` unless given, no trailing slash. */
export function origin(server: string): string {
  const text = server.trim().replace(/\/+$/, "")
  if (!text) throw new Error("the server input is empty")
  const url = new URL(text.includes("://") ? text : `https://${text}`)
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`server ${server} is not an http(s) URL`)
  }
  return url.origin
}

/** JSON calls against `<server>/api/v1`; non-2xx answers become {@link ApiError}. */
export class Client {
  constructor(
    readonly server: string,
    private readonly token: string | null,
    private readonly fetchFn: Fetch,
    private readonly sleep: Sleep,
  ) {}

  /** The same server with another bearer token. */
  with(token: string): Client {
    return new Client(this.server, token, this.fetchFn, this.sleep)
  }

  headers(accept = "application/json"): Record<string, string> {
    const headers: Record<string, string> = { accept, "user-agent": USER_AGENT }
    if (this.token) headers.authorization = `Bearer ${this.token}`
    return headers
  }

  url(path: string): string {
    return `${this.server}/api/v1${path}`
  }

  /** Sends a request and returns the parsed body (`undefined` for an empty one). */
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers = this.headers()
    if (body !== undefined) headers["content-type"] = "application/json"
    for (let attempt = 1; ; attempt++) {
      let response: Response
      try {
        response = await this.fetchFn(this.url(path), {
          method,
          headers,
          body: body === undefined ? null : JSON.stringify(body),
        })
      } catch (cause) {
        if (attempt < ATTEMPTS) {
          await this.sleep(2000 * attempt)
          continue
        }
        const reason = cause instanceof Error ? cause.message : String(cause)
        throw new Error(`${method} ${this.url(path)} failed: ${reason}`, { cause })
      }
      const text = await response.text()
      if (response.ok) return (text ? JSON.parse(text) : undefined) as T
      if (RETRY.has(response.status) && attempt < ATTEMPTS) {
        await this.sleep(2000 * attempt)
        continue
      }
      throw toError(response.status, text, method, path)
    }
  }

  /** Like {@link call}, but `null` for a 404. */
  async find<T>(method: string, path: string): Promise<T | null> {
    try {
      return await this.call<T>(method, path)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    }
  }

  /** Opens a server-sent event stream. */
  async stream(path: string): Promise<Response> {
    return this.fetchFn(this.url(path), {
      method: "GET",
      headers: this.headers("text/event-stream"),
    })
  }
}

export function toError(status: number, text: string, method: string, path: string): ApiError {
  let code = `http_${status}`
  let message = text.trim().slice(0, 500) || `HTTP ${status}`
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown }
    if (typeof parsed.error === "string") code = parsed.error
    if (typeof parsed.message === "string") message = parsed.message
  } catch {
    // not JSON: keep the text
  }
  return new ApiError(status, code, message, method, path)
}
