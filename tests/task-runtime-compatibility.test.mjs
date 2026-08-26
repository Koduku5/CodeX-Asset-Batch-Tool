import assert from "node:assert/strict"
import test from "node:test"

import {
  taskRequiresApplicationUpdate,
  taskRequiresSdkAuthorization,
} from "../src/ui/services/task-runtime-compatibility.mjs"

test("Codex runtime incompatibility selects the application update guidance path", () => {
  assert.equal(taskRequiresApplicationUpdate({
    failure: { code: 'CODEX_RUNTIME_INCOMPATIBLE', message: 'upgrade' },
    log: { text: '' },
  }), true)
})

test("ordinary task failures keep the checkpoint retry recovery path", () => {
  assert.equal(taskRequiresApplicationUpdate({
    log: { text: 'KA_AGENT_ERROR {"ok":false,"code":"CODEX_AGENT_FAILED"}' },
  }), false)
  assert.equal(taskRequiresApplicationUpdate(null), false)
})

test("Codex authorization failures select the SDK authorization guidance path", () => {
  assert.equal(taskRequiresSdkAuthorization({
    failure: { code: 'CODEX_AUTH_UNAVAILABLE', message: 'authorize' },
    log: { text: '' },
  }), true)
  assert.equal(taskRequiresSdkAuthorization({
    log: { text: 'KA_AGENT_ERROR {"ok":false,"code":"CODEX_AUTH_UNAVAILABLE"}' },
  }), true)
  assert.equal(taskRequiresSdkAuthorization(null), false)
})
