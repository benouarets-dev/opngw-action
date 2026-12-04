import type { Client } from "./client.js"
import { ActionError, ApiError, claimsOf, explain } from "./errors.js"

/** An authenticated view of one application. */
export interface Session {
  client: Client
  tenant: string
  application: string
  /** Name of the application, when known. */
  name: string
  /** `deploy` (push token), `preview` (pull request token) or `token` (a CI token, any scope). */
  scope: "deploy" | "preview" | "token"
  /** The pull request of a preview token. */
  pullRequest: number | null
  /** Environments a push token may deploy; empty = every environment but previews. */
  environments: string[]
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isId(text: string): boolean {
  return UUID.test(text)
}

interface Exchange {
  access_token: string
  scope: string
  tenant_id: string
  application_id: string
  application?: string
  pull_request: number | null
  environments?: string[]
}

/** Gets the GitHub ID token for the console origin and exchanges it for a deploy token. */
export async function exchange(
  client: Client,
  application: string,
  getIdToken: (audience: string) => Promise<string>,
  setSecret: (value: string) => void,
): Promise<Session> {
  if (!isId(application)) {
    throw new ActionError(
      `application must be the application's id (a UUID) with OIDC, not ${JSON.stringify(application)}: ` +
        "the console shows it under Application › Settings › Deploy from GitHub Actions. " +
        "<tenant>/<name> works only with a token input.",
    )
  }
  let idToken: string
  try {
    idToken = await getIdToken(client.server)
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    throw new ActionError(
      `No GitHub ID token (${reason}). The job needs \`permissions: id-token: write\`; pull ` +
        "requests from forks never get one. Without OIDC, pass a token input (opngw_pat_… or opngw_rt_…).",
    )
  }
  let answer: Exchange
  try {
    answer = await client.call<Exchange>("POST", "/github/oidc/token", {
      id_token: idToken,
      application_id: application,
    })
  } catch (error) {
    if (error instanceof ApiError) {
      throw new ActionError(explain(error, { server: client.server, claims: claimsOf(idToken) }))
    }
    throw error
  }
  setSecret(answer.access_token)
  return {
    client: client.with(answer.access_token),
    tenant: answer.tenant_id,
    application: answer.application_id,
    name: answer.application ?? "",
    scope: answer.scope === "preview" ? "preview" : "deploy",
    pullRequest: answer.pull_request,
    environments: answer.environments ?? [],
  }
}

interface Entity {
  id: string
  slug: string
}

interface Me {
  organizations: { organization: Entity; tenants: { tenant: Entity }[] }[]
}

interface Application {
  id: string
  name: string
}

/** Finds the application with a management or CLI token: by id, or by `<tenant>/<name>`. */
export async function withToken(client: Client, application: string): Promise<Session> {
  const session = (tenant: string, app: Application): Session => ({
    client,
    tenant,
    application: app.id,
    name: app.name,
    scope: "token",
    pullRequest: null,
    environments: [],
  })
  try {
    const me = await client.call<Me>("GET", "/me")
    const choices = me.organizations.flatMap((o) =>
      o.tenants.map((t) => ({ organization: o.organization, tenant: t.tenant })),
    )
    if (isId(application)) {
      for (const choice of choices) {
        const app = await client.find<Application>(
          "GET",
          `/tenants/${choice.tenant.id}/applications/${application}`,
        )
        if (app) return session(choice.tenant.id, app)
      }
      throw new ActionError(`No application ${application} in a tenant the token can open.`)
    }
    const parts = application.split("/")
    const name = parts.pop() ?? ""
    const wanted = parts.join("/")
    if (!wanted || !name) {
      throw new ActionError(
        `application must be an id or <tenant>/<name>, not ${JSON.stringify(application)}`,
      )
    }
    const matches = choices.filter(
      (c) =>
        c.tenant.id === wanted ||
        c.tenant.slug === wanted ||
        `${c.organization.slug}/${c.tenant.slug}` === wanted,
    )
    if (matches.length !== 1) {
      throw new ActionError(
        matches.length === 0
          ? `No tenant ${JSON.stringify(wanted)} the token can open.`
          : `Tenant ${JSON.stringify(wanted)} is ambiguous; use <organization>/<tenant>/<name>.`,
      )
    }
    const tenant = matches[0]!.tenant.id
    const page = await client.call<{ applications: Application[] }>(
      "GET",
      `/tenants/${tenant}/applications?q=${encodeURIComponent(name)}&limit=200`,
    )
    const app = page.applications.find((a) => a.name === name)
    if (!app) throw new ActionError(`No application ${JSON.stringify(name)} in tenant ${wanted}.`)
    return session(tenant, app)
  } catch (error) {
    if (error instanceof ApiError) {
      throw new ActionError(explain(error, { server: client.server }))
    }
    throw error
  }
}
