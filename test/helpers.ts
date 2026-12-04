import type { Io } from "../src/main.js"
import type { RunContext } from "../src/github.js"

export const SERVER = "https://app.example.test"
export const APP = "11111111-2222-4333-8444-555555555555"
export const TENANT = "99999999-8888-4777-8666-555555555555"
export const BASE = `/api/v1/tenants/${TENANT}/applications/${APP}`

export interface Call {
  method: string
  url: string
  path: string
  headers: Record<string, string>
  body: unknown
}

type Handler = (call: Call) => Response | Promise<Response>

export function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

export function sse(events: { event: string; data: unknown }[]): Response {
  const text = events
    .map(
      (e) =>
        `event: ${e.event}\ndata: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`,
    )
    .join("")
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** A fake fetch answering "METHOD path" routes (path with query); unknown routes answer 599. */
export function fakeFetch(routes: Record<string, Handler | Handler[]>) {
  const calls: Call[] = []
  const queues = new Map<string, Handler[]>()
  for (const [key, value] of Object.entries(routes)) {
    queues.set(key, Array.isArray(value) ? [...value] : [value])
  }
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input)
    const method = init?.method ?? "GET"
    const call: Call = {
      method,
      url: input,
      path: url.pathname + url.search,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    const queue = queues.get(`${method} ${call.path}`)
    if (!queue || queue.length === 0)
      return json(599, { error: "unrouted", message: `${method} ${call.path}` })
    const handler = queue.length > 1 ? queue.shift()! : queue[0]!
    return handler(call)
  }
  return { fetch, calls }
}

export function idToken(claims: Record<string, unknown>): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url")
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.signature`
}

export function context(overrides: Partial<RunContext> = {}): RunContext {
  return {
    eventName: "push",
    ref: "refs/heads/main",
    sha: "0123456789abcdef0123456789abcdef01234567",
    repository: "acme/shop",
    apiUrl: "https://api.github.test",
    serverUrl: "https://github.test",
    runId: "42",
    payload: {},
    ...overrides,
  }
}

export function pullRequestContext(action: string, number = 7): RunContext {
  return context({
    eventName: "pull_request",
    ref: `refs/pull/${number}/merge`,
    payload: {
      action,
      number,
      pull_request: {
        number,
        title: "Better checkout",
        head: { ref: "feature/checkout", sha: "abcdef1234567890" },
        base: { ref: "main" },
      },
    },
  })
}

export interface Recorded {
  io: Io
  outputs: Record<string, string>
  logs: string[]
  warnings: string[]
  notices: string[]
  failed: string[]
  secrets: string[]
  audiences: string[]
}

export function makeIo(options: {
  inputs?: Record<string, string>
  fetch: Io["fetch"]
  context?: RunContext
  files?: Record<string, string>
  idToken?: string | Error
}): Recorded {
  const inputs: Record<string, string> = {
    server: SERVER,
    application: APP,
    manifest: "opngw.yaml",
    environment: "production",
    mode: "auto",
    wait: "true",
    timeout: "30",
    comment: "true",
    "github-token": "ghs_test",
    ...options.inputs,
  }
  const r: Recorded = {
    outputs: {},
    logs: [],
    warnings: [],
    notices: [],
    failed: [],
    secrets: [],
    audiences: [],
    io: undefined as unknown as Io,
  }
  let clock = 0
  r.io = {
    getInput: (name) => inputs[name] ?? "",
    setOutput: (name, value) => {
      r.outputs[name] = value
    },
    setSecret: (value) => r.secrets.push(value),
    info: (m) => r.logs.push(m),
    notice: (m) => r.notices.push(m),
    warning: (m) => r.warnings.push(m),
    setFailed: (m) => r.failed.push(m),
    getIdToken: (audience) => {
      r.audiences.push(audience)
      const token = options.idToken ?? idToken({ sub: "repo:acme/shop:ref:refs/heads/main" })
      return token instanceof Error ? Promise.reject(token) : Promise.resolve(token)
    },
    fetch: options.fetch,
    sleep: (ms) => {
      clock += ms
      return Promise.resolve()
    },
    now: () => clock,
    readFile: (path) => options.files?.[path] ?? null,
    context: options.context ?? context(),
  }
  return r
}

export function exchangeOk(overrides: Record<string, unknown> = {}): Response {
  return json(200, {
    access_token: "opngw_gh_secret",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "deploy",
    organization_id: "o",
    tenant_id: TENANT,
    application_id: APP,
    application: "shop",
    pull_request: null,
    environments: ["production"],
    rule: "r",
    ...overrides,
  })
}
