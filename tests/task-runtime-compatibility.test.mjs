import assert from "node:assert/strict"
import test from "node:test"

import { taskRequiresApplicationUpdate } from "../src/ui/services/task-runtime-compatibility.mjs"

test("Codex runtime incompatibility selects the application update guidance path", () => {
  assert.equal(taskRequiresApplicationUpdate({
    log: {
      text: 'KA_AGENT_ERROR {"ok":false,"code":"CODEX_RUNTIME_INCOMPATIBLE","message":"upgrade"}',
    },
  }), true)
})

test("ordinary task failures keep the checkpoint retry recovery path", () => {
  assert.equal(taskRequiresApplicationUpdate({
    log: { text: 'KA_AGENT_ERROR {"ok":false,"code":"CODEX_AGENT_FAILED"}' },
  }), false)
  assert.equal(taskRequiresApplicationUpdate(null), false)
})
