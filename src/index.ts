import { existsSync, readFileSync } from "node:fs"
import { setTimeout } from "node:timers/promises"
import * as core from "@actions/core"
import { readContext } from "./github.js"
import { run } from "./main.js"

await run({
  getInput: (name) => core.getInput(name),
  setOutput: (name, value) => core.setOutput(name, value),
  setSecret: (value) => core.setSecret(value),
  info: (message) => core.info(message),
  notice: (message) => core.notice(message),
  warning: (message) => core.warning(message),
  setFailed: (message) => core.setFailed(message),
  getIdToken: (audience) => core.getIDToken(audience),
  fetch: (input, init) => fetch(input, init),
  sleep: async (ms) => {
    await setTimeout(ms)
  },
  now: () => Date.now(),
  readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
  context: readContext(process.env, (path) => readFileSync(path, "utf8")),
})
