import type { Session } from "./auth.js"
import type { Sleep } from "./client.js"

export interface Build {
  component: string
  status: string
  error?: string | null
  log?: string | null
}

export interface Deployment {
  id: string
  environment: string
  status: string
  message?: string | null
  builds?: Build[] | null
}

export interface Environment {
  name: string
  kind: string
  urls: string[]
  pull_request?: { number: number } | null
}

export interface Log {
  info(message: string): void
  warning(message: string): void
}

export const FINISHED = new Set(["succeeded", "failed", "superseded"])

function base(session: Session): string {
  return `/tenants/${session.tenant}/applications/${session.application}`
}

/**
 * Pushes `opngw.yaml` like `opngw deploy` does: only when the application has no connected
 * repository (which would be the manifest's source) and the text differs from the stored one.
 */
export async function syncManifest(session: Session, text: string, log: Log): Promise<void> {
  const source = await session.client.find<{ repository: string; branch: string }>(
    "GET",
    `${base(session)}/source`,
  )
  if (source) {
    log.info(`Manifest: from the connected repository ${source.repository} (${source.branch}).`)
    return
  }
  const app = await session.client.call<{ manifest?: string }>("GET", base(session))
  const normalize = (s: string) => s.replace(/\r\n/g, "\n").trimEnd()
  if (normalize(app.manifest ?? "") === normalize(text)) {
    log.info("Manifest: unchanged.")
    return
  }
  await session.client.call("PUT", base(session), { manifest: text })
  log.info("Manifest: updated from the workflow's opngw.yaml.")
}

/** Whether the workflow's manifest differs from the stored one (previews use the stored one). */
export async function manifestDiffers(session: Session, text: string): Promise<boolean> {
  const app = await session.client.call<{ manifest?: string }>("GET", base(session))
  const normalize = (s: string) => s.replace(/\r\n/g, "\n").trimEnd()
  return normalize(app.manifest ?? "") !== normalize(text)
}

export async function deploy(
  session: Session,
  environment: string,
  images: Record<string, string>,
): Promise<Deployment> {
  const body: { environment: string; images?: Record<string, string> } = { environment }
  if (Object.keys(images).length > 0) body.images = images
  return session.client.call<Deployment>("POST", `${base(session)}/deployments`, body)
}

export interface PreviewRequest {
  branch: string
  base?: string
  title?: string
  images: Record<string, string>
}

/** Opens or updates the preview of pull request `n`. Null when the manifest takes no previews. */
export async function openPreview(
  session: Session,
  number: number,
  request: PreviewRequest,
): Promise<Deployment> {
  const body: Record<string, unknown> = { branch: request.branch }
  if (request.base) body.base = request.base
  if (request.title) body.title = request.title
  if (Object.keys(request.images).length > 0) body.images = request.images
  return session.client.call<Deployment>("PUT", `${base(session)}/previews/${number}`, body)
}

/** Removes the preview of pull request `n`; false when there was none. */
export async function closePreview(session: Session, number: number): Promise<boolean> {
  const gone = await session.client.find<undefined>("DELETE", `${base(session)}/previews/${number}`)
  return gone !== null
}

export async function environments(session: Session): Promise<Environment[]> {
  return session.client.call<Environment[]>("GET", `${base(session)}/environments`)
}

/** First address of an environment by name, or of the preview of pull request `number`. */
export function addressOf(list: Environment[], name: string, number: number | null = null): string {
  const env =
    (number !== null
      ? list.find((e) => e.kind === "preview" && e.pull_request?.number === number)
      : undefined) ?? list.find((e) => e.name === name)
  return env?.urls[0] ?? ""
}

export interface FollowOptions {
  sleep: Sleep
  now: () => number
  timeoutMs: number
}

interface BuildOutput {
  build: string
  component: string
  reset: boolean
  text: string
  truncated: boolean
  capped: boolean
}

/**
 * Follows a deployment: the event stream (status changes and build output as it arrives), then
 * polling every 2 s if the stream ends early or is not available, until it is finished or the
 * timeout passed. Prints the end of each failed build's log that was not streamed.
 */
export async function follow(
  session: Session,
  deployment: Deployment,
  log: Log,
  options: FollowOptions,
): Promise<Deployment> {
  const path = `${base(session)}/deployments/${deployment.id}`
  const deadline = options.now() + options.timeoutMs
  const streamed = new Set<string>()
  let current = deployment
  let lastStatus = ""
  const report = (d: Deployment) => {
    if (d.status !== lastStatus) {
      lastStatus = d.status
      log.info(`Deployment ${d.id}: ${d.status}${d.message ? ` (${d.message})` : ""}`)
    }
    current = d
  }
  report(deployment)

  if (!FINISHED.has(current.status)) {
    try {
      const response = await session.client.stream(`${path}/events`)
      if (response.ok && response.body) {
        const pending = new Map<string, { component: string; text: string }>()
        const flush = (entry: { component: string; text: string }, final: boolean) => {
          const lines = entry.text.split("\n")
          entry.text = final ? "" : (lines.pop() ?? "")
          for (const line of lines) if (line || !final) log.info(`[${entry.component}] ${line}`)
        }
        for await (const event of events(response.body)) {
          if (event.event === "deployment") {
            report(JSON.parse(event.data) as Deployment)
            if (FINISHED.has(current.status)) break
          } else if (event.event === "build_output") {
            const out = JSON.parse(event.data) as BuildOutput
            streamed.add(out.component)
            let entry = pending.get(out.build)
            if (!entry) {
              entry = { component: out.component, text: "" }
              pending.set(out.build, entry)
            }
            if (out.reset && entry.text) flush(entry, true)
            if (out.truncated) log.info(`[${out.component}] … (earlier output was dropped)`)
            entry.text += out.text
            flush(entry, false)
          }
          if (options.now() > deadline) break
        }
        for (const entry of pending.values()) if (entry.text) flush(entry, true)
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      log.info(`The event stream ended (${reason}); polling instead.`)
    }
  }

  while (!FINISHED.has(current.status)) {
    if (options.now() > deadline) {
      log.warning(
        `Stopped waiting after the timeout; deployment ${current.id} is ${current.status}.`,
      )
      return current
    }
    await options.sleep(2000)
    report(await session.client.call<Deployment>("GET", path))
  }

  if (current.status === "failed") {
    const full = current.builds
      ? current
      : await session.client.call<Deployment>("GET", path).catch(() => current)
    for (const build of full.builds ?? []) {
      if (build.status !== "failed") continue
      if (build.error) log.info(`[${build.component}] build failed: ${build.error}`)
      if (build.log && !streamed.has(build.component)) {
        log.info(`[${build.component}] end of the build output:`)
        for (const line of build.log.split("\n")) log.info(`[${build.component}] ${line}`)
      }
    }
    current = { ...full, status: "failed", message: full.message ?? current.message }
  }
  return current
}

export interface ServerEvent {
  event: string
  data: string
}

/** Parses a text/event-stream body. */
export async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerEvent> {
  const decoder = new TextDecoder()
  let buffer = ""
  let event = "message"
  let data: string[] = []
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      let newline: number
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "")
        buffer = buffer.slice(newline + 1)
        if (line === "") {
          if (data.length > 0) yield { event, data: data.join("\n") }
          event = "message"
          data = []
        } else if (line.startsWith("event:")) {
          event = line.slice(6).trim()
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""))
        }
      }
      if (done) break
    }
    if (data.length > 0) yield { event, data: data.join("\n") }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
