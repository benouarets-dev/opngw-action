/** An error answer of the opngw API: `{"error": "<code>", "message": "<text>"}`. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly method: string,
    readonly path: string,
  ) {
    super(`${method} ${path} answered ${status} ${code}: ${detail}`)
    this.name = "ApiError"
  }
}

/** A failure with a message meant for the workflow log as it is. */
export class ActionError extends Error {
  override name = "ActionError"
}

/** Claims of the GitHub ID token that decide which trust rule matches. */
export interface Claims {
  sub?: string
  repository?: string
  ref?: string
  environment?: string
  event_name?: string
  repository_id?: string
}

/** Reads the claims of a JWT without checking it (opngw checks it; this is for messages only). */
export function claimsOf(jwt: string): Claims {
  const part = jwt.split(".")[1]
  if (!part) return {}
  try {
    const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
    return typeof value === "object" && value !== null ? value : {}
  } catch {
    return {}
  }
}

function describeClaims(claims: Claims): string {
  const lines = [
    `  sub:        ${claims.sub ?? "(missing)"}`,
    `  repository: ${claims.repository ?? "(missing)"} (id ${claims.repository_id ?? "?"})`,
    `  ref:        ${claims.ref ?? "(missing)"}`,
    `  event:      ${claims.event_name ?? "(missing)"}`,
  ]
  if (claims.environment) lines.push(`  environment: ${claims.environment}`)
  return lines.join("\n")
}

/** What went wrong and what to do about it, for every error code of the API the action uses. */
export function explain(error: ApiError, context: { server: string; claims?: Claims }): string {
  const head = `opngw answered ${error.status} ${error.code}: ${error.detail}`
  const claims = context.claims
    ? `\nThe GitHub ID token of this run:\n${describeClaims(context.claims)}`
    : ""
  switch (error.code) {
    case "bad_request":
      return `${head}\nThe request was malformed; check the inputs (application id, images).`
    case "invalid_token":
      return (
        `${head}\nopngw rejected the GitHub ID token. The audience must be exactly the ` +
        `installation's console origin: the server input is ${context.server}. ` +
        `pull_request_target runs are never accepted; use pull_request.${claims}`
      )
    case "token_replayed":
      return `${head}\nThis ID token was exchanged before. Re-run the job; every run gets a new one.`
    case "untrusted":
      return (
        `${head}\nNo trust rule of the application matches this run, the application id is ` +
        `wrong, or the rule is pinned to another repository id (the repository was recreated). ` +
        `Add a rule in the console: Application › Settings › Deploy from GitHub Actions, ` +
        `subject e.g. repo:<owner>/<name>:ref:refs/heads/main or repo:<owner>/<name>:pull_request.${claims}`
      )
    case "github_unavailable":
      return `${head}\nopngw could not load GitHub's signing keys. Retry the job later.`
    case "github_scope":
      return (
        `${head}\nThe deploy token may not do this: push tokens deploy only the environments of ` +
        `their rule (never previews), pull request tokens only open and close the preview of ` +
        `their pull request. Check the rule's environments and the mode/environment inputs.`
      )
    case "unauthorized":
      return (
        `${head}\nThe token is unknown or expired: a deploy token lives one hour and ends when ` +
        `its trust rule is deleted; a token input must be a valid opngw_pat_… or opngw_rt_… token.`
      )
    case "forbidden":
      return `${head}\nThe token's owner lacks the right for this (config:deploy, config:write).`
    case "not_found":
      return `${head}\nThe application or deployment does not exist (or the token cannot see it).`
    case "no_previews":
      return (
        `${head}\nNo environment of the stored manifest takes pull requests; add ` +
        `\`pull_requests: true\` to one in opngw.yaml and deploy it from the default branch.`
      )
    case "branch_quota":
      return `${head}\nThe database branch quota is used up; close other previews first.`
    case "reserved_domain":
      return `${head}\nA host of the manifest belongs to the installation's platform organization.`
    case "invalid_manifest":
    case "invalid":
      return `${head}\nFix opngw.yaml (\`opngw validate\` shows every problem).`
    default:
      return head
  }
}
