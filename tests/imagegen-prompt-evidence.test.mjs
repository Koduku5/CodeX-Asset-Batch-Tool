import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertImagegenPromptEvidenceMatchesClaim,
  collectImagegenPromptEvidence,
  findImagegenOutputByPrompt,
  makeImagegenPromptEvidence,
  readImagegenPromptEvidence,
  removeImagegenPromptEvidence,
  outputReferencesSavedPath,
  submittedPromptFromExecInput,
  writeImagegenPromptEvidence,
} from "../engine/scripts/lib/imagegen-prompt-evidence.mjs";
import { sha256 } from "../engine/scripts/lib/pipeline_runtime.mjs";
import { makeImagegenExecScript } from "../engine/scripts/lib/imagegen-exec-script.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const PNG_DATA_URL = `data:image/png;base64,${PNG.toString("base64")}`;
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

test("collects the submitted prompt from the current exec-wrapped ImageGen tool log", async (t) => {
  const source = await fixture({ revisedPrompt: "unused legacy prompt" });
  t.after(() => rm(source.root, { recursive: true, force: true }));
  const submittedPrompt = "当前 Codex exec 包装调用的精确提示词\n保留换行";
  const outerCallId = "call_live_imagegen_wrapper";
  const call = {
    timestamp: "2026-08-12T01:02:02.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: outerCallId,
      input: `const result = await tools.image_gen__imagegen({prompt:\`${submittedPrompt}\`}); generatedImage(result);`,
    },
  };
  const output = {
    timestamp: "2026-08-12T01:02:03.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: outerCallId,
      output: [{
        type: "input_text",
        text: `Warning: truncated output {"image_url":"data:image/png;base64,...","output_hint":${JSON.stringify(`Generated image saved as ${source.imagePath}`)}}`,
      }],
    },
  };
  assert.equal(submittedPromptFromExecInput(call.payload.input), submittedPrompt);
  assert.equal(outputReferencesSavedPath(output.payload.output[0].text, source.imagePath), true);
  await writeFile(source.logPath, `${JSON.stringify(call)}\n${JSON.stringify(output)}\n`);
  const evidence = await collectImagegenPromptEvidence({
    generatedImagePath: source.imagePath,
    generatedImageRoot: source.generatedImageRoot,
    sessionRoots: [source.sessionRoot],
    claimType: "generation",
    claimId: "角色:CHAR-001-EP1",
    nonce: NONCE,
  });
  assert.equal(evidence.revisedPrompt, submittedPrompt);
  assert.equal(evidence.callId, CALL_ID);
  assert.equal(evidence.eventTimestamp, output.timestamp);
});

test("finds one unreported ImageGen output by the exact custom tool call and blocks ambiguity", async (t) => {
  const source = await fixture({ revisedPrompt: "unused legacy prompt" });
  t.after(() => rm(source.root, { recursive: true, force: true }));
  const prompt = "等待 Worker 上报路径时使用的唯一精确提示词";
  const call = (callId) => ({
    timestamp: "2026-08-12T01:02:02.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: callId,
      input: makeImagegenExecScript({ prompt })
    }
  });
  const output = (callId, imagePath) => ({
    timestamp: "2026-08-12T01:02:03.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: callId,
      output: [{ type: "input_text", text: `Generated image saved as ${imagePath}` }]
    }
  });
  await writeFile(source.logPath, [
    call("call_unique_recovery"),
    output("call_unique_recovery", source.imagePath)
  ].map(JSON.stringify).join("\n") + "\n");
  assert.equal(await findImagegenOutputByPrompt({
    expectedPrompt: prompt,
    claimedAt: "2026-08-12T01:02:00.000Z",
    generatedImageRoot: source.generatedImageRoot,
    sessionRoots: [source.sessionRoot]
  }), await realpath(source.imagePath));

  const secondSession = "019f7d28-1b8c-7de1-a6ed-a317330fe8c0";
  const secondCall = "exec-0d65b63d-8925-47b4-b695-fbf755f502e0";
  const secondImage = path.join(source.generatedImageRoot, secondSession, `${secondCall}.png`);
  await mkdir(path.dirname(secondImage), { recursive: true });
  await writeFile(secondImage, PNG);
  await writeFile(source.logPath, [
    call("call_unique_recovery"),
    output("call_unique_recovery", source.imagePath),
    call("call_ambiguous_recovery"),
    output("call_ambiguous_recovery", secondImage)
  ].map(JSON.stringify).join("\n") + "\n");
  await assert.rejects(
    findImagegenOutputByPrompt({
      expectedPrompt: prompt,
      claimedAt: "2026-08-12T01:02:00.000Z",
      generatedImageRoot: source.generatedImageRoot,
      sessionRoots: [source.sessionRoot]
    }),
    /多个可能/u
  );
});

test("accepts one structured PNG block by exact content hash without requiring a textual path", async (t) => {
  const source = await fixture({ revisedPrompt: "unused legacy prompt" });
  t.after(() => rm(source.root, { recursive: true, force: true }));
  const submittedPrompt = "新版 Codex 结构化 ImageGen 提示词";
  const outerCallId = "call_current_imagegen_wrapper";
  const call = {
    timestamp: "2026-08-12T01:02:02.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call", name: "exec", call_id: outerCallId,
      input: makeImagegenExecScript({ prompt: submittedPrompt }),
    },
  };
  const output = {
    timestamp: "2026-08-12T01:02:03.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call_output", call_id: outerCallId,
      output: [
        { type: "input_text", text: "Script completed" },
        { type: "input_image", image_url: PNG_DATA_URL, detail: "original" },
      ],
    },
  };
  assert.equal(outputReferencesSavedPath(
    output.payload.output,
    source.imagePath,
    sha256(PNG),
  ), true);
  await writeFile(source.logPath, `${JSON.stringify(call)}\n${JSON.stringify(output)}\n`);
  const evidence = await collectImagegenPromptEvidence({
    generatedImagePath: source.imagePath,
    generatedImageRoot: source.generatedImageRoot,
    sessionRoots: [source.sessionRoot],
    claimType: "revision",
    claimId: `img-${"a".repeat(64)}`,
    nonce: NONCE,
    expectedPrompt: submittedPrompt,
  });
  assert.equal(evidence.revisedPrompt, submittedPrompt);
  assert.equal(evidence.eventTimestamp, output.timestamp);
});

test("rejects an exec-wrapped prompt that differs from the current claim", async (t) => {
  const source = await fixture({ revisedPrompt: "unused legacy prompt" });
  t.after(() => rm(source.root, { recursive: true, force: true }));
  const approvedPrompt = "获准的完整定稿提示词";
  const alteredPrompt = "被抄写时改动的提示词";
  const outerCallId = "call_altered_imagegen_wrapper";
  const call = {
    timestamp: "2026-08-12T01:02:02.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call", name: "exec", call_id: outerCallId,
      input: makeImagegenExecScript({ prompt: alteredPrompt }),
    },
  };
  const output = {
    timestamp: "2026-08-12T01:02:03.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call_output", call_id: outerCallId,
      output: [
        { type: "input_image", image_url: PNG_DATA_URL },
        { type: "input_text", text: `Generated image saved as ${source.imagePath}` },
      ],
    },
  };
  assert.equal(submittedPromptFromExecInput(call.payload.input), alteredPrompt);
  await writeFile(source.logPath, `${JSON.stringify(call)}\n${JSON.stringify(output)}\n`);
  await assert.rejects(
    collectImagegenPromptEvidence({
      generatedImagePath: source.imagePath,
      generatedImageRoot: source.generatedImageRoot,
      sessionRoots: [source.sessionRoot],
      claimType: "generation",
      claimId: "角色:CHAR-001-EP1",
      nonce: NONCE,
      expectedPrompt: approvedPrompt,
    }),
    /与当前 claim 的定稿 prompt 不一致/u,
  );
});

test("resolves a statically composed const prompt used through object shorthand", async (t) => {
  const source = await fixture({ revisedPrompt: "unused legacy prompt" });
  t.after(() => rm(source.root, { recursive: true, force: true }));
  const submittedPrompt = "角色锚点：灰蓝外套\n交付：三视图";
  const outerCallId = "call_static_const_imagegen_wrapper";
  const call = {
    timestamp: "2026-08-12T01:02:02.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call", name: "exec", call_id: outerCallId,
      input: [
        'const detail = "灰蓝外套";',
        'const prompt = "角色锚点：" + detail + "\\n交付：三视图";',
        "const result = await tools.image_gen__imagegen({prompt});",
        "text(JSON.stringify(result));",
      ].join("\n"),
    },
  };
  const output = {
    timestamp: "2026-08-12T01:02:03.000Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call_output", call_id: outerCallId,
      output: [{
        type: "input_text",
        text: `{"image_url":"data:image/png;base64,...","output_hint":"${source.imagePath}"}`,
      }],
    },
  };
  assert.equal(submittedPromptFromExecInput(call.payload.input), submittedPrompt);
  await writeFile(source.logPath, `${JSON.stringify(call)}\n${JSON.stringify(output)}\n`);
  const evidence = await collectImagegenPromptEvidence({
    generatedImagePath: source.imagePath,
    generatedImageRoot: source.generatedImageRoot,
    sessionRoots: [source.sessionRoot],
    claimType: "generation",
    claimId: "角色:CHAR-001-EP1",
    nonce: NONCE,
  });
  assert.equal(evidence.revisedPrompt, submittedPrompt);
  assert.equal(evidence.eventTimestamp, output.timestamp);
});

test("exec-wrapped evidence rejects dynamic prompts, multiple calls and unrelated outputs", () => {
  const quotedPrompt = "JSON 属性名形式的精确提示词\n保留换行";
  const deterministicScript = makeImagegenExecScript({ prompt: quotedPrompt });
  assert.equal(submittedPromptFromExecInput(deterministicScript), quotedPrompt);
  assert.match(deterministicScript, /generatedImage\(result\);/u);
  assert.doesNotMatch(deterministicScript, /text\(|JSON\.stringify\(result\)/u);
  assert.equal(submittedPromptFromExecInput(
    "const x = 'dynamic'; await tools.image_gen__imagegen({prompt:`prefix ${x}`});",
  ), null);
  assert.equal(submittedPromptFromExecInput(
    "await tools.image_gen__imagegen({prompt:`one`}); await tools.image_gen__imagegen({prompt:`two`});",
  ), null);
  assert.equal(submittedPromptFromExecInput(
    "const prompt = buildPrompt(); await tools.image_gen__imagegen({prompt});",
  ), null);
  assert.equal(submittedPromptFromExecInput(
    "let prompt = `mutable`; await tools.image_gen__imagegen({prompt});",
  ), null);
  assert.equal(outputReferencesSavedPath(
    '{"image_url":"data:image/png;base64,...","output_hint":"saved elsewhere.png"}',
    "C:\\expected\\image.png",
  ), false);
  assert.equal(outputReferencesSavedPath([
    { type: "input_image", image_url: "data:image/png;base64,fixture" },
    { type: "input_text", text: "saved elsewhere.png" },
  ], "C:\\expected\\image.png"), false);
  assert.equal(outputReferencesSavedPath([
    { type: "input_image", image_url: PNG_DATA_URL },
    { type: "input_text", text: "Script completed" },
  ], "C:\\expected\\image.png", "f".repeat(64)), false);
  assert.equal(outputReferencesSavedPath([
    { type: "input_image", image_url: PNG_DATA_URL },
    { type: "input_image", image_url: PNG_DATA_URL },
  ], "C:\\expected\\image.png", sha256(PNG)), false);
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
