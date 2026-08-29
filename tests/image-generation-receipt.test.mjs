import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  acquireProjectExecutionLease,
  canonicalSha256,
  getBuiltinCatalogFingerprint,
  getConditionModuleRegistryFingerprint,
  makeAssetFingerprint,
  makeBuiltinRouteFingerprintsBySheet,
  readProjectExecutionLease,
  sha256,
} from "../engine/scripts/lib/pipeline_runtime.mjs";
import {
  loadPromptCatalogSync,
  resolvePromptTemplate,
} from "../engine/scripts/lib/prompt_catalog.mjs";
import {
  getImageGenerationReceiptPaths,
  makeImageGenerationWorkerReceipt,
  validateImageGenerationWorkerReceipt,
  writeImageGenerationWorkerReceipt,
} from "../engine/scripts/lib/image-job/worker-receipt.mjs";
import { loadImageJobQueueContext } from "../engine/scripts/lib/image-job/queue-context.mjs";
import {
  configuredConcurrencyFor,
  openContext as openPooledGenerationContext,
} from "../engine/scripts/lib/image-job/pool-context.mjs";
import {
  makeGenerationGalleryReceipt,
  makeGenerationGalleryImageId,
  removeFailedGenerationOutput,
  writeGenerationGalleryReceipt,
} from "../engine/scripts/lib/image-job/gallery-receipt.mjs";
import { getImageRevisionPaths } from "../engine/scripts/lib/image-revision/paths.mjs";
import { installGalleryBlob } from "../engine/scripts/lib/image-revision/blob-store.mjs";
import { writeGalleryReceiptImmutable } from "../engine/scripts/lib/image-revision/receipt-contracts.mjs";
import { fixedValidationInputPaths } from "../engine/scripts/lib/workbook/validation-inputs.mjs";
import {
  makeImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../engine/scripts/lib/imagegen-prompt-evidence.mjs";
import { CLAIM_FENCE_FIELDS } from "../engine/scripts/lib/imagegen-claim-contract.mjs";
import {
  completeOrRecoverPooledImageGenerationWorker,
  createPooledImageGenerationCoordinatorCapability,
  failOrRecoverPooledImageGenerationWorker,
  runImageGenerationWorkerCommand,
  startPooledImageGenerationWorker,
} from "../engine/scripts/lib/image-job/pooled-worker.mjs";
import { recoverCommittingPooledGenerationClaims } from "../engine/scripts/lib/image-job/pooled-finalization.mjs";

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
const pooledWorkerScript = path.join(
  repositoryRoot,
  "engine",
  "scripts",
  "pipeline",
  "imagegen_worker.mjs",
);

const generationCoordinatorCapability = createPooledImageGenerationCoordinatorCapability();
const startManagedGeneration = (options) => generationCoordinatorCapability.claimNext(options);
const definitionSource = path.join(
  repositoryRoot,
  "engine",
  "assets",
  "图片生成",
  "内置imagegen字段.json",
);
const validationInputManifest = path.join(
  repositoryRoot,
  "engine",
  "scripts",
  "lib",
  "asset_validation_inputs.json",
);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const SHEETS = ["角色", "生物", "群演", "场景", "道具"];
const TEST_RUNTIME_GENERATION = "a".repeat(32);

const makeClaimFence = ({
  executionId,
  slot,
  lane = "generation",
  projectId = "project-generation-test",
  fenceEpoch = 0,
  claimId = crypto.randomUUID(),
  nonce = crypto.randomUUID(),
} = {}) => ({
  projectId,
  lane,
  executionId,
  slot,
  claimId,
  nonce,
  fenceEpoch,
  runtimeGeneration: TEST_RUNTIME_GENERATION,
});

const claimFenceCliArgs = (claimFence) => [
  "--project-id", claimFence.projectId,
  "--lane", claimFence.lane,
  "--claim-id", claimFence.claimId,
  "--nonce", claimFence.nonce,
  "--fence-epoch", String(claimFence.fenceEpoch),
  "--runtime-generation", claimFence.runtimeGeneration,
];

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
    mkdir(path.join(root, "剧本"), { recursive: true }),
    mkdir(path.join(root, "scripts", "lib"), { recursive: true }),
    mkdir(path.dirname(path.join(root, ...outputPath.split("/"))), { recursive: true }),
  ]);
  await copyFile(definitionSource, definitionTarget);
  await copyFile(
    validationInputManifest,
    path.join(root, "scripts", "lib", "asset_validation_inputs.json"),
  );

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
    assetInputFingerprint: "3".repeat(64),
    inputFingerprint: "1".repeat(64),
    selectedConditionModuleIds: [],
  };
  item.assetFingerprint = makeAssetFingerprint(item);
  const initialFinalPrompt = "正式固定 ImageGen Prompt";
  item.builtinRequest = {
    version: 1,
    prompt: initialFinalPrompt,
    promptFingerprint: sha256(JSON.stringify({ version: 1, prompt: initialFinalPrompt })),
    referenceSnapshots: [],
  };
  const pendingText = "[]\n";
  await Promise.all([
    writeJson(path.join(cacheDir, "阅读进度.json"), { discoveredEpisodes: [] }),
    writeFile(path.join(cacheDir, "待确认记录.json"), pendingText, "utf8"),
  ]);
  const queue = {
    version: 5,
    builtAt: "2026-08-09T01:03:00.000Z",
    routingConfig: "assets/图片生成/出图路由.json",
    routingFingerprint: "2".repeat(64),
    routingResourceFingerprints: {},
    eligibilityFingerprint: sha256(pendingText),
    conditionMatching: {
      version: 2,
      owner: "screenplay-pipeline",
      catalogFingerprint: getBuiltinCatalogFingerprint(),
      conditionRegistryFingerprint: getConditionModuleRegistryFingerprint(),
    },
    activeScope: {
      version: 2,
      batchConfirmedAt: batch.confirmedAt,
      itemKeys: [item.key],
      hasMore: false,
      cursor: 1,
      candidateFingerprint: "4".repeat(64),
    },
    items: [item],
    builtinPromptBatch: batch,
  };
  const validationPaths = await fixedValidationInputPaths(cacheDir);
  const validationFiles = await Promise.all(
    validationPaths
      .map((target) => path.relative(root, target).split(path.sep).join("/"))
      .sort((left, right) => left.localeCompare(right, "zh-CN"))
      .map(async (relativePath) => {
        try {
          return {
            path: relativePath,
            sha256: sha256(await readFile(path.join(root, ...relativePath.split("/")))),
          };
        } catch (error) {
          if (error?.code === "ENOENT") return { path: relativePath, sha256: "missing" };
          throw error;
        }
      }),
  );
  const validationReceipt = {
    version: 1,
    validatorProtocolVersion: 6,
    snapshotFingerprint: "",
    files: validationFiles,
    validatedAt: "2026-08-09T01:02:30.000Z",
  };
  validationReceipt.snapshotFingerprint = canonicalSha256({ files: validationFiles });
  queue.validationReceipt = {
    version: validationReceipt.version,
    validatorProtocolVersion: validationReceipt.validatorProtocolVersion,
    snapshotFingerprint: validationReceipt.snapshotFingerprint,
    validatedAt: validationReceipt.validatedAt,
  };
  await Promise.all([
    writeJson(path.join(cacheDir, ".validation_receipt.json"), validationReceipt),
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

const preparePooledProject = async ({ project, finalPrompt, executionId }) => {
  const queuePath = path.join(project.root, "cache", "出图队列.json");
  const queue = JSON.parse(await readFile(queuePath, "utf8"));
  queue.items[0].builtinRequest = {
    version: 1,
    prompt: finalPrompt,
    promptFingerprint: sha256(JSON.stringify({ version: 1, prompt: finalPrompt })),
    referenceSnapshots: [],
  };
  await writeJson(queuePath, queue);
  await acquireProjectExecutionLease(path.join(project.root, "cache"), {
    executionId,
    owner: "builtin-imagegen",
    state: "prepared",
    phase: "generation",
    label: "等待内置 ImageGen 接管",
    startedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
  });
  return { queue, queuePath };
};

const addSecondPooledItem = async (project, finalPrompt) => {
  const queuePath = path.join(project.root, "cache", "出图队列.json");
  const queue = JSON.parse(await readFile(queuePath, "utf8"));
  const second = structuredClone(queue.items[0]);
  second.key = "角色:CHAR-002-EP1";
  second.rowNumber = 3;
  second.assetId = "CHAR-002-EP1";
  second.assetName = "阿岚";
  second.productionNotes = "第二个可领取的普通出图资产";
  second.outputPath = "输出/资产图/角色/CHAR-002-EP1_阿岚.png";
  second.assetInputFingerprint = "5".repeat(64);
  second.inputFingerprint = "6".repeat(64);
  second.assetFingerprint = makeAssetFingerprint(second);
  second.builtinRequest = {
    version: 1,
    prompt: finalPrompt,
    promptFingerprint: sha256(JSON.stringify({ version: 1, prompt: finalPrompt })),
    referenceSnapshots: [],
  };
  queue.items.push(second);
  queue.activeScope.itemKeys.push(second.key);
  queue.activeScope.cursor = 2;
  await writeJson(queuePath, queue);
  return second;
};

const writeGeneratedEvent = async ({ projectRoot, prompt, directory = "late-codex-home" }) => {
  const codexRoot = path.join(projectRoot, directory);
  const sessionId = "019f7d28-1b8c-7de1-a6ed-a317330fe8b9";
  const callId = "exec-0d65b63d-8925-47b4-b695-fbf755f502d8";
  const generatedImageRoot = path.join(codexRoot, "generated_images");
  const generatedPath = path.join(generatedImageRoot, sessionId, `${callId}.png`);
  await mkdir(path.dirname(generatedPath), { recursive: true });
  await writeFile(generatedPath, PNG);
  const sessionRoot = path.join(codexRoot, "sessions");
  await mkdir(sessionRoot, { recursive: true });
  await writeFile(path.join(sessionRoot, `${sessionId}.jsonl`), `${JSON.stringify({
    timestamp: new Date().toISOString(),
    type: "event_msg",
    payload: {
      type: "image_generation_end",
      status: "completed",
      call_id: callId,
      saved_path: generatedPath,
      revised_prompt: prompt,
    },
  })}\n`, "utf8");
  return { generatedImageRoot, generatedPath, sessionRoots: [sessionRoot] };
};

test("built-in queue loading accepts seasonal IDs only with a valid external registration", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const queuePath = path.join(project.root, "cache", "出图队列.json");
  const pendingPath = path.join(project.root, "cache", "待确认记录.json");
  const queue = JSON.parse(await readFile(queuePath, "utf8"));
  const originalValidationReceipt = queue.validationReceipt;
  const item = queue.items[0];
  item.key = "角色:CHR-001-S07";
  item.assetId = "CHR-001-S07";
  item.assetName = "袁基（太仆朝会礼服）";
  item.outputPath = "输出/资产图/角色/CHR-001-S07_袁基（太仆朝会礼服）.png";
  item.assetFingerprint = makeAssetFingerprint(item);
  queue.activeScope.itemKeys = [item.key];
  const registration = {
    version: 1,
    source: "external-workbook",
    filename: "最终制作资产表.xlsx",
    sha256: "a".repeat(64),
    registeredAt: "2026-08-21T00:00:00.000Z",
    assetCount: 1,
    assets: {
      角色: [{
        assetId: item.assetId,
        assetName: item.assetName,
        productionNotes: item.productionNotes,
        rowNumber: 6,
      }],
      生物: [],
      群演: [],
      场景: [],
      道具: [],
    },
  };
  queue.assetRegistration = registration;
  queue.eligibilityFingerprint = `external:${registration.sha256}`;
  delete queue.validationReceipt;
  await writeJson(queuePath, queue);

  const loadContext = () => loadImageJobQueueContext({
    skillRoot: project.root,
    onlyKey: "",
    queuePath,
    pendingPath,
    builtinDefinitionPath: path.join(project.root, "assets", "图片生成", "内置imagegen字段.json"),
    builtinReferenceRoot: path.join(project.root, "cache", "内置参考图"),
    viewerReferenceRoot: path.join(project.root, ".ka", "state", "viewer-references"),
    imageOutputRoot: path.join(project.root, "输出", "资产图"),
    resolveImageOutput: (relativePath) => ({
      absolute: path.resolve(project.root, ...relativePath.split("/")),
    }),
  });

  const context = await loadContext();
  assert.equal(context.itemByKey.get(item.key)?.assetId, "CHR-001-S07");

  delete queue.assetRegistration;
  queue.validationReceipt = originalValidationReceipt;
  queue.eligibilityFingerprint = sha256(await readFile(pendingPath, "utf8"));
  await writeJson(queuePath, queue);
  await assert.rejects(loadContext(), /任务资产ID无效：角色:CHR-001-S07/u);
});

test("an inactive candidate needs no final request and cannot advance the active window", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const queuePath = path.join(project.root, "cache", "出图队列.json");
  const progressPath = path.join(project.root, "cache", "出图进度.json");
  const queue = JSON.parse(await readFile(queuePath, "utf8"));
  const inactive = {
    ...queue.items[0],
    key: "角色:CHAR-002-EP1",
    assetId: "CHAR-002-EP1",
    assetName: "阿岚",
    productionNotes: "尚未进入本次活动窗口的完整候选",
    outputPath: "输出/资产图/角色/CHAR-002-EP1_阿岚.png",
    assetInputFingerprint: "5".repeat(64),
    inputFingerprint: "6".repeat(64),
  };
  delete inactive.builtinRequest;
  delete inactive.selectedConditionModuleIds;
  inactive.assetFingerprint = makeAssetFingerprint(inactive);
  queue.items.push(inactive);
  await writeJson(queuePath, queue);

  const claimed = await runJson(getScript, [project.root]);
  assert.equal(claimed.job.key, project.item.key);
  assert.equal(Object.hasOwn(inactive, "builtinRequest"), false);

  const progressBefore = await readFile(progressPath, "utf8");
  await assert.rejects(
    execFileAsync(process.execPath, [updateScript, project.root, inactive.key, "failed"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }),
    (error) => /任务不在当前内置出图活动窗口/u.test(error.stderr),
  );
  assert.equal(await readFile(progressPath, "utf8"), progressBefore);
});

test("pooled status does not count a completed image with missing asset-input evidence", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const queue = JSON.parse(await readFile(
    path.join(project.root, "cache", "出图队列.json"),
    "utf8",
  ));
  await writeJson(path.join(project.root, "cache", "出图进度.json"), {
    version: 3,
    routingFingerprint: queue.routingFingerprint,
    items: {
      [project.item.key]: {
        status: "completed",
        backend: "builtin",
        inputFingerprint: project.item.inputFingerprint,
        assetFingerprint: project.item.assetFingerprint,
        builtinPromptFingerprint: project.item.builtinRequest.promptFingerprint,
        builtinGenerationSession: queue.builtinPromptBatch.confirmedAt,
      },
    },
  });

  assert.deepEqual(await runImageGenerationWorkerCommand({
    root: project.root,
    command: "status",
    executionId: `execution-${"7".repeat(32)}`,
    slot: 1,
  }), { done: false });
});

test("pooled generation claims require coordinator capability while thin CLI only settles", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const finalPrompt = "immutable pooled ImageGen prompt";
  const executionId = `execution-${"9".repeat(32)}`;
  const firstFence = makeClaimFence({ executionId, slot: 1 });
  await preparePooledProject({ project, finalPrompt, executionId });
  const coordinatorOwnedLease = await readProjectExecutionLease(
    path.join(project.root, "cache"),
  );
  const waiting = await runJson(pooledWorkerScript, [
    project.root,
    "generation",
    "status",
    "--execution-id",
    executionId,
    "--slot",
    "1",
  ]);
  assert.deepEqual(waiting, { done: false });
  await assert.rejects(
    runJson(pooledWorkerScript, [
      project.root,
      "generation",
      "start",
      "--execution-id",
      executionId,
      "--slot",
      "1",
    ]),
    /WORKER_RUNTIME_FAILED/u,
  );
  const beforeDeniedStart = await readFile(
    path.join(project.root, "cache", "出图进度.json"),
    "utf8",
  );
  await assert.rejects(
    runJson(pooledWorkerScript, [
      project.root,
      "generation",
      "start",
      "--execution-id",
      executionId,
      "--slot",
      "1",
      ...claimFenceCliArgs(firstFence),
    ]),
    /GLOBAL_SCHEDULER_REQUIRED/u,
  );
  assert.equal(
    await readFile(path.join(project.root, "cache", "出图进度.json"), "utf8"),
    beforeDeniedStart,
  );
  const claimed = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: firstFence,
  });
  assert.equal(claimed.done, false);
  assert.equal(claimed.queueItemKey, project.item.key);
  assert.deepEqual(claimed.inputs.referencedImagePaths, []);
  assert.equal(claimed.attempts, 1);
  assert.equal(claimed.imagegenRequest.prompt, finalPrompt);
  assert.match(claimed.imagegenRequest.execScript, /generatedImage\(result\);/u);
  assert.doesNotMatch(claimed.imagegenRequest.execScript, /text\(|JSON\.stringify\(result\)/u);
  assert.deepEqual(
    await readProjectExecutionLease(path.join(project.root, "cache")),
    coordinatorOwnedLease,
    "the branded production capability must not rotate or release its coordinator-owned lease",
  );

  await assert.rejects(
    runJson(pooledWorkerScript, [
      project.root,
      "generation",
      "fail-and-next",
      "--execution-id",
      executionId,
      "--slot",
      "1",
      "--error-code",
      "SERVICE_BUSY",
    ]),
    /WORKER_RUNTIME_FAILED/u,
  );

  const retried = await runJson(pooledWorkerScript, [
    project.root,
    "generation",
    "fail-and-next",
    "--execution-id",
    executionId,
    "--slot",
    "1",
    ...claimFenceCliArgs(firstFence),
    "--error-code",
    "SERVICE_BUSY",
  ]);
  assert.equal(retried.failed.claimId, claimed.claimId);
  assert.equal(retried.code, "GLOBAL_SCHEDULER_REQUIRED");
  assert.equal(retried.next, null);
  assert.equal(Object.hasOwn(retried, "imagegenRequest"), false);
  assert.equal(JSON.stringify(retried).includes("execScript"), false);
  const secondFence = makeClaimFence({ executionId, slot: 1, fenceEpoch: 1 });
  const replacement = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: secondFence,
  });
  assert.equal(replacement.attempts, 2);
  assert.notEqual(replacement.claimId, claimed.claimId);

  const generated = await writeGeneratedEvent({
    projectRoot: project.root,
    prompt: "这份迟到结果不得进入普通出图库",
  });
  await assert.rejects(
    runImageGenerationWorkerCommand({
      root: project.root,
      command: "complete-and-next",
      executionId,
      slot: 1,
      claimFence: secondFence,
      ...generated,
      maybeFault: async (phase) => {
        if (phase !== "before_final_commit") return;
        const progressPath = path.join(project.root, "cache", "出图进度.json");
        const progress = JSON.parse(await readFile(progressPath, "utf8"));
        const active = progress.items[project.item.key];
        progress.items[project.item.key] = { attemptLedger: active.attemptLedger };
        progress.updatedAt = new Date().toISOString();
        await writeJson(progressPath, progress);
      },
    }),
    /完成提交时当前槽位 claim 已变化/u,
  );
  await assert.rejects(stat(project.outputAbsolute), /ENOENT/u);
  const lateImageId = makeGenerationGalleryImageId({
    assetKey: "characters:CHAR-001-EP1",
    sha256: sha256(PNG),
    backend: "builtin",
    generationIdentity: replacement.claimId,
  });
  await assert.rejects(
    stat(path.join(project.root, "cache", "图库", "receipts", `${lateImageId}.json`)),
    /ENOENT/u,
  );
});

test("split pooled generation APIs settle one claim without implicitly claiming the next", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const firstPrompt = "split API first completion prompt";
  const secondPrompt = "split API second failure prompt";
  const executionId = `execution-${"5".repeat(32)}`;
  const firstFence = makeClaimFence({ executionId, slot: 1 });
  await addSecondPooledItem(project, secondPrompt);
  await preparePooledProject({ project, finalPrompt: firstPrompt, executionId });
  const executionLeasePath = path.join(project.root, "cache");
  let coordinatorOwnedLease = await readProjectExecutionLease(executionLeasePath);
  const assertCoordinatorLeaseUnchanged = async (message) => assert.deepEqual(
    await readProjectExecutionLease(executionLeasePath),
    coordinatorOwnedLease,
    message,
  );
  const pooledContext = await openPooledGenerationContext({ root: project.root });
  const configuredConcurrency = configuredConcurrencyFor(pooledContext.context);
  await mkdir(path.dirname(pooledContext.poolStatePath), { recursive: true });
  await writeJson(pooledContext.poolStatePath, {
    version: 1,
    configuredConcurrency,
    effectiveConcurrency: 1,
    successStreak: 0,
    throttledAt: "2026-08-19T00:00:00.000Z",
    updatedAt: "2026-08-19T00:00:00.000Z",
  });
  const poolFeedbackBefore = await readFile(pooledContext.poolStatePath, "utf8");

  await assert.rejects(
    startPooledImageGenerationWorker({ root: project.root, executionId, slot: 1 }),
    (error) => error?.code === "GLOBAL_SCHEDULER_REQUIRED",
  );
  await assert.rejects(
    startManagedGeneration({ root: project.root, executionId, slot: 1 }),
    /ClaimFenceV1/u,
  );
  const first = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: firstFence,
  });
  assert.equal(first.done, false);
  assert.equal(first.assetName, project.item.assetName);
  assert.notEqual(first.claimFence.claimId, first.claimFence.nonce);
  assert.deepEqual(Object.keys(first.claimFence), CLAIM_FENCE_FIELDS);
  await assertCoordinatorLeaseUnchanged("production claim must not rotate the coordinator lease");
  const claimedProgress = JSON.parse(await readFile(
    path.join(project.root, "cache", "出图进度.json"),
    "utf8",
  ));
  assert.deepEqual(claimedProgress.items[project.item.key].workerClaimFence, firstFence);
  for (const mismatchedFence of [
    { ...firstFence, projectId: "project-other" },
    { ...firstFence, nonce: crypto.randomUUID() },
    { ...firstFence, runtimeGeneration: "b".repeat(32) },
  ]) {
    await assert.rejects(
      failOrRecoverPooledImageGenerationWorker({
        root: project.root,
        executionId,
        slot: 1,
        claimFence: mismatchedFence,
        errorCode: "MISMATCHED_FENCE",
      }),
      /claim fence.*不一致/u,
    );
  }
  await assert.rejects(
    completeOrRecoverPooledImageGenerationWorker({
      root: project.root,
      executionId,
      slot: 1,
    }),
    /ClaimFenceV1/u,
  );
  await assert.rejects(
    failOrRecoverPooledImageGenerationWorker({
      root: project.root,
      executionId,
      slot: 1,
      errorCode: "SERVICE_BUSY",
    }),
    /ClaimFenceV1/u,
  );
  coordinatorOwnedLease = await readProjectExecutionLease(executionLeasePath);
  const generated = await writeGeneratedEvent({
    projectRoot: project.root,
    prompt: firstPrompt,
    directory: "split-api-completion-codex-home",
  });
  let transactionFenceChecks = 0;
  const completed = await generationCoordinatorCapability.settleCompleted({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: firstFence,
    ...generated,
    verifyFenceInTransaction: async () => {
      transactionFenceChecks += 1;
      const beforeCommit = JSON.parse(await readFile(
        path.join(project.root, "cache", "出图进度.json"),
        "utf8",
      ));
      assert.equal(beforeCommit.items[project.item.key].status, "generating");
      assert.equal(beforeCommit.items[project.item.key].generatedImagePath, generated.generatedPath);
      await assert.rejects(stat(project.outputAbsolute), /ENOENT/u);
    },
  });
  assert.equal(transactionFenceChecks, 1);
  assert.equal(completed.completed.claimId, first.claimId);
  await assertCoordinatorLeaseUnchanged("production completion must not rotate or release the coordinator lease");
  assert.equal(await readFile(pooledContext.poolStatePath, "utf8"), poolFeedbackBefore);
  assert.equal(Object.hasOwn(completed, "next"), false);

  const progressPath = path.join(project.root, "cache", "出图进度.json");
  let progress = JSON.parse(await readFile(progressPath, "utf8"));
  assert.equal(progress.items[project.item.key].status, "completed");
  assert.equal(progress.items["角色:CHAR-002-EP1"], undefined);
  assert.equal(Object.values(progress.items).some((state) => state.status === "generating"), false);

  const replay = await generationCoordinatorCapability.settleCompleted({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: firstFence,
  });
  assert.equal(replay.recovered.claimId, first.claimId);
  assert.equal(Object.hasOwn(replay, "completed"), false);
  assert.equal(Object.hasOwn(replay, "next"), false);
  await assertCoordinatorLeaseUnchanged("production completion recovery must retain the coordinator lease");

  const beforeTerminalRehydrate = await readFile(progressPath, "utf8");
  const terminalRehydrate = await generationCoordinatorCapability.rehydrateClaim({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: firstFence,
  });
  assert.equal(terminalRehydrate.done, true);
  assert.equal(terminalRehydrate.recoveryState, "terminal");
  assert.equal(terminalRehydrate.queueItemKey, project.item.key);
  assert.equal(await readFile(progressPath, "utf8"), beforeTerminalRehydrate);

  const absentFence = makeClaimFence({ executionId, slot: 1, fenceEpoch: 99 });
  const absentRehydrate = await generationCoordinatorCapability.rehydrateClaim({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: absentFence,
  });
  assert.equal(absentRehydrate.recoveryState, "absent");
  assert.equal(await readFile(progressPath, "utf8"), beforeTerminalRehydrate);

  const secondFence = makeClaimFence({ executionId, slot: 1, fenceEpoch: 1 });
  const second = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: secondFence,
  });
  assert.equal(second.assetName, "阿岚");
  assert.notEqual(second.claimId, first.claimId);
  await assertCoordinatorLeaseUnchanged("the next scheduled production claim must retain the same lease");
  const failed = await generationCoordinatorCapability.settleFailed({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: secondFence,
    errorCode: "SERVICE_BUSY",
  });
  assert.equal(failed.failed.claimId, second.claimId);
  await assertCoordinatorLeaseUnchanged("production failure must not rotate or release the coordinator lease");
  assert.equal(await readFile(pooledContext.poolStatePath, "utf8"), poolFeedbackBefore);
  assert.equal(Object.hasOwn(failed, "next"), false);
  progress = JSON.parse(await readFile(progressPath, "utf8"));
  assert.equal(progress.items["角色:CHAR-002-EP1"].status, "failed");
  assert.equal(progress.items["角色:CHAR-002-EP1"].attempts, 1);
  assert.equal(Object.values(progress.items).some((state) => state.status === "generating"), false);

  const retryFence = makeClaimFence({ executionId, slot: 1, fenceEpoch: 2 });
  const retry = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: retryFence,
  });
  assert.equal(retry.done, false);
  assert.equal(retry.attempts, 2);
  await assertCoordinatorLeaseUnchanged("a scheduled production retry must retain the coordinator lease");
  const isolated = await generationCoordinatorCapability.settleIsolated({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: retryFence,
    errorCode: "RECOVERY_DEADLINE_EXPIRED",
  });
  assert.equal(isolated.failed.claimId, retry.claimId);
  await assertCoordinatorLeaseUnchanged("forced isolation must retain the coordinator lease");
  progress = JSON.parse(await readFile(progressPath, "utf8"));
  assert.equal(progress.items["角色:CHAR-002-EP1"].status, "failed");
  assert.equal(progress.items["角色:CHAR-002-EP1"].retryable, false);
  assert.equal(progress.items["角色:CHAR-002-EP1"].terminal, true);

  const doneFence = makeClaimFence({ executionId, slot: 1, fenceEpoch: 3 });
  assert.deepEqual(await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: doneFence,
  }), { done: true });
  await assertCoordinatorLeaseUnchanged("an empty production claim must retain the coordinator lease");

  const compatibilityCompletion = await runImageGenerationWorkerCommand({
    root: project.root,
    command: "complete-and-next",
    executionId,
    slot: 1,
    claimFence: firstFence,
  });
  assert.equal(compatibilityCompletion.recovered.claimId, first.claimId);
  assert.equal(compatibilityCompletion.code, "GLOBAL_SCHEDULER_REQUIRED");
  assert.equal(compatibilityCompletion.next, null);
  assert.equal(Object.hasOwn(compatibilityCompletion, "imagegenRequest"), false);
});

test("split settlement rechecks the complete claim fence in the final mutation transaction", async (t) => {
  await t.test("late completion cannot bind its image to a replacement slot claim", async (context) => {
    const project = await makeProject();
    context.after(() => rm(project.root, { recursive: true, force: true }));
    const prompt = "split completion claim race prompt";
    const executionId = `execution-${"a".repeat(32)}`;
    const firstFence = makeClaimFence({ executionId, slot: 1 });
    await addSecondPooledItem(project, "replacement completion prompt");
    await preparePooledProject({ project, finalPrompt: prompt, executionId });
    const first = await startManagedGeneration({
      root: project.root, executionId, slot: 1, claimFence: firstFence,
    });
    const generated = await writeGeneratedEvent({
      projectRoot: project.root,
      prompt,
      directory: "split-completion-race-codex-home",
    });
    let replacementClaim = null;

    await assert.rejects(
      completeOrRecoverPooledImageGenerationWorker({
        root: project.root,
        executionId,
        slot: 1,
        claimFence: firstFence,
        ...generated,
        maybeFault: async (stage) => {
          if (stage !== "after_recovery_before_settlement") return;
          await runImageGenerationWorkerCommand({
            root: project.root,
            command: "fail",
            executionId,
            slot: 1,
            claimFence: firstFence,
            errorCode: "RACED_SETTLEMENT",
          });
          const replacementFence = makeClaimFence({ executionId, slot: 1, fenceEpoch: 1 });
          replacementClaim = await startManagedGeneration({
            root: project.root,
            executionId,
            slot: 1,
            claimFence: replacementFence,
          });
        },
      }),
      /claim fence.*不一致|claim 已变化/u,
    );

    assert.equal(replacementClaim.assetName, project.item.assetName);
    assert.notEqual(replacementClaim.claimId, first.claimId);
    const progress = JSON.parse(await readFile(
      path.join(project.root, "cache", "出图进度.json"),
      "utf8",
    ));
    const replacement = progress.items[project.item.key];
    assert.equal(replacement.status, "generating");
    assert.equal(replacement.workerReceiptNonce, replacementClaim.claimFence.nonce);
    assert.deepEqual(replacement.workerClaimFence, replacementClaim.claimFence);
    assert.equal(replacement.generatedImagePath, undefined);
    assert.equal(replacement.completionPhase, "claimed");
  });

  await t.test("late failure cannot fail a replacement slot claim", async (context) => {
    const project = await makeProject();
    context.after(() => rm(project.root, { recursive: true, force: true }));
    const executionId = `execution-${"b".repeat(32)}`;
    const firstFence = makeClaimFence({ executionId, slot: 1 });
    await addSecondPooledItem(project, "replacement failure prompt");
    await preparePooledProject({
      project,
      finalPrompt: "split failure claim race prompt",
      executionId,
    });
    const first = await startManagedGeneration({
      root: project.root, executionId, slot: 1, claimFence: firstFence,
    });
    let replacementClaim = null;

    await assert.rejects(
      failOrRecoverPooledImageGenerationWorker({
        root: project.root,
        executionId,
        slot: 1,
        claimFence: firstFence,
        errorCode: "LATE_FAILURE",
        maybeFault: async (stage) => {
          if (stage !== "after_recovery_before_settlement") return;
          await runImageGenerationWorkerCommand({
            root: project.root,
            command: "fail",
            executionId,
            slot: 1,
            claimFence: firstFence,
            errorCode: "RACED_SETTLEMENT",
          });
          const replacementFence = makeClaimFence({ executionId, slot: 1, fenceEpoch: 1 });
          replacementClaim = await startManagedGeneration({
            root: project.root,
            executionId,
            slot: 1,
            claimFence: replacementFence,
          });
        },
      }),
      /claim fence.*不一致|claim 已变化/u,
    );

    assert.equal(replacementClaim.assetName, project.item.assetName);
    assert.notEqual(replacementClaim.claimId, first.claimId);
    const progress = JSON.parse(await readFile(
      path.join(project.root, "cache", "出图进度.json"),
      "utf8",
    ));
    const replacement = progress.items[project.item.key];
    assert.equal(replacement.status, "generating");
    assert.equal(replacement.workerReceiptNonce, replacementClaim.claimFence.nonce);
    assert.deepEqual(replacement.workerClaimFence, replacementClaim.claimFence);
    assert.equal(replacement.error, "");
    assert.equal(replacement.completionPhase, "claimed");
  });
});

test("pooled generation recovery completes a crash after the durable commit marker", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${"8".repeat(32)}`;
  const claimFence = makeClaimFence({ executionId, slot: 1 });
  const prepared = await preparePooledProject({
    project,
    finalPrompt: "durable pooled completion prompt",
    executionId,
  });
  const claim = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence,
  });
  assert.equal(claim.done, false);
  const generated = await writeGeneratedEvent({
    projectRoot: project.root,
    prompt: "ImageGen 已完成但 worker 在提交中崩溃",
    directory: "commit-crash-codex-home",
  });
  await assert.rejects(
    runImageGenerationWorkerCommand({
      root: project.root,
      command: "complete-and-next",
      executionId,
      slot: 1,
      claimFence,
      ...generated,
      maybeFault: (phase) => {
        if (phase === "after_committing_marker") throw new Error("simulated commit crash");
      },
    }),
    /simulated commit crash/u,
  );
  const progressPath = path.join(project.root, "cache", "出图进度.json");
  const interrupted = JSON.parse(await readFile(progressPath, "utf8"));
  assert.equal(interrupted.items[project.item.key].completionPhase, "committing");
  await assert.rejects(stat(project.outputAbsolute), /ENOENT/u);

  const recovery = await recoverCommittingPooledGenerationClaims({
    root: project.root,
    cacheDir: path.join(project.root, "cache"),
    queue: prepared.queue,
    progress: interrupted,
    activeEntries: [[project.item.key, interrupted.items[project.item.key]]],
  });
  assert.deepEqual([...recovery.completed], [project.item.key]);
  assert.equal((await stat(project.outputAbsolute)).isFile(), true);
  const completed = JSON.parse(await readFile(progressPath, "utf8"));
  assert.equal(completed.items[project.item.key].status, "completed");
  assert.equal(completed.items[project.item.key].completionPhase, "completed");
  assert.equal(
    completed.items[project.item.key].assetInputFingerprint,
    project.item.assetInputFingerprint,
  );
  const status = await runImageGenerationWorkerCommand({
    root: project.root,
    command: "status",
    executionId,
    slot: 1,
  });
  assert.deepEqual(status, { done: true });
});

test("server recovery finds an unreported ImageGen output and reads the exec-wrapped Prompt", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${"9".repeat(32)}`;
  const claimFence = makeClaimFence({ executionId, slot: 1 });
  const finalPrompt = "服务端自动抢救实际提交的 Prompt";
  const prepared = await preparePooledProject({ project, finalPrompt, executionId });
  const claim = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence,
  });
  const codexRoot = path.join(project.root, "automatic-recovery-codex-home");
  const sessionId = "019f7d28-1b8c-7de1-a6ed-a317330fe8b9";
  const callId = "exec-0d65b63d-8925-47b4-b695-fbf755f502d8";
  const generatedPath = path.join(codexRoot, "generated_images", sessionId, `${callId}.png`);
  await mkdir(path.dirname(generatedPath), { recursive: true });
  await writeFile(generatedPath, PNG);
  const sessionRoot = path.join(codexRoot, "sessions");
  await mkdir(sessionRoot, { recursive: true });
  const outerCallId = "call_server_recovery";
  const eventTimestamp = new Date().toISOString();
  await writeFile(path.join(sessionRoot, `${sessionId}.jsonl`), [
    JSON.stringify({
      timestamp: eventTimestamp,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        call_id: outerCallId,
        input: `const result = await tools.image_gen__imagegen({prompt:\`${finalPrompt}\`}); generatedImage(result);`,
      },
    }),
    JSON.stringify({
      timestamp: eventTimestamp,
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: outerCallId,
        output: [
          { type: "input_image", image_url: `data:image/png;base64,${PNG.toString("base64")}` },
          { type: "input_text", text: `Generated image saved as ${generatedPath}` },
        ],
      },
    }),
  ].join("\n") + "\n", "utf8");
  const progressPath = path.join(project.root, "cache", "出图进度.json");
  const progress = JSON.parse(await readFile(progressPath, "utf8"));
  progress.items[project.item.key].completionPhase = "image_recorded";
  await writeJson(progressPath, progress);
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexRoot;
  try {
    const recovery = await recoverCommittingPooledGenerationClaims({
      root: project.root,
      cacheDir: path.join(project.root, "cache"),
      queue: prepared.queue,
      progress,
      activeEntries: [[project.item.key, progress.items[project.item.key]]],
    });
    assert.equal(recovery.blocked.size, 0,
      [...recovery.blocked.values()].map((error) => error.message).join('; '));
    assert.equal(recovery.transient.size, 0,
      [...recovery.transient.values()].map((error) => error.message).join('; '));
    assert.equal(recovery.retryable.size, 0);
    assert.deepEqual([...recovery.completed], [project.item.key]);
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
  assert.equal((await stat(project.outputAbsolute)).isFile(), true);
  const completed = JSON.parse(await readFile(progressPath, "utf8"));
  assert.equal(completed.items[project.item.key].status, "completed");
});

test("a pause gate does not abandon an already claimed pooled generation item", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${"6".repeat(32)}`;
  const claimFence = makeClaimFence({ executionId, slot: 1 });
  await preparePooledProject({
    project,
    finalPrompt: "resume the already claimed item before pausing",
    executionId,
  });
  const claim = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence,
  });
  const progressPath = path.join(project.root, "cache", "出图进度.json");
  const progress = JSON.parse(await readFile(progressPath, "utf8"));
  progress.paused = true;
  progress.pausedAt = new Date().toISOString();
  await writeJson(progressPath, progress);

  assert.deepEqual(await runImageGenerationWorkerCommand({
    root: project.root,
    command: "status",
    executionId,
    slot: 1,
    claimFence,
  }), { done: false });
  const resumed = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence,
  });
  assert.equal(resumed.done, false);
  assert.equal(resumed.claimId, claim.claimId);
});

test("split fail/recover adopts a fully staged generation instead of recording failure", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${"7".repeat(32)}`;
  const claimFence = makeClaimFence({ executionId, slot: 1 });
  await preparePooledProject({
    project,
    finalPrompt: "recover staged generation prompt",
    executionId,
  });
  const claim = await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence,
  });
  const generated = await writeGeneratedEvent({
    projectRoot: project.root,
    prompt: "recover staged generation prompt",
    directory: "recover-staged-codex-home",
  });
  await assert.rejects(
    runImageGenerationWorkerCommand({
      root: project.root,
      command: "complete-and-next",
      executionId,
      slot: 1,
      claimFence,
      ...generated,
      maybeFault: (phase) => {
        if (phase === "before_final_commit") throw new Error("simulated persistence boundary");
      },
    }),
    /simulated persistence boundary/u,
  );
  const receiptPaths = getImageGenerationReceiptPaths(
    project.root,
    path.join(project.root, "cache"),
    { nonce: claim.claimFence.nonce },
  );
  const diagnostic = JSON.parse(await readFile(
    path.join(path.dirname(receiptPaths.promptEvidencePath), "finalization-error.json"),
    "utf8",
  ));
  assert.equal(diagnostic.phase, "write_prompt_evidence");
  assert.equal(diagnostic.state.stagedOutputPresent, true);
  assert.equal(diagnostic.state.promptEvidencePresent, true);
  assert.equal(JSON.stringify(diagnostic).includes("recover staged generation prompt"), false);

  const settled = await failOrRecoverPooledImageGenerationWorker({
    root: project.root,
    executionId,
    slot: 1,
    claimFence,
    errorCode: "PERSISTENCE_FAILURE",
  });
  assert.equal(settled.recovered.claimId, claim.claimId);
  assert.equal(settled.failed, undefined);
  assert.equal(Object.hasOwn(settled, "next"), false);
  assert.equal((await stat(project.outputAbsolute)).isFile(), true);
});

const writeActualPromptEvidence = async ({ paths, claim, prompt, bytes = PNG }) => {
  const evidence = makeImagegenPromptEvidence({
    claimType: "generation",
    claimId: claim.job.key,
    nonce: claim.job.workerReceipt.nonce,
    sessionId: "019f7d28-1b8c-7de1-a6ed-a317330fe8b9",
    callId: "exec-0d65b63d-8925-47b4-b695-fbf755f502d8",
    eventTimestamp: "2026-08-09T01:04:00.000Z",
    savedImageSha256: sha256(bytes),
    revisedPrompt: prompt,
  });
  await writeImagegenPromptEvidence({
    evidenceRoot: paths.workerCacheDir,
    evidencePath: paths.promptEvidencePath,
    evidence,
  });
};

test("normal built-in generation binds exact Prompt through a nonce receipt", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${"c".repeat(32)}`;
  await acquireProjectExecutionLease(path.join(project.root, "cache"), {
    executionId,
    owner: "builtin-imagegen",
    state: "prepared",
    phase: "generation",
    label: "等待内置 ImageGen 接管",
    startedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
  });

  const claimed = await runJson(getScript, [project.root, "--execution-id", executionId]);
  assert.equal(claimed.done, false);
  assert.equal(claimed.job.executionId, executionId);
  assert.equal(claimed.job.resumePhase, "generate");
  assert.equal(claimed.job.workerReceipt.kind, "image-generation-worker-receipt");
  assert.equal(claimed.job.workerReceipt.key, project.item.key);
  assert.equal(claimed.job.workerReceipt.outputPath, project.item.outputPath);
  assert.match(claimed.job.workerReceipt.nonce, /^[a-f0-9-]{36}$/u);
  assert.equal(claimed.job.promptEvidence.version, 1);

  const paths = getImageGenerationReceiptPaths(project.root);
  const actualPrompt = "ImageGen 修订后的实际生成提示词";
  await writeActualPromptEvidence({ paths, claim: claimed, prompt: actualPrompt });
  await writeFile(project.outputAbsolute, PNG);
  const resumed = await runJson(getScript, [
    project.root, "--resume", "--execution-id", executionId,
  ]);
  assert.equal(resumed.job.resumed, true);
  assert.equal(resumed.job.resumePhase, "write_receipt");
  assert.equal(resumed.job.workerReceipt.nonce, claimed.job.workerReceipt.nonce);

  const exactPrompt = `${claimed.job.imagegenRequest.prompt}\nAgent 最终替换结果，尾随空格  `;
  await writeImageGenerationWorkerReceipt(paths, makeImageGenerationWorkerReceipt({
    nonce: "00000000-0000-4000-8000-000000000000",
    key: project.item.key,
    status: "completed",
    outputPath: project.item.outputPath,
    usedPrompt: exactPrompt,
  }));
  await assert.rejects(
    execFileAsync(process.execPath, [
      updateScript, project.root, project.item.key, "completed", "--execution-id", executionId,
    ], {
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
    "--execution-id",
    executionId,
  ]);
  assert.equal(completed.status, "completed");
  assert.equal(completed.assetInputFingerprint, project.item.assetInputFingerprint);
  assert.equal(completed.usedPrompt, undefined);
  assert.deepEqual(
    { width: completed.file.width, height: completed.file.height },
    { width: 1, height: 1 },
  );
  const progressText = await readFile(path.join(project.root, "cache", "出图进度.json"), "utf8");
  assert.equal(progressText.includes(exactPrompt), false);
  await assert.rejects(stat(paths.workerReceiptPath), /ENOENT/u);
  assert.equal((await readProjectExecutionLease(path.join(project.root, "cache"))).state, "running");

  const pngSha = sha256(PNG);
  const imageId = makeGenerationGalleryImageId({
    assetKey: "characters:CHAR-001-EP1",
    sha256: pngSha,
    backend: "builtin",
    generationIdentity: claimed.job.workerReceipt.nonce,
  });
  const gallery = JSON.parse(await readFile(
    path.join(project.root, "cache", "图库", "receipts", `${imageId}.json`),
    "utf8",
  ));
  const expectedBlobPath = `cache/图库/blobs/${pngSha.slice(0, 2)}/${pngSha}.png`;
  assert.equal(gallery.version, 2);
  assert.equal(gallery.blobPath, expectedBlobPath);
  assert.deepEqual(await readFile(path.join(project.root, ...expectedBlobPath.split("/"))), PNG);
  assert.equal(gallery.imageId, imageId);
  assert.equal(gallery.asset.key, "characters:CHAR-001-EP1");
  assert.deepEqual(gallery.origin, { backend: "builtin", kind: "generation" });
  assert.equal(gallery.parentImageId, null);
  assert.equal(gallery.status, "current");
  assert.equal(gallery.promptSource, "exact");
  assert.equal(gallery.usedPrompt, actualPrompt);

  const done = await runJson(getScript, [project.root, "--execution-id", executionId]);
  assert.equal(done.done, true);
  assert.equal(done.completed, 1);
  assert.equal(await readProjectExecutionLease(path.join(project.root, "cache")), null);
});

test("fatal reference decode receipt stops the whole built-in generation session", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${"d".repeat(32)}`;
  await acquireProjectExecutionLease(path.join(project.root, "cache"), {
    executionId,
    owner: "builtin-imagegen",
    state: "prepared",
    phase: "generation",
    label: "等待内置 ImageGen 接管",
    startedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
  });
  const claimed = await runJson(getScript, [project.root, "--execution-id", executionId]);
  const paths = getImageGenerationReceiptPaths(project.root);
  await writeImageGenerationWorkerReceipt(paths, makeImageGenerationWorkerReceipt({
    nonce: claimed.job.workerReceipt.nonce,
    key: project.item.key,
    status: "failed",
    outputPath: project.item.outputPath,
    error: "必需参考图 reference-4.png 被图像查看工具报告为 invalid or unsupported image data，无法完成共同风格分析。",
  }));

  const failed = await runJson(updateScript, [
    project.root,
    project.item.key,
    "failed",
    "--execution-id",
    executionId,
  ]);
  assert.equal(failed.status, "failed");
  assert.equal(await readProjectExecutionLease(path.join(project.root, "cache")), null);
  const progress = JSON.parse(await readFile(path.join(project.root, "cache", "出图进度.json"), "utf8"));
  assert.match(progress.items[project.item.key].error, /必需参考图/u);
  await assert.rejects(
    execFileAsync(process.execPath, [
      getScript,
      project.root,
      "--execution-id",
      executionId,
    ], { cwd: repositoryRoot, encoding: "utf8" }),
    (error) => /执行租约不存在/u.test(error.stderr),
  );
});

test("failed worker receipt preserves a valid untrusted output and releases a session after catalog changes", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${"b".repeat(32)}`;
  await acquireProjectExecutionLease(path.join(project.root, "cache"), {
    executionId,
    owner: "builtin-imagegen",
    state: "prepared",
    phase: "generation",
    label: "等待内置 ImageGen 接管",
    startedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
  });
  const claimed = await runJson(getScript, [project.root, "--execution-id", executionId]);
  const paths = getImageGenerationReceiptPaths(project.root);
  await writeFile(project.outputAbsolute, PNG);
  const queuePath = path.join(project.root, "cache", "出图队列.json");
  const staleQueue = JSON.parse(await readFile(queuePath, "utf8"));
  staleQueue.builtinPromptBatch.catalogFingerprint = "0".repeat(64);
  await writeJson(queuePath, staleQueue);
  await writeImageGenerationWorkerReceipt(paths, makeImageGenerationWorkerReceipt({
    nonce: claimed.job.workerReceipt.nonce,
    key: project.item.key,
    status: "failed",
    outputPath: project.item.outputPath,
    error: "发送字段发生非授权文本改写",
  }));

  const failed = await runJson(updateScript, [
    project.root, project.item.key, "failed", "--execution-id", executionId,
  ]);
  assert.equal(failed.status, "failed");
  assert.deepEqual(await readFile(project.outputAbsolute), PNG);
  const progress = JSON.parse(await readFile(path.join(project.root, "cache", "出图进度.json"), "utf8"));
  assert.match(progress.items[project.item.key].error, /非授权文本改写/u);
  await assert.rejects(stat(path.join(project.root, "cache", ".pipeline.lock")), /ENOENT/u);
  assert.equal(await readProjectExecutionLease(path.join(project.root, "cache")), null);
});

test("a targeted resume restores only its matching claimed ImageGen job", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${"e".repeat(32)}`;
  await acquireProjectExecutionLease(path.join(project.root, "cache"), {
    executionId,
    owner: "builtin-imagegen",
    state: "prepared",
    phase: "generation",
    label: "等待内置 ImageGen 接管",
    startedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
  });
  const claimed = await runJson(getScript, [project.root, "--execution-id", executionId]);
  const resumed = await runJson(getScript, [
    project.root,
    "--only-key",
    project.item.key,
    "--resume",
    "--execution-id",
    executionId,
  ]);

  assert.equal(resumed.resumed, true);
  assert.equal(resumed.job.key, project.item.key);
  assert.equal(resumed.job.workerReceipt.nonce, claimed.job.workerReceipt.nonce);
});

test("normal generation receipts bind event identity while sharing identical blobs", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const outputStat = await stat(project.outputAbsolute);
  const outputSnapshot = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
    mtimeMs: outputStat.mtimeMs,
  };
  const writeEvent = (generationIdentity, usedPrompt = "same exact prompt") => (
    writeGenerationGalleryReceipt({
      skillRoot: project.root,
      item: project.item,
      outputSnapshot,
      usedPrompt,
      backend: "builtin",
      generationIdentity,
    })
  );

  const first = await writeEvent("11111111-1111-4111-8111-111111111111");
  const sameEvent = await writeEvent("11111111-1111-4111-8111-111111111111");
  const sameBytesAndPrompt = await writeEvent("22222222-2222-4222-8222-222222222222");
  const sameBytesDifferentPrompt = await writeEvent(
    "33333333-3333-4333-8333-333333333333",
    "different exact prompt",
  );

  assert.equal(first.reused, false);
  assert.equal(sameEvent.reused, true);
  assert.equal(sameEvent.receipt.imageId, first.receipt.imageId);
  assert.notEqual(sameBytesAndPrompt.receipt.imageId, first.receipt.imageId);
  assert.notEqual(sameBytesDifferentPrompt.receipt.imageId, first.receipt.imageId);
  assert.equal(sameBytesAndPrompt.receipt.blobPath, first.receipt.blobPath);
  assert.equal(sameBytesDifferentPrompt.receipt.blobPath, first.receipt.blobPath);
});

test("immutable gallery receipts sync their directory after publishing and before reuse returns", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const outputStat = await stat(project.outputAbsolute);
  const receipt = makeGenerationGalleryReceipt({
    item: project.item,
    outputSnapshot: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
      mtimeMs: outputStat.mtimeMs,
    },
    usedPrompt: "durable exact prompt",
    backend: "builtin",
    generationIdentity: "44444444-4444-4444-8444-444444444444",
  });
  const paths = getImageRevisionPaths(project.root);
  const targetName = `${receipt.imageId}.json`;
  const syncEvents = [];
  const observeDirectorySync = (event) => async (directory) => {
    assert.equal(directory, paths.galleryReceiptRoot);
    assert.deepEqual(await readdir(directory), [targetName]);
    const stored = JSON.parse(await readFile(path.join(directory, targetName), "utf8"));
    assert.equal(stored.imageId, receipt.imageId);
    syncEvents.push(event);
  };

  const created = await writeGalleryReceiptImmutable(paths, receipt, {
    syncReceiptDirectory: observeDirectorySync("created"),
  });
  const reused = await writeGalleryReceiptImmutable(paths, receipt, {
    syncReceiptDirectory: observeDirectorySync("reused"),
  });

  assert.equal(created.reused, false);
  assert.equal(reused.reused, true);
  assert.deepEqual(syncEvents, ["created", "reused"]);
});

test("concurrent engine blob installs both sync the published shard before returning", {
  timeout: 5_000,
}, async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const digest = sha256(PNG);
  const expected = {
    sha256: digest,
    size: PNG.length,
    width: 1,
    height: 1,
  };
  const paths = getImageRevisionPaths(project.root);
  const target = path.join(paths.galleryBlobRoot, digest.slice(0, 2), `${digest}.png`);
  let releaseSync;
  const syncGate = new Promise((resolve) => { releaseSync = resolve; });
  let reportBothReached;
  const bothReached = new Promise((resolve) => { reportBothReached = resolve; });
  const syncCalls = [];
  const syncDirectory = async (directory) => {
    assert.equal(directory, path.dirname(target));
    assert.deepEqual(await readFile(target), PNG);
    syncCalls.push(directory);
    if (syncCalls.length === 2) reportBothReached();
    await syncGate;
  };
  const install = () => installGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    syncDirectory,
  });
  let returned = 0;
  const installs = [install(), install()].map((running) => running.then((result) => {
    returned += 1;
    return result;
  }));

  await bothReached;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(returned, 0);
  releaseSync();
  const results = await Promise.all(installs);

  assert.deepEqual(results.map(({ reused }) => reused).sort(), [false, true]);
  assert.equal(syncCalls.length, 2);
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
  await writeActualPromptEvidence({ paths, claim: claimed, prompt: "崩溃恢复实际提示词" });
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
  const receiptRoot = path.join(project.root, "cache", "图库", "receipts");
  const receiptFilesAfterFirstCrash = await readdir(receiptRoot);
  assert.equal(receiptFilesAfterFirstCrash.length, 1);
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
  assert.deepEqual(await readdir(receiptRoot), receiptFilesAfterFirstCrash);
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
  await writeActualPromptEvidence({
    paths,
    claim: claimed,
    prompt: "恢复后的 ImageGen 实际提示词",
  });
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
