import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  quarantineActionAvailability,
  quarantineReasonPresentation
} from '../src/ui/features/generation/quarantine/quarantine-presentation.mjs';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('quarantine reason presentation explains known conflicts and fails closed for unknown ones', () => {
  const known = quarantineReasonPresentation('PNG_SHA256_MISMATCH');
  assert.equal(known.known, true);
  assert.match(known.title, /哈希/u);
  assert.match(known.detail, /SHA-256/u);
  assert.equal(Object.isFrozen(known), true);

  const unknown = quarantineReasonPresentation('FUTURE_CONFLICT_REASON');
  assert.deepEqual(unknown, {
    known: false,
    title: '未知安全阻断',
    detail: '检测到无法识别的安全阻断原因。图片不会被直接采用，请保留诊断记录并重新检查证据。'
  });
  assert.equal(Object.isFrozen(unknown), true);
});

test('quarantine action availability fails closed for missing, unknown, or project-blocked input', () => {
  assert.deepEqual(quarantineActionAvailability(undefined), {
    canDiscard: false,
    canRecheck: false
  });
  assert.deepEqual(quarantineActionAvailability(['future_unsafe_action']), {
    canDiscard: false,
    canRecheck: false
  });
  assert.deepEqual(quarantineActionAvailability([
    'recheck_quarantined_result',
    'discard_quarantined_result'
  ]), {
    canDiscard: true,
    canRecheck: true
  });
  assert.deepEqual(quarantineActionAvailability([
    'recheck_quarantined_result',
    'discard_quarantined_result'
  ], { projectIntegrityBlocked: true }), {
    canDiscard: false,
    canRecheck: false
  });
});

test('generation quarantine actions are claim-scoped, confirmed, and refresh authoritative state', async () => {
  const actions = await read('src/ui/features/generation/controls/use-generation-actions.ts');

  assert.match(actions, /quarantineRequestTokens = React\.useRef\(new Map<string, symbol>\(\)\)/u);
  assert.match(actions, /quarantineRequestTokens\.current\.has\(claimId\)/u);
  assert.match(actions, /runStatus\.status\?\.projectIntegrityBlocked === true/u);
  assert.match(actions, /\[claimId\]: \{ action, busy: true, error: "" \}/u);
  assert.match(actions, /generationRunAdapter\.recheckQuarantinedResult\(\{[\s\S]*?claimId,[\s\S]*?\}\)/u);
  assert.match(actions, /generationRunAdapter\.discardQuarantinedResult\(\{[\s\S]*?requeue: requeue === true,[\s\S]*?confirmed: true/u);
  assert.match(actions, /typeof requeue !== "boolean" \|\| confirmed !== true[\s\S]*?Promise\.resolve\(false\)/u);
  assert.match(actions, /await runStatus\.refresh\(\)/u);
  assert.match(actions, /safeMessage\(error,[\s\S]*?setQuarantineActionState/u);
});

test('generation workspace renders safe quarantine controls without an adopt bypass', async () => {
  const [workspace, panel, actions] = await Promise.all([
    read('src/ui/features/generation/configuration/builtin-generation-workspace.tsx'),
    read('src/ui/features/generation/quarantine/quarantined-results-panel.tsx'),
    read('src/ui/features/generation/controls/use-generation-actions.ts')
  ]);

  assert.match(workspace, /<QuarantinedResultsPanel actions=\{actions\} run=\{studio\.runStatus\} \/>/u);
  assert.match(panel, /run\?\.projectIntegrityBlocked === true/u);
  assert.match(panel, /项目正式状态冲突：已进入只读安全阻断/u);
  assert.match(panel, /60 秒期限不会绕过此阻断/u);
  assert.match(panel, /quarantineActionAvailability\([\s\S]*?result\.availableActions,[\s\S]*?projectIntegrityBlocked/u);
  assert.match(panel, /projectIntegrityBlocked=\{projectIntegrityBlocked\}/u);
  assert.match(panel, /先处理项目正式状态冲突；当前隔离结果仅供查看/u);
  assert.match(panel, /重新检查证据/u);
  assert.match(panel, /放弃并重新生成/u);
  assert.match(panel, /放弃且不重试/u);
  assert.match(panel, /discardQuarantinedResult\(result\.claimId, true, true\)/u);
  assert.match(panel, /discardQuarantinedResult\(result\.claimId, false, true\)/u);
  assert.equal((panel.match(/<QuarantineDiscardDialog/gu) ?? []).length, 2);
  assert.doesNotMatch(`${actions}\n${panel}`, /window\.confirm|忽略冲突|无视冲突/u);
});

test('quarantine cards expose labels, dialog focus semantics, and live action feedback', async () => {
  const panel = await read('src/ui/features/generation/quarantine/quarantined-results-panel.tsx');

  assert.match(panel, /<article aria-labelledby=\{titleId\}/u);
  assert.match(panel, /<section aria-label="出图安全阻断"/u);
  assert.match(panel, /aria-label=\{`重新检查 \$\{result\.assetKey\} 的隔离证据`\}/u);
  assert.match(panel, /aria-label=\{requeue[\s\S]*?隔离结果并重新生成[\s\S]*?隔离结果且不重试/u);
  assert.match(panel, /<AlertDialogTrigger asChild>/u);
  assert.match(panel, /<AlertDialogTitle>/u);
  assert.match(panel, /<AlertDialogDescription>/u);
  assert.match(panel, /role="status" aria-live="polite"/u);
  assert.match(panel, /role="alert" aria-live="assertive"/u);
  assert.match(panel, /disabled=\{busy\}/u);
  assert.match(panel, /restoreFocus\.current = true/u);
  assert.match(panel, /triggerRef\.current\?\.focus\(\)/u);
});
