import { describe, expect, it } from "vitest"
import { origin } from "../src/client.js"
import { addressOf, events } from "../src/deploy.js"
import { ApiError, claimsOf, explain } from "../src/errors.js"
import { marker, resolveMode } from "../src/github.js"
import { parseImages } from "../src/main.js"
import { context, idToken, pullRequestContext } from "./helpers.js"

describe("origin", () => {
  it("is the audience: scheme and host, no trailing slash", () => {
    expect(origin("https://app.opngw.com/")).toBe("https://app.opngw.com")
    expect(origin("app.opngw.com")).toBe("https://app.opngw.com")
    expect(origin("http://localhost:8080//")).toBe("http://localhost:8080")
  })
  it("rejects empty and non-http servers", () => {
    expect(() => origin(" ")).toThrow(/empty/)
    expect(() => origin("ftp://x")).toThrow(/http/)
  })
})

describe("resolveMode", () => {
  it("deploys on pushes and other events", () => {
    expect(resolveMode("auto", context())).toBe("deploy")
    expect(resolveMode("", context({ eventName: "workflow_dispatch" }))).toBe("deploy")
    expect(resolveMode("auto", context({ eventName: "repository_dispatch" }))).toBe("deploy")
  })
  it("opens, updates and removes previews on pull requests", () => {
    expect(resolveMode("auto", pullRequestContext("opened"))).toBe("preview")
    expect(resolveMode("auto", pullRequestContext("synchronize"))).toBe("preview")
    expect(resolveMode("auto", pullRequestContext("reopened"))).toBe("preview")
    expect(resolveMode("auto", pullRequestContext("closed"))).toBe("cleanup")
    expect(resolveMode("auto", pullRequestContext("labeled"))).toBe("skip")
  })
  it("keeps an explicit mode and rejects unknown ones and pull_request_target", () => {
    expect(resolveMode("cleanup", context())).toBe("cleanup")
    expect(() => resolveMode("ship", context())).toThrow(/auto, deploy, preview or cleanup/)
    expect(() => resolveMode("auto", context({ eventName: "pull_request_target" }))).toThrow(
      /pull_request_target/,
    )
  })
})

describe("parseImages", () => {
  it("reads lines and commas", () => {
    expect(parseImages("web=r/a@sha256:1\n  worker = r/b@sha256:2 ,api=r/c@sha256:3\n")).toEqual({
      web: "r/a@sha256:1",
      worker: "r/b@sha256:2",
      api: "r/c@sha256:3",
    })
    expect(parseImages("")).toEqual({})
  })
  it("rejects items without component or image", () => {
    expect(() => parseImages("r/a@sha256:1")).toThrow(/component=/)
    expect(() => parseImages("web=")).toThrow(/component=/)
  })
})

describe("explain", () => {
  const error = (status: number, code: string) => new ApiError(status, code, "why", "POST", "/x")
  it("covers every error code of the token exchange and the deploy token", () => {
    const server = "https://app.opngw.com"
    expect(explain(error(400, "bad_request"), { server })).toMatch(/malformed/)
    expect(explain(error(401, "invalid_token"), { server })).toMatch(
      /audience.*https:\/\/app\.opngw\.com/s,
    )
    expect(explain(error(401, "token_replayed"), { server })).toMatch(/Re-run/)
    expect(explain(error(403, "untrusted"), { server })).toMatch(/Deploy from GitHub Actions/)
    expect(explain(error(503, "github_unavailable"), { server })).toMatch(/Retry/)
    expect(explain(error(403, "github_scope"), { server })).toMatch(/environments of\s+their rule/)
    expect(explain(error(401, "unauthorized"), { server })).toMatch(/one hour/)
    expect(explain(error(422, "no_previews"), { server })).toMatch(/pull_requests: true/)
    expect(explain(error(418, "teapot"), { server })).toBe("opngw answered 418 teapot: why")
  })
  it("shows the run's claims for a rejected or untrusted ID token", () => {
    const claims = claimsOf(
      idToken({
        sub: "repo:acme/shop:pull_request",
        repository: "acme/shop",
        ref: "refs/pull/1/merge",
      }),
    )
    const text = explain(error(403, "untrusted"), { server: "https://a", claims })
    expect(text).toContain("sub:        repo:acme/shop:pull_request")
    expect(text).toContain("ref:        refs/pull/1/merge")
    expect(claimsOf("not-a-jwt")).toEqual({})
  })
})

describe("events", () => {
  it("parses server-sent events across chunk borders", async () => {
    const chunks = [
      'event: deployment\ndata: {"a"',
      ":1}\n\n: comment\nevent: build_output\r\n",
      "data: x\ndata: y\n\n",
    ]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c))
        controller.close()
      },
    })
    const seen = []
    for await (const e of events(body)) seen.push(e)
    expect(seen).toEqual([
      { event: "deployment", data: '{"a":1}' },
      { event: "build_output", data: "x\ny" },
    ])
  })
})

describe("addressOf", () => {
  it("finds an environment by name or a preview by pull request", () => {
    const list = [
      { name: "production", kind: "environment", urls: ["https://shop.example"] },
      {
        name: "preview-pr-7",
        kind: "preview",
        urls: ["https://pr-7.shop.example"],
        pull_request: { number: 7 },
      },
    ]
    expect(addressOf(list, "production")).toBe("https://shop.example")
    expect(addressOf(list, "x", 7)).toBe("https://pr-7.shop.example")
    expect(addressOf(list, "staging")).toBe("")
  })
})

it("marks comments per application", () => {
  expect(marker("abc")).toBe("<!-- opngw-action:abc -->")
})
