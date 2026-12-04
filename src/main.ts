import { exchange, withToken, type Session } from "./auth.js"
import { Client, origin, type Fetch, type Sleep } from "./client.js"
import {
  addressOf,
  closePreview,
  deploy,
  environments,
  follow,
  manifestDiffers,
  openPreview,
  syncManifest,
  type Deployment,
} from "./deploy.js"
import { ActionError, ApiError, explain } from "./errors.js"
import {
  pullRequestOf,
  resolveMode,
  upsertComment,
  type PullRequest,
  type RunContext,
} from "./github.js"

/** Everything the action touches outside itself, so tests can replace it. */
export interface Io {
  getInput(name: string): string
  setOutput(name: string, value: string): void
  setSecret(value: string): void
  info(message: string): void
  notice(message: string): void
  warning(message: string): void
  setFailed(message: string): void
  getIdToken(audience: string): Promise<string>
  fetch: Fetch
  sleep: Sleep
  now(): number
  readFile(path: string): string | null
  context: RunContext
}

/** `component=image` pairs, one per line or comma separated. */
export function parseImages(text: string): Record<string, string> {
  const images: Record<string, string> = {}
  for (const raw of text.split(/[\n,]/)) {
    const item = raw.trim()
    if (!item) continue
    const eq = item.indexOf("=")
    const component = eq > 0 ? item.slice(0, eq).trim() : ""
    const image = eq > 0 ? item.slice(eq + 1).trim() : ""
    if (!component || !image) {
      throw new ActionError(
        `images: ${JSON.stringify(item)} is not component=registry/name@sha256:…`,
      )
    }
    images[component] = image
  }
  return images
}

function flag(text: string, name: string): boolean {
  const value = text.trim().toLowerCase()
  if (value === "" || value === "true") return value === "true"
  if (value === "false") return false
  throw new ActionError(`${name} must be true or false, not ${JSON.stringify(text)}`)
}

/** Runs the action; failures end in `setFailed` with a message for the log. */
export async function run(io: Io): Promise<void> {
  try {
    await main(io)
  } catch (error) {
    if (error instanceof ActionError) io.setFailed(error.message)
    else if (error instanceof ApiError)
      io.setFailed(explain(error, { server: io.getInput("server") }))
    else io.setFailed(error instanceof Error ? error.message : String(error))
  }
}

async function main(io: Io): Promise<void> {
  const server = origin(io.getInput("server") || "https://app.opngw.com")
  const application = io.getInput("application").trim()
  if (!application) throw new ActionError("the application input is required")
  const mode = resolveMode(io.getInput("mode"), io.context)
  if (mode === "skip") {
    io.info(`Nothing to do for pull_request ${String(io.context.payload.action)}.`)
    return
  }
  const pr = pullRequestOf(io.context)
  if ((mode === "preview" || mode === "cleanup") && !pr) {
    throw new ActionError(
      `mode ${mode} needs a pull_request event (this is ${io.context.eventName}).`,
    )
  }
  const images = parseImages(io.getInput("images"))
  const wait = flag(io.getInput("wait") || "true", "wait")
  const minutes = Number(io.getInput("timeout") || "30")
  if (!Number.isFinite(minutes) || minutes <= 0)
    throw new ActionError("timeout must be minutes > 0")

  const token = io.getInput("token").trim()
  if (token) io.setSecret(token)
  const client = new Client(server, null, io.fetch, io.sleep)
  const session = token
    ? await withToken(client.with(token), application)
    : await exchange(
        client,
        application,
        (aud) => io.getIdToken(aud),
        (v) => io.setSecret(v),
      )
  io.info(
    `opngw ${server}: application ${session.name || session.application} ` +
      `(${session.application}), ${token ? "token" : `GitHub OIDC, ${session.scope} token`}.`,
  )

  try {
    if (mode === "deploy") await runDeploy(io, session, images, wait, minutes)
    else if (mode === "preview") await runPreview(io, session, pr!, images, wait, minutes)
    else await runCleanup(io, session, pr!)
  } catch (error) {
    if (error instanceof ApiError) throw new ActionError(explain(error, { server }))
    throw error
  }
}

function manifestText(io: Io): string | null {
  const path = io.getInput("manifest").trim()
  if (!path) return null
  const text = io.readFile(path)
  if (text === null && path !== "opngw.yaml") {
    throw new ActionError(`manifest ${path} does not exist`)
  }
  return text
}

async function finish(
  io: Io,
  session: Session,
  started: Deployment,
  wait: boolean,
  minutes: number,
): Promise<Deployment> {
  io.setOutput("deployment-id", started.id)
  io.setOutput("environment", started.environment)
  const done = wait
    ? await follow(session, started, io, {
        sleep: io.sleep,
        now: () => io.now(),
        timeoutMs: minutes * 60_000,
      })
    : started
  io.setOutput("status", done.status)
  return done
}

async function runDeploy(
  io: Io,
  session: Session,
  images: Record<string, string>,
  wait: boolean,
  minutes: number,
): Promise<void> {
  const environment = io.getInput("environment").trim() || "production"
  if (session.scope === "preview") {
    throw new ActionError(
      "This run got a pull request token, which opens previews only; use mode auto or preview on pull_request.",
    )
  }
  if (session.environments.length > 0 && !session.environments.includes(environment)) {
    throw new ActionError(
      `The trust rule allows the environments ${session.environments.join(", ")}, not ${environment}.`,
    )
  }
  const manifest = manifestText(io)
  if (manifest !== null) await syncManifest(session, manifest, io)
  const started = await deploy(session, environment, images)
  io.info(`Deploying ${environment}: deployment ${started.id}.`)
  const done = await finish(io, session, started, wait, minutes)
  const url = addressOf(await environments(session), environment)
  io.setOutput("url", url)
  conclude(io, done, url)
}

async function runPreview(
  io: Io,
  session: Session,
  pr: PullRequest,
  images: Record<string, string>,
  wait: boolean,
  minutes: number,
): Promise<void> {
  if (session.scope === "deploy") {
    throw new ActionError(
      "This run got a push token, which cannot open previews; previews need a pull_request run.",
    )
  }
  const manifest = manifestText(io)
  if (manifest !== null && (await manifestDiffers(session, manifest))) {
    io.warning(
      "opngw.yaml of this pull request differs from the application's stored manifest; previews " +
        "use the stored one (it changes with the next deploy of the default branch).",
    )
  }
  let started: Deployment
  try {
    started = await openPreview(session, pr.number, {
      branch: pr.head,
      base: pr.base,
      title: pr.title,
      images,
    })
  } catch (error) {
    if (error instanceof ApiError && error.code === "no_previews") {
      io.warning(explain(error, { server: session.client.server }) + "\nNo preview was opened.")
      return
    }
    throw error
  }
  io.info(`Preview of #${pr.number}: deployment ${started.id} on ${started.environment}.`)
  const done = await finish(io, session, started, wait, minutes)
  const url = addressOf(await environments(session), started.environment, pr.number)
  io.setOutput("url", url)
  io.setOutput("preview-url", url)
  await comment(io, session, pr, previewBody(session, done, url, io.context, pr))
  conclude(io, done, url)
}

async function runCleanup(io: Io, session: Session, pr: PullRequest): Promise<void> {
  if (session.scope === "deploy") {
    throw new ActionError(
      "This run got a push token, which cannot remove previews; use a pull_request run.",
    )
  }
  const removed = await closePreview(session, pr.number)
  io.info(removed ? `Removed the preview of #${pr.number}.` : `#${pr.number} had no preview.`)
  if (removed) {
    await comment(
      io,
      session,
      pr,
      `**opngw** preview of \`${session.name || session.application}\` was removed with the pull request.`,
    )
  }
}

function previewBody(
  session: Session,
  d: Deployment,
  url: string,
  context: RunContext,
  pr: PullRequest,
): string {
  const run = context.runId
    ? `${context.serverUrl}/${context.repository}/actions/runs/${context.runId}`
    : ""
  const rows = [
    "| Application | Preview | Status | Commit |",
    "| --- | --- | --- | --- |",
    `| \`${session.name || session.application}\` | ${url ? `[${url.replace(/^https?:\/\//, "")}](${url})` : "–"} | ${d.status}${run ? ` ([run](${run}))` : ""} | ${pr.sha.slice(0, 7)} |`,
  ]
  return `**opngw** preview (\`${d.environment}\`)\n\n${rows.join("\n")}`
}

async function comment(io: Io, session: Session, pr: PullRequest, body: string): Promise<void> {
  if (!flag(io.getInput("comment") || "true", "comment")) return
  const token = io.getInput("github-token").trim()
  if (!token) {
    io.warning("No github-token: the pull request comment is skipped.")
    return
  }
  try {
    await upsertComment(io.fetch, io.context, token, pr.number, session.application, body)
  } catch (error) {
    io.warning(
      `The pull request comment failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function conclude(io: Io, d: Deployment, url: string): void {
  if (d.status === "failed") {
    throw new ActionError(`Deployment ${d.id} failed${d.message ? `: ${d.message}` : ""}.`)
  }
  if (d.status === "superseded") {
    io.warning(`Deployment ${d.id} was superseded by a newer one.`)
    return
  }
  if (d.status === "succeeded") io.notice(`Deployed ${d.environment}${url ? `: ${url}` : ""}`)
}
