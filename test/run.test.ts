import { describe, expect, it } from "vitest"
import { run } from "../src/main.js"
import {
  APP,
  BASE,
  SERVER,
  TENANT,
  exchangeOk,
  fakeFetch,
  idToken,
  json,
  makeIo,
  pullRequestContext,
  sse,
} from "./helpers.js"

const DEPLOYMENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
const MANIFEST = "version: 1\nname: shop\n"

const environments = () =>
  json(200, [
    { name: "production", kind: "environment", urls: ["https://shop.example"] },
    {
      name: "production-pr-7",
      kind: "preview",
      urls: ["https://pr-7.shop.example"],
      pull_request: { number: 7 },
    },
  ])

describe("deploy on push", () => {
  it("exchanges the ID token, pushes a changed manifest, deploys and follows the build", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/v1/github/oidc/token": () => exchangeOk(),
      [`GET ${BASE}/source`]: () => json(404, { error: "not_found", message: "not found" }),
      [`GET ${BASE}`]: () =>
        json(200, { id: APP, name: "shop", manifest: "version: 1\nname: old\n" }),
      [`PUT ${BASE}`]: () => json(200, { id: APP }),
      [`POST ${BASE}/deployments`]: () =>
        json(201, { id: DEPLOYMENT, environment: "production", status: "pending" }),
      [`GET ${BASE}/deployments/${DEPLOYMENT}/events`]: () =>
        sse([
          {
            event: "deployment",
            data: { id: DEPLOYMENT, environment: "production", status: "rolling_out" },
          },
          {
            event: "build_output",
            data: {
              build: "b1",
              component: "web",
              reset: true,
              text: "step 1\nstep ",
              truncated: false,
              capped: false,
            },
          },
          {
            event: "build_output",
            data: {
              build: "b1",
              component: "web",
              reset: false,
              text: "2\n",
              truncated: false,
              capped: false,
            },
          },
          {
            event: "deployment",
            data: { id: DEPLOYMENT, environment: "production", status: "succeeded" },
          },
        ]),
      [`GET ${BASE}/environments`]: environments,
    })
    const r = makeIo({
      fetch,
      files: { "opngw.yaml": MANIFEST },
      inputs: { images: "web=registry.example/shop@sha256:abc", server: `${SERVER}/` },
    })
    await run(r.io)

    expect(r.failed).toEqual([])
    expect(r.audiences).toEqual([SERVER])
    const exchange = calls[0]!
    expect(exchange.path).toBe("/api/v1/github/oidc/token")
    expect(exchange.headers.authorization).toBeUndefined()
    const sent = exchange.body as { id_token: string; application_id: string }
    expect(Object.keys(sent).sort()).toEqual(["application_id", "id_token"])
    expect(sent.application_id).toBe(APP)
    expect(sent.id_token.split(".")).toHaveLength(3)
    expect(calls.slice(1).every((c) => c.headers.authorization === "Bearer opngw_gh_secret")).toBe(
      true,
    )
    expect(r.secrets).toContain("opngw_gh_secret")
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ manifest: MANIFEST })
    expect(calls.find((c) => c.method === "POST" && c.path.endsWith("/deployments"))!.body).toEqual(
      {
        environment: "production",
        images: { web: "registry.example/shop@sha256:abc" },
      },
    )
    expect(r.logs).toContain("[web] step 1")
    expect(r.logs).toContain("[web] step 2")
    expect(r.outputs).toEqual({
      "deployment-id": DEPLOYMENT,
      environment: "production",
      status: "succeeded",
      url: "https://shop.example",
    })
    expect(r.notices).toEqual(["Deployed production: https://shop.example"])
  })

  it("leaves the manifest to a connected repository and polls without an event stream", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/v1/github/oidc/token": () => exchangeOk({ environments: [] }),
      [`GET ${BASE}/source`]: () =>
        json(200, { repository: "https://github.com/acme/shop", branch: "main" }),
      [`POST ${BASE}/deployments`]: () =>
        json(201, { id: DEPLOYMENT, environment: "staging", status: "pending" }),
      [`GET ${BASE}/deployments/${DEPLOYMENT}/events`]: () => json(500, { error: "internal" }),
      [`GET ${BASE}/deployments/${DEPLOYMENT}`]: [
        () => json(200, { id: DEPLOYMENT, environment: "staging", status: "rolling_out" }),
        () => json(200, { id: DEPLOYMENT, environment: "staging", status: "succeeded" }),
      ],
      [`GET ${BASE}/environments`]: () => json(200, []),
    })
    const r = makeIo({
      fetch,
      files: { "opngw.yaml": MANIFEST },
      inputs: { environment: "staging" },
    })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(calls.some((c) => c.method === "PUT")).toBe(false)
    expect(calls.find((c) => c.path.endsWith("/deployments") && c.method === "POST")!.body).toEqual(
      {
        environment: "staging",
      },
    )
    expect(r.outputs.status).toBe("succeeded")
    expect(r.outputs.url).toBe("")
  })

  it("fails with the end of a failed build's log", async () => {
    const { fetch } = fakeFetch({
      "POST /api/v1/github/oidc/token": () => exchangeOk(),
      [`POST ${BASE}/deployments`]: () =>
        json(201, { id: DEPLOYMENT, environment: "production", status: "pending" }),
      [`GET ${BASE}/deployments/${DEPLOYMENT}/events`]: () =>
        sse([
          {
            event: "deployment",
            data: {
              id: DEPLOYMENT,
              environment: "production",
              status: "failed",
              message: "build failed",
            },
          },
        ]),
      [`GET ${BASE}/deployments/${DEPLOYMENT}`]: () =>
        json(200, {
          id: DEPLOYMENT,
          environment: "production",
          status: "failed",
          builds: [
            { component: "web", status: "failed", error: "exit 1", log: "npm ERR! missing script" },
          ],
        }),
      [`GET ${BASE}/environments`]: environments,
    })
    const r = makeIo({ fetch, inputs: { manifest: "" } })
    await run(r.io)
    expect(r.failed).toEqual([`Deployment ${DEPLOYMENT} failed: build failed.`])
    expect(r.logs).toContain("[web] build failed: exit 1")
    expect(r.logs).toContain("[web] npm ERR! missing script")
  })

  it("does not wait with wait: false", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/v1/github/oidc/token": () => exchangeOk(),
      [`POST ${BASE}/deployments`]: () =>
        json(201, { id: DEPLOYMENT, environment: "production", status: "pending" }),
      [`GET ${BASE}/environments`]: environments,
    })
    const r = makeIo({ fetch, inputs: { wait: "false", manifest: "" } })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(r.outputs.status).toBe("pending")
    expect(calls.some((c) => c.path.includes("/events"))).toBe(false)
  })

  it("refuses an environment outside the rule before calling the API", async () => {
    const { fetch, calls } = fakeFetch({ "POST /api/v1/github/oidc/token": () => exchangeOk() })
    const r = makeIo({ fetch, inputs: { environment: "staging" } })
    await run(r.io)
    expect(r.failed[0]).toMatch(/allows the environments production, not staging/)
    expect(calls).toHaveLength(1)
  })

  it("explains github_scope answers", async () => {
    const { fetch } = fakeFetch({
      "POST /api/v1/github/oidc/token": () => exchangeOk({ environments: [] }),
      [`POST ${BASE}/deployments`]: () =>
        json(403, { error: "github_scope", message: "outside the rule" }),
    })
    const r = makeIo({ fetch, inputs: { manifest: "" } })
    await run(r.io)
    expect(r.failed[0]).toMatch(
      /^opngw answered 403 github_scope: outside the rule\nThe deploy token may not/,
    )
  })
})

describe("token exchange errors", () => {
  it("shows the claims and the console setting when no rule matches", async () => {
    const { fetch } = fakeFetch({
      "POST /api/v1/github/oidc/token": () =>
        json(403, { error: "untrusted", message: "no rule matches" }),
    })
    const r = makeIo({
      fetch,
      idToken: idToken({
        sub: "repo:acme/shop:ref:refs/heads/dev",
        repository: "acme/shop",
        ref: "refs/heads/dev",
        event_name: "push",
      }),
    })
    await run(r.io)
    expect(r.failed[0]).toContain("opngw answered 403 untrusted: no rule matches")
    expect(r.failed[0]).toContain("Application › Settings › Deploy from GitHub Actions")
    expect(r.failed[0]).toContain("sub:        repo:acme/shop:ref:refs/heads/dev")
  })

  it("retries github_unavailable", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/v1/github/oidc/token": [
        () => json(503, { error: "github_unavailable", message: "keys" }),
        () => exchangeOk(),
      ],
      [`POST ${BASE}/deployments`]: () =>
        json(201, { id: DEPLOYMENT, environment: "production", status: "succeeded" }),
      [`GET ${BASE}/environments`]: environments,
    })
    const r = makeIo({ fetch, inputs: { manifest: "" } })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(calls.filter((c) => c.path === "/api/v1/github/oidc/token")).toHaveLength(2)
  })

  it.each([
    ["invalid_token", 401, /audience must be exactly/],
    ["token_replayed", 401, /Re-run the job/],
    ["bad_request", 400, /malformed/],
  ])("explains %s", async (code, status, pattern) => {
    const { fetch } = fakeFetch({
      "POST /api/v1/github/oidc/token": () => json(status, { error: code, message: "m" }),
    })
    const r = makeIo({ fetch })
    await run(r.io)
    expect(r.failed[0]).toMatch(pattern)
  })

  it("explains a missing id-token permission", async () => {
    const { fetch } = fakeFetch({})
    const r = makeIo({
      fetch,
      idToken: new Error("Unable to get ACTIONS_ID_TOKEN_REQUEST_URL env variable"),
    })
    await run(r.io)
    expect(r.failed[0]).toMatch(/permissions: id-token: write/)
  })

  it("needs the application id with OIDC", async () => {
    const { fetch } = fakeFetch({})
    const r = makeIo({ fetch, inputs: { application: "acme/shop" } })
    await run(r.io)
    expect(r.failed[0]).toMatch(/must be the application's id/)
  })
})

describe("pull request previews", () => {
  const previewToken = () => exchangeOk({ scope: "preview", pull_request: 7, environments: [] })

  it("opens the preview, follows it and posts a comment", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/v1/github/oidc/token": previewToken,
      [`GET ${BASE}`]: () => json(200, { id: APP, manifest: MANIFEST }),
      [`PUT ${BASE}/previews/7`]: () =>
        json(201, { id: DEPLOYMENT, environment: "production-pr-7", status: "succeeded" }),
      [`GET ${BASE}/environments`]: environments,
      "GET /repos/acme/shop/issues/7/comments?per_page=100&page=1": () =>
        json(200, [{ id: 1, body: "hi" }]),
      "POST /repos/acme/shop/issues/7/comments": () =>
        json(201, { html_url: "https://github.test/c/2" }),
    })
    const r = makeIo({
      fetch,
      context: pullRequestContext("opened"),
      files: { "opngw.yaml": MANIFEST },
    })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(r.warnings).toEqual([])
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({
      branch: "feature/checkout",
      base: "main",
      title: "Better checkout",
    })
    expect(r.outputs["preview-url"]).toBe("https://pr-7.shop.example")
    const comment = calls.find((c) => c.path.endsWith("/issues/7/comments") && c.method === "POST")!
    expect(comment.headers.authorization).toBe("Bearer ghs_test")
    const body = (comment.body as { body: string }).body
    expect(body).toContain(`<!-- opngw-action:${APP} -->`)
    expect(body).toContain("[pr-7.shop.example](https://pr-7.shop.example)")
    expect(body).toContain("abcdef1")
  })

  it("updates its earlier comment and warns about a changed manifest", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/v1/github/oidc/token": previewToken,
      [`GET ${BASE}`]: () => json(200, { id: APP, manifest: "version: 1\nname: other\n" }),
      [`PUT ${BASE}/previews/7`]: () =>
        json(201, { id: DEPLOYMENT, environment: "production-pr-7", status: "succeeded" }),
      [`GET ${BASE}/environments`]: environments,
      "GET /repos/acme/shop/issues/7/comments?per_page=100&page=1": () =>
        json(200, [{ id: 5, body: `<!-- opngw-action:${APP} -->\nold` }]),
      "PATCH /repos/acme/shop/issues/comments/5": () => json(200, {}),
    })
    const r = makeIo({
      fetch,
      context: pullRequestContext("synchronize"),
      files: { "opngw.yaml": MANIFEST },
    })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(calls.some((c) => c.method === "PATCH")).toBe(true)
    expect(r.warnings[0]).toMatch(/previews use the stored one/)
  })

  it("warns instead of failing when the comment cannot be written", async () => {
    const { fetch } = fakeFetch({
      "POST /api/v1/github/oidc/token": previewToken,
      [`PUT ${BASE}/previews/7`]: () =>
        json(201, { id: DEPLOYMENT, environment: "production-pr-7", status: "succeeded" }),
      [`GET ${BASE}/environments`]: environments,
      "GET /repos/acme/shop/issues/7/comments?per_page=100&page=1": () => json(200, []),
      "POST /repos/acme/shop/issues/7/comments": () =>
        json(403, { message: "Resource not accessible" }),
    })
    const r = makeIo({ fetch, context: pullRequestContext("opened"), inputs: { manifest: "" } })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(r.warnings[0]).toMatch(/pull-requests: write/)
  })

  it("skips with a warning when the manifest takes no previews", async () => {
    const { fetch } = fakeFetch({
      "POST /api/v1/github/oidc/token": previewToken,
      [`PUT ${BASE}/previews/7`]: () =>
        json(422, { error: "no_previews", message: "no environment takes pull requests" }),
    })
    const r = makeIo({ fetch, context: pullRequestContext("opened"), inputs: { manifest: "" } })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(r.warnings[0]).toMatch(/pull_requests: true/)
    expect(r.outputs["preview-url"]).toBeUndefined()
  })

  it("removes the preview when the pull request closes", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/v1/github/oidc/token": previewToken,
      [`DELETE ${BASE}/previews/7`]: () => new Response(null, { status: 204 }),
      "GET /repos/acme/shop/issues/7/comments?per_page=100&page=1": () =>
        json(200, [{ id: 5, body: `<!-- opngw-action:${APP} -->\nold` }]),
      "PATCH /repos/acme/shop/issues/comments/5": () => json(200, {}),
    })
    const r = makeIo({ fetch, context: pullRequestContext("closed") })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(r.logs).toContain("Removed the preview of #7.")
    expect((calls.find((c) => c.method === "PATCH")!.body as { body: string }).body).toMatch(
      /removed/,
    )
  })

  it("accepts a closed pull request without a preview", async () => {
    const { fetch } = fakeFetch({
      "POST /api/v1/github/oidc/token": previewToken,
      [`DELETE ${BASE}/previews/7`]: () => json(404, { error: "not_found", message: "not found" }),
    })
    const r = makeIo({ fetch, context: pullRequestContext("closed") })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(r.logs).toContain("#7 had no preview.")
  })

  it("does nothing for other pull request activity", async () => {
    const { fetch, calls } = fakeFetch({})
    const r = makeIo({ fetch, context: pullRequestContext("labeled") })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(calls).toEqual([])
  })

  it("rejects a push token in preview mode", async () => {
    const { fetch } = fakeFetch({ "POST /api/v1/github/oidc/token": () => exchangeOk() })
    const r = makeIo({ fetch, context: pullRequestContext("opened") })
    await run(r.io)
    expect(r.failed[0]).toMatch(/push token, which cannot open previews/)
  })
})

describe("CI token fallback", () => {
  const me = () =>
    json(200, {
      user: { email: "ci@example.test" },
      organizations: [
        {
          organization: { id: "o1", slug: "acme", name: "Acme" },
          tenants: [
            { tenant: { id: "t0", slug: "staging", name: "Staging" } },
            { tenant: { id: TENANT, slug: "prod", name: "Prod" } },
          ],
        },
      ],
    })

  it("finds <organization>/<tenant>/<name> and deploys with the token", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /api/v1/me": me,
      [`GET /api/v1/tenants/${TENANT}/applications?q=shop&limit=200`]: () =>
        json(200, { applications: [{ id: APP, name: "shop" }] }),
      [`POST ${BASE}/deployments`]: () =>
        json(201, { id: DEPLOYMENT, environment: "production", status: "succeeded" }),
      [`GET ${BASE}/environments`]: environments,
    })
    const r = makeIo({
      fetch,
      inputs: { token: "opngw_pat_x", application: "acme/prod/shop", manifest: "" },
    })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(r.audiences).toEqual([])
    expect(r.secrets).toContain("opngw_pat_x")
    expect(calls.every((c) => c.headers.authorization === "Bearer opngw_pat_x")).toBe(true)
    expect(r.outputs.url).toBe("https://shop.example")
  })

  it("finds an application id across tenants", async () => {
    const { fetch } = fakeFetch({
      "GET /api/v1/me": me,
      [`GET /api/v1/tenants/t0/applications/${APP}`]: () =>
        json(404, { error: "not_found", message: "not found" }),
      [`GET ${BASE}`]: () => json(200, { id: APP, name: "shop" }),
      [`POST ${BASE}/deployments`]: () =>
        json(201, { id: DEPLOYMENT, environment: "production", status: "succeeded" }),
      [`GET ${BASE}/environments`]: environments,
    })
    const r = makeIo({ fetch, inputs: { token: "opngw_rt_x", manifest: "" } })
    await run(r.io)
    expect(r.failed).toEqual([])
    expect(r.outputs["deployment-id"]).toBe(DEPLOYMENT)
  })

  it("explains an unknown token", async () => {
    const { fetch } = fakeFetch({
      "GET /api/v1/me": () => json(401, { error: "unauthorized", message: "sign-in required" }),
    })
    const r = makeIo({ fetch, inputs: { token: "opngw_pat_bad" } })
    await run(r.io)
    expect(r.failed[0]).toMatch(/unknown or expired/)
  })
})
