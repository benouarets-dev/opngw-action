import type { Fetch } from "./client.js"
import { USER_AGENT } from "./client.js"

/** What the action needs of the workflow run (from the runner's environment). */
export interface RunContext {
  eventName: string
  ref: string
  sha: string
  repository: string
  apiUrl: string
  serverUrl: string
  runId: string
  payload: Record<string, unknown>
}

export interface PullRequest {
  number: number
  action: string
  title: string
  head: string
  base: string
  sha: string
}

export function readContext(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): RunContext {
  let payload: Record<string, unknown> = {}
  const path = env.GITHUB_EVENT_PATH
  if (path) {
    try {
      payload = JSON.parse(readFile(path)) as Record<string, unknown>
    } catch {
      payload = {}
    }
  }
  return {
    eventName: env.GITHUB_EVENT_NAME ?? "",
    ref: env.GITHUB_REF ?? "",
    sha: env.GITHUB_SHA ?? "",
    repository: env.GITHUB_REPOSITORY ?? "",
    apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
    serverUrl: env.GITHUB_SERVER_URL ?? "https://github.com",
    runId: env.GITHUB_RUN_ID ?? "",
    payload,
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/** The pull request of a `pull_request` run, else null. */
export function pullRequestOf(context: RunContext): PullRequest | null {
  const pr = context.payload.pull_request as Record<string, unknown> | undefined
  if (!pr || typeof pr.number !== "number") return null
  const head = (pr.head ?? {}) as Record<string, unknown>
  const base = (pr.base ?? {}) as Record<string, unknown>
  return {
    number: pr.number,
    action: text(context.payload.action),
    title: text(pr.title),
    head: text(head.ref),
    base: text(base.ref),
    sha: text(head.sha) || context.sha,
  }
}

export type Mode = "deploy" | "preview" | "cleanup" | "skip"

const PREVIEW_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"])

/** Resolves `auto` from the event: pushes deploy, pull requests open, update or remove previews. */
export function resolveMode(input: string, context: RunContext): Mode {
  const mode = input.trim() || "auto"
  if (mode === "deploy" || mode === "preview" || mode === "cleanup") return mode
  if (mode !== "auto") {
    throw new Error(`mode must be auto, deploy, preview or cleanup, not ${JSON.stringify(input)}`)
  }
  if (context.eventName === "pull_request_target") {
    throw new Error(
      "pull_request_target runs cannot deploy: opngw rejects their ID tokens (they run with the " +
        "base branch's rights for code of the pull request). Trigger the workflow on pull_request.",
    )
  }
  if (context.eventName === "pull_request") {
    const action = text(context.payload.action)
    if (action === "closed") return "cleanup"
    if (PREVIEW_ACTIONS.has(action)) return "preview"
    return "skip"
  }
  return "deploy"
}

/** Marker that finds the action's comment of one application again. */
export function marker(application: string): string {
  return `<!-- opngw-action:${application} -->`
}

interface Comment {
  id: number
  body?: string
}

/**
 * Creates or updates the one comment of this application on the pull request (REST, with the
 * workflow's GITHUB_TOKEN). Returns its URL.
 */
export async function upsertComment(
  fetchFn: Fetch,
  context: RunContext,
  token: string,
  number: number,
  application: string,
  body: string,
): Promise<string> {
  const api = context.apiUrl.replace(/\/+$/, "")
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": USER_AGENT,
    "x-github-api-version": "2022-11-28",
  }
  const tag = marker(application)
  const full = `${tag}\n${body}`
  let existing: Comment | undefined
  for (let page = 1; page <= 10 && !existing; page++) {
    const response = await fetchFn(
      `${api}/repos/${context.repository}/issues/${number}/comments?per_page=100&page=${page}`,
      { headers },
    )
    if (!response.ok) throw new Error(`listing comments answered ${response.status}`)
    const comments = (await response.json()) as Comment[]
    existing = comments.find((c) => c.body?.includes(tag))
    if (comments.length < 100) break
  }
  const response = existing
    ? await fetchFn(`${api}/repos/${context.repository}/issues/comments/${existing.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ body: full }),
      })
    : await fetchFn(`${api}/repos/${context.repository}/issues/${number}/comments`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: full }),
      })
  if (!response.ok) {
    throw new Error(
      `${existing ? "updating" : "creating"} the comment answered ${response.status}` +
        (response.status === 403 ? " (the job needs permissions: pull-requests: write)" : ""),
    )
  }
  const result = (await response.json()) as { html_url?: string }
  return result.html_url ?? ""
}
