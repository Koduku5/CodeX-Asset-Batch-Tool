import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import test from 'node:test';
import { readScreenplayAgentPrompt, BUNDLED_SCREENPLAY_PROMPT_ROOT } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';
test('retired engines and software Skills are absent from the executable source tree',async()=>{
  for(const path of ['skills','src/server/codex-agent','src/server/codex-agent-worker.mjs','engine/asset_evidence_compiler','engine/scripts/pipeline/asset_engine.py','src/server/imagegen-orchestrator-ticket.mjs','engine/assets/剧本资产分析/归并.md']) await assert.rejects(access(path),{code:'ENOENT'});
});
test('the current Markdown prompt resolver accepts only live extraction and merge stages',async()=>{
  for(const task of ['world','entity_visual_merge','importance','production_note']) {
    const prompt=await readScreenplayAgentPrompt({sharedAssetsRoot:BUNDLED_SCREENPLAY_PROMPT_ROOT,task});
    assert.ok(prompt);
  }
  await assert.rejects(readScreenplayAgentPrompt({sharedAssetsRoot:BUNDLED_SCREENPLAY_PROMPT_ROOT,task:'merge'}),{code:'SCREENPLAY_AGENT_PROMPT_INVALID'});
});
