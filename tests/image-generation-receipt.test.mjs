import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  getBuiltinCatalogFingerprint,
  makeAssetFingerprint,
  makeBuiltinRouteFingerprintsBySheet,
  sha256,
} from "../engine/scripts/lib/pipeline_runtime.mjs";
import {
  loadPromptCatalogSync,
  resolvePromptTemplate,
} from "../engine/scripts/lib/prompt_catalog.mjs";
import {
  getImageGenerationReceiptPaths,
  makeHistoricalGalleryImageId,
  makeImageGenerationWorkerReceipt,
  validateImageGenerationWorkerReceipt,
  writeImageGenerationWorkerReceipt,
} from "../engine/scripts/lib/image-job/worker-receipt.mjs";
import { removeFailedGenerationOutput } from "../engine/scripts/lib/image-job/gallery-receipt.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const getScript = path.join(
  repositoryRoot,
  "engine",
  "scripts",
  "pipeline",
  "get_next_image_job.mjs",
);
const updateScript = path.join(
  repositoryRoot,
  "engine",
  "scripts",
  "pipeline",
  "update_image_progress.mjs",
);
const definitionSource = path.join(
  repositoryRoot,
  "engine",
  "assets",
  "图片生成",
  "内置imagegen字段.json",
);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const SHEETS = ["角色", "生物", "群演", "场景", "道具"];

const writeJson = (target, value) =>
  writeFile(target, `${JSON.stringify(value, null, 2)}\n`, "utf8");

const renderFields = (fields) =>
  fields.map(({ label, value }) => `${label}:${value ? ` ${value}` : ""}`).join("\n");

const makeProject = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ka-generation-receipt-"));
  const cacheDir = path.join(root, "cache");
  const definitionTarget = path.join(root, "assets", "图片生成", "内置imagegen字段.json");
  const outputPath = "输出/资产图/角色/CHAR-001-EP1_阿青.png";
  await Promise.all([
    mkdir(cacheDir, { recursive: true }),
    mkdir(path.dirname(definitionTarget), { recursive: true }),
    mkdir(path.join(root, "cache", "内置参考图"), { recursive: true }),
    mkdir(path.dirname(path.join(root, ...outputPath.split("/"))), { recursive: true }),
  ]);
  await copyFile(definitionSource, definitionTarget);

  const catalog = loadPromptCatalogSync();
  const characterTemplate = resolvePromptTemplate(catalog, {
    style: "anime",
    asset: "character",
    referenceMode: "none",
    referenceCount: 0,
  });
  const referencesBySheet = Object.fromEntries(SHEETS.map((sheet) => [sheet, []]));
  const referenceModeBySheet = Object.fromEntries(SHEETS.map((sheet) => [sheet, "style"]));
  const promptOverridesBySheet = Object.fromEntries(SHEETS.map((sheet) => [sheet, {
    routeMode: "default",
    promptText: sheet === "角色" ? renderFields(characterTemplate.promptFields) : "",
  }]));
  const batch = {
    version: 6,
    catalogFingerprint: getBuiltinCatalogFingerprint(),
    routeFingerprintsBySheet: {},
    confirmedAt: "2026-08-09T01:02:03.000Z",
    styleId: "anime",
    generationLimit: 5,
    enabledSheets: ["角色"],
    referencesBySheet,
    referenceModeBySheet,
    promptOverridesBySheet,
  };
  batch.routeFingerprintsBySheet = makeBuiltinRouteFingerprintsBySheet(batch);
  const item = {
    key: "角色:CHAR-001-EP1",
    sheetName: "角色",
    rowNumber: 2,
    assetId: "CHAR-001-EP1",
    assetName: "阿青",
    productionNotes: "青年侠客，青衣，手持长剑",
    prompt: "API prompt is unrelated to built-in final prompt",
    outputPath,
    assetFingerprint: "",
    inputFingerprint: "1".repeat(64),
  };
  item.assetFingerprint = makeAssetFingerprint(item);
  const pendingText = "[]\n";
  const queue = {
    version: 4,
    builtAt: "2026-08-09T01:03:00.000Z",
    routingConfig: "assets/图片生成/出图路由.json",
    routingFingerprint: "2".repeat(64),
    routingResourceFingerprints: {},
    eligibilityFingerprint: sha256(pendingText),
    items: [item],
    builtinPromptBatch: batch,
  };
  await Promise.all([
    writeFile(path.join(cacheDir, "待确认记录.json"), pendingText, "utf8"),
    writeJson(path.join(cacheDir, "出图队列.json"), queue),
    writeJson(path.join(cacheDir, "出图进度.json"), {
      version: 3,
      routingFingerprint: queue.routingFingerprint,
      items: {},
    }),
  ]);
  return { root, item, outputAbsolute: path.join(root, ...outputPath.split("/")) };
};

const runJson = async (script, args) => {
  const { stdout } = await execFileAsync(process.execPath, [script, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  return JSON.parse(stdout);
};

test("normal built-in generation binds exact Prompt through a nonce receipt", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));

  const claimed = await runJson(getScript, [project.root]);
  assert.equal(claimed.done, false);
  assert.equal(claimed.job.resumePhase, "generate");
  assert.equal(claimed.job.workerReceipt.kind, "image-generation-worker-receipt");
  assert.equal(claimed.job.workerReceipt.key, project.item.key);
  assert.equal(claimed.job.workerReceipt.outputPath, project.item.outputPath);
  assert.match(claimed.job.workerReceipt.nonce, /^[a-f0-9-]{36}$/u);

  await writeFile(project.outputAbsolute, PNG);
  const resumed = await runJson(getScript, [project.root, "--resume"]);
  assert.equal(resumed.job.resumed, true);
  assert.equal(resumed.job.resumePhase, "write_receipt");
  assert.equal(resumed.job.workerReceipt.nonce, claimed.job.workerReceipt.nonce);

  const paths = getImageGenerationReceiptPaths(project.root);
  const exactPrompt = `${claimed.job.promptSpec.promptText}\nAgent 最终替换结果，尾随空格  `;
  await writeImageGenerationWorkerReceipt(paths, makeImageGenerationWorkerReceipt({
    nonce: "00000000-0000-4000-8000-000000000000",
    key: project.item.key,
    status: "completed",
    outputPath: project.item.outputPath,
    usedPrompt: exactPrompt,
  }));
  await assert.rejects(
    execFileAsync(process.execPath, [updateScript, project.root, project.item.key, "completed"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }),
    (error) => /不属于当前内置出图 claim/u.test(error.stderr),
  );

  await writeImageGenerationWorkerReceipt(paths, makeImageGenerationWorkerReceipt({
    nonce: claimed.job.workerReceipt.nonce,
    key: project.item.key,
    status: "completed",
    outputPath: project.item.outputPath,
    usedPrompt: exactPrompt,
  }));
  const completed = await runJson(updateScript, [
    project.root,
    project.item.key,
    "completed",
  ]);
  assert.equal(completed.status, "completed");
  assert.equal(completed.usedPrompt, undefined);
  assert.deepEqual(
    { width: completed.file.width, height: completed.file.height },
    { width: 1, height: 1 },
  );
  const progressText = await readFile(path.join(project.root, "cache", "出图进度.json"), "utf8");
  assert.equal(progressText.includes(exactPrompt), false);
  await assert.rejects(stat(paths.workerReceiptPath), /ENOENT/u);

  const pngSha = sha256(PNG);
  const imageId = makeHistoricalGalleryImageId({
    assetKey: "characters:CHAR-001-EP1",
    sha256: pngSha,
  });
  const gallery = JSON.parse(await readFile(
    path.join(project.root, "cache", "图库", "receipts", `${imageId}.json`),
    "utf8",
  ));
  assert.equal(gallery.imageId, imageId);
  assert.equal(gallery.asset.key, "characters:CHAR-001-EP1");
  assert.deepEqual(gallery.origin, { backend: "builtin", kind: "generation" });
  assert.equal(gallery.parentImageId, null);
  assert.equal(gallery.status, "current");
  assert.equal(gallery.promptSource, "exact");
  assert.equal(gallery.usedPrompt, exactPrompt);

  const done = await runJson(getScript, [project.root]);
  assert.equal(done.done, true);
  assert.equal(done.completed, 1);
});

test("normal worker receipt rejects extra fields and invalid status payloads", () => {
  const base = makeImageGenerationWorkerReceipt({
    nonce: "00000000-0000-4000-8000-000000000000",
    key: "角色:CHAR-001-EP1",
    status: "completed",
    outputPath: "输出/资产图/角色/CHAR-001-EP1_阿青.png",
    usedPrompt: "exact prompt",
  });
  assert.throws(
    () => validateImageGenerationWorkerReceipt({ ...base, promptPreview: "leak" }),
    /结构无效/u,
  );
  assert.throws(
    () => validateImageGenerationWorkerReceipt({ ...base, usedPrompt: "", error: "failed" }),
    /usedPrompt|字段组合/u,
  );
});

test("normal generation recovers gallery and post-release crash windows without regenerating", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const claimed = await runJson(getScript, [project.root]);
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageGenerationReceiptPaths(project.root);
  await writeImageGenerationWorkerReceipt(paths, makeImageGenerationWorkerReceipt({
    nonce: claimed.job.workerReceipt.nonce,
    key: project.item.key,
    status: "completed",
    outputPath: project.item.outputPath,
    usedPrompt: "实际最终 Prompt",
  }));

  await assert.rejects(
    execFileAsync(process.execPath, [updateScript, project.root, project.item.key, "completed"], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        NODE_ENV: "test",
        KA_PIPELINE_TEST_FAULT: "after_generation_gallery_receipt",
      },
      encoding: "utf8",
    }),
    (error) => error.code === 86,
  );
  const finalize = await runJson(getScript, [project.root, "--resume"]);
  assert.equal(finalize.job.resumePhase, "finalize");
  assert.equal(finalize.job.workerReceiptReady, true);

  await assert.rejects(
    execFileAsync(process.execPath, [updateScript, project.root, project.item.key, "completed"], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        NODE_ENV: "test",
        KA_PIPELINE_TEST_FAULT: "after_generation_lock_release",
      },
      encoding: "utf8",
    }),
    (error) => error.code === 86,
  );
  await stat(paths.workerReceiptPath);
  const recovered = await runJson(getScript, [project.root, "--resume"]);
  assert.equal(recovered.done, true);
  assert.equal(recovered.completed, 1);
  await assert.rejects(stat(paths.workerReceiptPath), /ENOENT/u);
});

test("normal resume removes a partial post-claim output and keeps the shared lock usable", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const claimed = await runJson(getScript, [project.root]);
  const partial = Buffer.from("partial png output", "utf8");
  await writeFile(project.outputAbsolute, partial);

  const resumed = await runJson(getScript, [project.root, "--resume"]);
  assert.equal(resumed.job.resumed, true);
  assert.equal(resumed.job.resumePhase, "generate");
  assert.equal(resumed.job.attempts, claimed.job.attempts);
  assert.equal(resumed.job.workerReceipt.nonce, claimed.job.workerReceipt.nonce);
  await assert.rejects(stat(project.outputAbsolute), /ENOENT/u);

  const paths = getImageGenerationReceiptPaths(project.root);
  await stat(path.join(project.root, "cache", ".pipeline.lock"));
  await writeFile(project.outputAbsolute, PNG);
  await writeImageGenerationWorkerReceipt(paths, makeImageGenerationWorkerReceipt({
    nonce: claimed.job.workerReceipt.nonce,
    key: project.item.key,
    status: "completed",
    outputPath: project.item.outputPath,
    usedPrompt: "resume 后实际发送的 Prompt",
  }));
  const completed = await runJson(updateScript, [
    project.root,
    project.item.key,
    "completed",
  ]);
  assert.equal(completed.status, "completed");
  await assert.rejects(stat(path.join(project.root, "cache", ".pipeline.lock")), /ENOENT/u);
  assert.equal((await runJson(getScript, [project.root])).done, true);
});

test("normal resume fails closed and preserves a partial output when a completed receipt exists", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const claimed = await runJson(getScript, [project.root]);
  const partial = Buffer.from("partial png with receipt", "utf8");
  await writeFile(project.outputAbsolute, partial);
  const paths = getImageGenerationReceiptPaths(project.root);
  await writeImageGenerationWorkerReceipt(paths, makeImageGenerationWorkerReceipt({
    nonce: claimed.job.workerReceipt.nonce,
    key: project.item.key,
    status: "completed",
    outputPath: project.item.outputPath,
    usedPrompt: "receipt 已存在",
  }));

  await assert.rejects(
    execFileAsync(process.execPath, [getScript, project.root, "--resume"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }),
    (error) => /completed worker receipt 缺少对应的有效 PNG 输出/u.test(error.stderr),
  );
  assert.deepEqual(await readFile(project.outputAbsolute), partial);
  await stat(path.join(project.root, "cache", ".pipeline.lock"));
});

test("normal resume fails closed for a non-file output and for a mismatched lock path", async (t) => {
  const directoryProject = await makeProject();
  const bindingProject = await makeProject();
  t.after(() => Promise.all([
    rm(directoryProject.root, { recursive: true, force: true }),
    rm(bindingProject.root, { recursive: true, force: true }),
  ]));

  await runJson(getScript, [directoryProject.root]);
  await mkdir(directoryProject.outputAbsolute);
  await assert.rejects(
    execFileAsync(process.execPath, [getScript, directoryProject.root, "--resume"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }),
    (error) => /输出不是安全普通文件/u.test(error.stderr),
  );
  assert.equal((await stat(directoryProject.outputAbsolute)).isDirectory(), true);
  await stat(path.join(directoryProject.root, "cache", ".pipeline.lock"));

  await runJson(getScript, [bindingProject.root]);
  const partial = Buffer.from("partial output with mismatched lock", "utf8");
  await writeFile(bindingProject.outputAbsolute, partial);
  const lockPath = path.join(bindingProject.root, "cache", ".pipeline.lock");
  const lock = JSON.parse(await readFile(lockPath, "utf8"));
  await writeJson(lockPath, { ...lock, outputPath: "输出/资产图/角色/OTHER.png" });
  await assert.rejects(
    execFileAsync(process.execPath, [getScript, bindingProject.root, "--resume"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }),
    (error) => /输出路径绑定无效/u.test(error.stderr),
  );
  assert.deepEqual(await readFile(bindingProject.outputAbsolute), partial);
  await stat(lockPath);
});

test("failed cleanup refuses any output that was present in the pre-claim baseline", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ka-generation-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const imageOutputRoot = path.join(root, "输出", "资产图");
  const outputPath = path.join(imageOutputRoot, "道具", "PROP-001-EP1_旧图.png");
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, PNG);
  await assert.rejects(
    removeFailedGenerationOutput({
      imageOutputRoot,
      outputPath,
      outputBaseline: { exists: true, sha256: sha256(PNG), size: PNG.length },
    }),
    /原本不存在的输出基线/u,
  );
  await stat(outputPath);
  await assert.rejects(
    removeFailedGenerationOutput({
      imageOutputRoot,
      outputPath,
      outputBaseline: { exists: false },
    }),
    /已是有效 PNG/u,
  );
  await stat(outputPath);
  await writeFile(outputPath, Buffer.from("partial", "utf8"));
  await removeFailedGenerationOutput({ imageOutputRoot, outputPath, outputBaseline: { exists: false } });
  await assert.rejects(stat(outputPath), /ENOENT/u);
});
