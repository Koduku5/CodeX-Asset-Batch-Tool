import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertImagegenPromptEvidenceMatchesClaim,
  collectImagegenPromptEvidence,
  makeImagegenPromptEvidence,
  readImagegenPromptEvidence,
  removeImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../engine/scripts/lib/imagegen-prompt-evidence.mjs";
import { sha256 } from "../engine/scripts/lib/pipeline_runtime.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const SESSION_ID = "019f7d28-1b8c-7de1-a6ed-a317330fe8b9";
const CALL_ID = "exec-0d65b63d-8925-47b4-b695-fbf755f502d8";
const NONCE = "12345678-1234-4123-8123-123456789abc";

const fixture = async ({ revisedPrompt = "实际 revised prompt\n保留尾随空格  " } = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ka-imagegen-evidence-"));
  const generatedImageRoot = path.join(root, "generated_images");
  const sessionRoot = path.join(root, "sessions");
  const imagePath = path.join(generatedImageRoot, SESSION_ID, `${CALL_ID}.png`);
  const logPath = path.join(sessionRoot, "2026", "08", "12", `rollout-test-${SESSION_ID}.jsonl`);
  await Promise.all([
    mkdir(path.dirname(imagePath), { recursive: true }),
    mkdir(path.dirname(logPath), { recursive: true }),
  ]);
  await writeFile(imagePath, PNG);
  const event = {
    timestamp: "2026-08-12T01:02:03.000Z",
    type: "event_msg",
    payload: {
      type: "image_generation_end",
      call_id: CALL_ID,
      status: "completed",
      revised_prompt: revisedPrompt,
      result: "unused",
      saved_path: imagePath,
    },
  };
  await writeFile(logPath, `${JSON.stringify({ type: "noise" })}\n${JSON.stringify(event)}\n`);
  return { root, generatedImageRoot, sessionRoot, imagePath, logPath, revisedPrompt };
};

test("collects revised_prompt from the exact session call and binds the generated PNG hash", async (t) => {
  const source = await fixture();
  t.after(() => rm(source.root, { recursive: true, force: true }));
  const evidence = await collectImagegenPromptEvidence({
    generatedImagePath: source.imagePath,
    generatedImageRoot: source.generatedImageRoot,
    sessionRoots: [source.sessionRoot],
    claimType: "generation",
    claimId: "角色:CHAR-001-EP1",
    nonce: NONCE,
  });
  assert.equal(evidence.revisedPrompt, source.revisedPrompt);
  assert.equal(evidence.sessionId, SESSION_ID);
  assert.equal(evidence.callId, CALL_ID);
  assert.equal(evidence.savedImageSha256, sha256(PNG));
  assert.deepEqual(assertImagegenPromptEvidenceMatchesClaim({
    evidence,
    claimType: "generation",
    claimId: "角色:CHAR-001-EP1",
    nonce: NONCE,
    outputSha256: sha256(PNG),
  }), evidence);
  assert.throws(
    () => assertImagegenPromptEvidenceMatchesClaim({
      evidence,
      claimType: "generation",
      claimId: "角色:CHAR-001-EP1",
      nonce: NONCE,
      outputSha256: "f".repeat(64),
    }),
    /输出 PNG 不一致/u,
  );
});

test("rejects a log event whose saved_path does not equal the supplied ImageGen result", async (t) => {
  const source = await fixture();
  t.after(() => rm(source.root, { recursive: true, force: true }));
  const raw = await readFile(source.logPath, "utf8");
  const lines = raw.trimEnd().split("\n");
  const event = JSON.parse(lines.at(-1));
  event.payload.saved_path = `${source.imagePath}.other`;
  lines[lines.length - 1] = JSON.stringify(event);
  await writeFile(source.logPath, `${lines.join("\n")}\n`);
  await assert.rejects(
    collectImagegenPromptEvidence({
      generatedImagePath: source.imagePath,
      generatedImageRoot: source.generatedImageRoot,
      sessionRoots: [source.sessionRoot],
      claimType: "revision",
      claimId: `img-${"a".repeat(64)}`,
      nonce: NONCE,
    }),
    /未找到.*精确对应/u,
  );
});

test("persists evidence immutably and removes only the fixed sidecar", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ka-imagegen-evidence-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidencePath = path.join(root, "prompt-evidence.json");
  const evidence = makeImagegenPromptEvidence({
    claimType: "generation",
    claimId: "角色:CHAR-001-EP1",
    nonce: NONCE,
    sessionId: SESSION_ID,
    callId: CALL_ID,
    eventTimestamp: "2026-08-12T01:02:03.000Z",
    savedImageSha256: sha256(PNG),
    revisedPrompt: "actual prompt",
  });
  assert.equal((await writeImagegenPromptEvidence({
    evidenceRoot: root,
    evidencePath,
    evidence,
  })).reused, false);
  assert.equal((await writeImagegenPromptEvidence({
    evidenceRoot: root,
    evidencePath,
    evidence,
  })).reused, true);
  await assert.rejects(
    writeImagegenPromptEvidence({
      evidenceRoot: root,
      evidencePath,
      evidence: { ...evidence, revisedPrompt: "different" },
    }),
    /禁止覆盖/u,
  );
  assert.deepEqual(await readImagegenPromptEvidence(evidencePath), evidence);
  assert.equal(await removeImagegenPromptEvidence({ evidenceRoot: root, evidencePath }), true);
  assert.equal(await readImagegenPromptEvidence(evidencePath, { allowMissing: true }), null);
});
