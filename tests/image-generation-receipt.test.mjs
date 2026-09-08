import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import {
  chmod,
  copyFile,
  link as linkFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { removeTestTree as rm } from './fixtures/remove-test-tree.mjs';

import {
  acquireProjectExecutionLease,
  canonicalSha256,
  getBuiltinCatalogFingerprint,
  getConditionModuleRegistryFingerprint,
  makeAssetFingerprint,
  makeBuiltinRouteFingerprintsBySheet,
  makeBuiltinPromptSpec,
  readProjectExecutionLease,
  sha256,
} from "../engine/scripts/lib/pipeline_runtime.mjs";
import {
  loadPromptCatalogSync,
  resolvePromptTemplate,
} from "../engine/scripts/lib/prompt_catalog.mjs";
import { COMPILED_LEGACY_PROMPT_DEFINITION } from '../engine/scripts/lib/pipeline-runtime/prompt-context.mjs';
import { compileFinalBuiltinPrompt } from '../engine/scripts/lib/image-job/final-request.mjs';
import { buildImageQueueItems } from '../engine/scripts/lib/image_queue_item_builder.mjs';
import { formalProductionFingerprint } from '../engine/scripts/lib/formal-production-reference.mjs';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import {
  getImageGenerationReceiptPaths,
  makeImageGenerationWorkerReceipt,
  validateImageGenerationWorkerReceipt,
  writeImageGenerationWorkerReceipt,
} from "../engine/scripts/lib/image-job/worker-receipt.mjs";
import { loadImageJobQueueContext } from "../engine/scripts/lib/image-job/queue-context.mjs";
import { createCurrentFormalAssetsDocument } from "../engine/scripts/lib/formal-assets-contract.mjs";
import { screenplayStoragePaths } from "../engine/scripts/lib/project-storage-layout.mjs";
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
import {
  discardPreparedGalleryBlob,
  installPreparedGalleryBlob,
  installGalleryBlob,
  prepareGalleryBlob,
} from "../engine/scripts/lib/image-revision/blob-store.mjs";
import {
  discardPreparedGalleryReceipt,
  prepareGalleryReceiptImmutable,
  writeGalleryReceiptImmutable,
} from "../engine/scripts/lib/image-revision/receipt-contracts.mjs";
import {
  discardPreparedImagegenOutput,
  installPreparedImagegenOutput,
  prepareStagedImagegenOutputInstall,
} from "../engine/scripts/lib/imagegen-output-staging.mjs";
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
import {
  createImagegenProductionProjectIntegrityGate,
} from "../src/server/imagegen-production-project-integrity-gate.mjs";
import {
  createGenerationImagegenLanePort,
} from "../src/server/imagegen-production-lane-ports.mjs";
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

const withOpenProjectIntegrity = (operation) => operation(Object.freeze({ test: true }));
const rawGenerationCoordinatorCapability = createPooledImageGenerationCoordinatorCapability();
const generationCoordinatorCapability = Object.freeze({
  claimNext: (options) => rawGenerationCoordinatorCapability.claimNext(options),
  activateDirectedRetry: (options) => rawGenerationCoordinatorCapability.activateDirectedRetry(options),
  rehydrateClaim: (options) => rawGenerationCoordinatorCapability.rehydrateClaim(options),
  settleCompleted: (options) => rawGenerationCoordinatorCapability.settleCompleted({
    ...options,
    withProjectIntegrityClear: options.withProjectIntegrityClear ?? withOpenProjectIntegrity,
  }),
  settleFailed: (options) => rawGenerationCoordinatorCapability.settleFailed({
    ...options,
    withProjectIntegrityClear: options.withProjectIntegrityClear ?? withOpenProjectIntegrity,
  }),
  settleIsolated: (options) => rawGenerationCoordinatorCapability.settleIsolated(options),
});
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
const PNG_DIFFERENT = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
const removeCrashFixture = (root) => rm(root, {
  recursive: true,
  force: true,
  maxRetries: process.platform === 'win32' ? 10 : 0,
  retryDelay: process.platform === 'win32' ? 100 : 0,
});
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

const deferred = () => {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
};

const blockGenerationProject = (gate, project, claimFence) => gate.blockProject({
  fullFence: {
    accountIdentityHash: "f".repeat(64),
    projectRootIdentity: `test-root:${project.root}`,
    ...claimFence,
  },
  reasonCode: "FORMAL_OUTPUT_HASH_CONFLICT",
  quarantinedResult: {
    version: 1,
    claimId: claimFence.claimId,
    executionId: claimFence.executionId,
    lane: claimFence.lane,
    assetKey: project.item.key,
    reasonCode: "FORMAL_OUTPUT_HASH_CONFLICT",
    message: "formal output conflict injected before final publication",
    generatedImagePath: null,
    pngSha256: null,
    threadId: null,
    turnId: null,
    itemId: null,
    createdAt: "2026-08-29T00:00:00.000Z",
    availableActions: ["recheck_quarantined_result", "discard_quarantined_result"],
  },
});

const generationFormalPublicationPaths = (project, claimFence) => {
  const pngSha256 = crypto.createHash("sha256").update(PNG).digest("hex");
  const galleryPaths = getImageRevisionPaths(project.root);
  const imageId = makeGenerationGalleryImageId({
    assetKey: `characters:${project.item.assetId}`,
    sha256: pngSha256,
    backend: "builtin",
    generationIdentity: claimFence.nonce,
  });
  return Object.freeze({
    output: project.outputAbsolute,
    workerReceipt: getImageGenerationReceiptPaths(
      project.root,
      path.join(project.root, "cache"),
      { nonce: claimFence.nonce },
    ).workerReceiptPath,
    galleryReceipt: path.join(galleryPaths.galleryReceiptRoot, `${imageId}.json`),
    galleryBlob: path.join(
      galleryPaths.galleryBlobRoot,
      pngSha256.slice(0, 2),
      `${pngSha256}.png`,
    ),
  });
};

const assertGenerationFormalPublicationAbsent = async (project, claimFence) => {
  const targets = generationFormalPublicationPaths(project, claimFence);
  await Promise.all(Object.values(targets).map(
    (target) => assert.rejects(stat(target), { code: "ENOENT" }),
  ));
  const progress = JSON.parse(await readFile(
    path.join(project.root, "cache", "出图进度.json"),
    "utf8",
  ));
  assert.notEqual(progress.items[project.item.key].status, "completed");
};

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
  const formalAssets = createCurrentFormalAssetsDocument([{
    assetId: item.assetId,
    category: "characters",
    assetName: item.assetName,
    scriptSetting: "",
    appearanceCount: 1,
    sourceOrder: 1,
    productionNotes: item.productionNotes,
  }]);
  const formalAssetsText = `${JSON.stringify(formalAssets, null, 2)}\n`;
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
    eligibilityFingerprint: `formal:${sha256(formalAssetsText)}`,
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
    writeFile(path.join(cacheDir, "正式资产.json"), formalAssetsText, "utf8"),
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

test('formal reference reaches a claimed ImageGen request and its completed result is the target primary', async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${'6'.repeat(32)}`;
  const reference = { visualId: `visual-${'a'.repeat(64)}`, imageId: `img-${'b'.repeat(64)}`,
    path: `cache/内置参考图/正式造型/${sha256(PNG_DIFFERENT)}.png`, size: PNG_DIFFERENT.length, sha256: sha256(PNG_DIFFERENT) };
  await mkdir(path.dirname(path.join(project.root, reference.path)), { recursive: true });
  await writeFile(path.join(project.root, reference.path), PNG_DIFFERENT);
  await mkdir(path.join(project.root, '.ka/state/series'), { recursive: true });
  await writeJson(path.join(project.root, '.ka/state/series/production.json'), { assets: { [project.item.assetId]: {
    ...project.item, formalFingerprint: formalProductionFingerprint(project.item), decision: 'new',
    referenceVisualId: reference.visualId, formalReference: reference,
  } } });
  const { queue, queuePath } = await preparePooledProject({ project, executionId, finalPrompt: 'prepared' });
  const built = await buildImageQueueItems({ skillRoot: project.root, externalAssetSource: true,
    config: { sheetOrder: ['角色'], routes: { 角色: { outputFolder: '角色' } } },
    recordsBySheet: new Map([['角色', [project.item]]]), promptTemplates: { 角色: '' },
    routeFingerprints: new Map([['角色', 'a'.repeat(64)]]), safeFilePart: (name) => name,
    resolveOutputFolder: (folder) => path.join(project.root, '输出/资产图', folder),
  });
  const item = built.items[0];
  item.selectedConditionModuleIds = [];
  const spec = makeBuiltinPromptSpec(COMPILED_LEGACY_PROMPT_DEFINITION, queue.builtinPromptBatch, item);
  const finalRequest = compileFinalBuiltinPrompt(spec, spec.agentPlaceholderContract.items.map((entry) => ({
    field: entry.field, occurrence: entry.occurrence, marker: entry.marker, value: '已根据制作说明完成核对',
  })));
  item.builtinRequest = { ...finalRequest, referenceSnapshots: spec.referenceImages };
  queue.items = [item];
  await writeJson(queuePath, queue);
  const claimFence = makeClaimFence({ executionId, slot: 1 });
  const claim = await startManagedGeneration({ root: project.root, executionId, slot: 1, claimFence });
  assert.equal(claim.done, false);
  assert.equal(claim.inputs.referencedImagePaths.length, 1);
  assert.deepEqual(await readFile(claim.inputs.referencedImagePaths[0]), PNG_DIFFERENT);
  assert.match(claim.imagegenRequest.prompt, /参考图不是目标成品/u);
  assert.match(claim.imagegenRequest.execScript, /referenced_image_paths/u);
  await assert.rejects(stat(project.outputAbsolute), { code: 'ENOENT' });
  const generated = await writeGeneratedEvent({ projectRoot: project.root, prompt: claim.imagegenRequest.prompt });
  await generationCoordinatorCapability.settleCompleted({ root: project.root, executionId, slot: 1, claimFence, ...generated });
  const gallery = createGalleryService({ resolveProjectRoot: async () => project.root });
  const view = await gallery.list({ projectId: 'target-project' });
  assert.equal(view.assets.length, 1);
  assert.equal(view.assets[0].assetId, item.assetId);
  const version = view.assets[0].versions.find((image) => image.imageId === view.assets[0].currentImageId);
  assert.equal(version.outputPurpose ?? 'primary', 'primary');
  assert.deepEqual((await gallery.readImage({ projectId: 'target-project', imageId: version.imageId })).bytes, PNG);
  assert.notDeepEqual(await readFile(project.outputAbsolute), PNG_DIFFERENT);
});

test("built-in queue loading accepts seasonal IDs from current formal fields and rejects stale fields", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const cacheDir = path.join(project.root, "cache");
  const queuePath = path.join(cacheDir, "出图队列.json");
  const queue = JSON.parse(await readFile(queuePath, "utf8"));
  const item = queue.items[0];
  item.key = "角色:CHR-001-S07";
  item.assetId = "CHR-001-S07";
  item.assetName = "袁基（太仆朝会礼服）";
  item.outputPath = "输出/资产图/角色/CHR-001-S07_袁基（太仆朝会礼服）.png";
  item.assetFingerprint = makeAssetFingerprint(item);
  queue.activeScope.itemKeys = [item.key];
  const formalAssets = createCurrentFormalAssetsDocument([{
    assetId: item.assetId,
    category: "characters",
    assetName: item.assetName,
    scriptSetting: "",
    appearanceCount: 1,
    sourceOrder: 1,
    productionNotes: item.productionNotes,
  }]);
  const formalAssetsText = `${JSON.stringify(formalAssets, null, 2)}\n`;
  delete queue.validationReceipt;
  queue.eligibilityFingerprint = `formal:${sha256(formalAssetsText)}`;
  queue.assetRegistration = {
    version: 1,
    source: "external-workbook",
    filename: "第一版.xlsx",
    sha256: "7".repeat(64),
    registeredAt: "2026-08-21T01:00:00.000Z",
    assetCount: 1,
  };
  const registrationPath = screenplayStoragePaths(cacheDir).externalAssetRegistration;
  await Promise.all([
    writeJson(queuePath, queue),
    writeFile(path.join(cacheDir, "正式资产.json"), formalAssetsText, "utf8"),
    writeJson(registrationPath, queue.assetRegistration),
  ]);

  const loadContext = () => loadImageJobQueueContext({
    skillRoot: project.root,
    cacheDir,
    onlyKey: "",
    queuePath,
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

  await writeJson(registrationPath, {
    ...queue.assetRegistration,
    filename: "第二版.xlsx",
    sha256: "8".repeat(64),
    registeredAt: "2026-08-21T02:00:00.000Z",
  });
  await assert.rejects(loadContext(), /外部资产注册已变化/u);

  await writeJson(path.join(cacheDir, "正式资产.json"), createCurrentFormalAssetsDocument([]));
  await assert.rejects(loadContext(), /当前正式资产已变化/u);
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
  const generationStarted = JSON.parse(await readFile(
    screenplayStoragePaths(path.join(project.root, "cache")).imageGenerationStarted,
    "utf8",
  ));
  assert.equal(generationStarted.kind, "image-generation-started");
  assert.equal(generationStarted.lane, "generation");
  assert.equal(generationStarted.backend, "builtin");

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

test("pooled generation claims and settlement require coordinator capability", async (t) => {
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

  const beforeDeniedSettlement = await readFile(
    path.join(project.root, "cache", "出图进度.json"),
    "utf8",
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
      ...claimFenceCliArgs(firstFence),
      "--error-code",
      "SERVICE_BUSY",
    ]),
    /GLOBAL_SCHEDULER_REQUIRED/u,
  );
  assert.equal(
    await readFile(path.join(project.root, "cache", "出图进度.json"), "utf8"),
    beforeDeniedSettlement,
  );
  const retried = await generationCoordinatorCapability.settleFailed({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: firstFence,
    errorCode: "SERVICE_BUSY",
  });
  assert.equal(retried.failed.claimId, claimed.claimId);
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
    generationCoordinatorCapability.settleCompleted({
      root: project.root,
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

  const directedRetryFence = makeClaimFence({ executionId, slot: 1, fenceEpoch: 3 });
  const directedRetry = await generationCoordinatorCapability.activateDirectedRetry({
    root: project.root,
    executionId,
    slot: 1,
    queueItemKey: "角色:CHAR-002-EP1",
    previousClaimFence: retryFence,
    claimFence: directedRetryFence,
  });
  assert.equal(directedRetry.done, false);
  assert.equal(directedRetry.queueItemKey, "角色:CHAR-002-EP1");
  assert.equal(directedRetry.attempts, 3);
  assert.equal(directedRetry.claimId, directedRetryFence.claimId);
  assert.deepEqual(
    await generationCoordinatorCapability.activateDirectedRetry({
      root: project.root,
      executionId,
      slot: 1,
      queueItemKey: "角色:CHAR-002-EP1",
      previousClaimFence: retryFence,
      claimFence: directedRetryFence,
    }),
    directedRetry,
    "the same durable replacement fence must activate at most once",
  );
  const directedIsolated = await generationCoordinatorCapability.settleIsolated({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: directedRetryFence,
    errorCode: "RECOVERY_DEADLINE_EXPIRED",
  });
  assert.equal(directedIsolated.failed.claimId, directedRetryFence.claimId);

  const doneFence = makeClaimFence({ executionId, slot: 1, fenceEpoch: 4 });
  assert.deepEqual(await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence: doneFence,
  }), { done: true });
  await assertCoordinatorLeaseUnchanged("an empty production claim must retain the coordinator lease");

  await assert.rejects(
    runImageGenerationWorkerCommand({
      root: project.root,
      command: "complete-and-next",
      executionId,
      slot: 1,
      claimFence: firstFence,
    }),
    (error) => error?.code === "GLOBAL_SCHEDULER_REQUIRED",
  );
});

test("project integrity blocks generation normal and recovery publication at the final boundary", async (t) => {
  await t.test("normal completion", async (context) => {
    const project = await makeProject();
    context.after(() => rm(project.root, { recursive: true, force: true }));
    const executionId = `execution-${"c".repeat(32)}`;
    const claimFence = makeClaimFence({ executionId, slot: 1 });
    const prompt = "project-gated normal generation";
    await preparePooledProject({ project, finalPrompt: prompt, executionId });
    await startManagedGeneration({
      root: project.root,
      executionId,
      slot: 1,
      claimFence,
    });
    const generated = await writeGeneratedEvent({
      projectRoot: project.root,
      prompt,
      directory: "project-gated-normal-codex-home",
    });
    const gateFile = path.join(project.root, "project-integrity-gate.normal.json");
    const gate = createImagegenProductionProjectIntegrityGate({ storeFile: gateFile });
    const beforeFinalCommit = deferred();
    const releaseFinalCommit = deferred();
    const completing = generationCoordinatorCapability.settleCompleted({
      root: project.root,
      executionId,
      slot: 1,
      claimFence,
      ...generated,
      withProjectIntegrityClear: (operation) => gate.withProjectIntegrityClear({
        projectId: claimFence.projectId,
      }, operation),
      maybeFault: async (phase) => {
        if (phase !== "before_final_commit") return;
        beforeFinalCommit.resolve();
        await releaseFinalCommit.promise;
      },
    });
    await beforeFinalCommit.promise;
    await assertGenerationFormalPublicationAbsent(project, claimFence);
    await blockGenerationProject(gate, project, claimFence);
    releaseFinalCommit.resolve();

    await assert.rejects(completing, { code: "PROJECT_INTEGRITY_GATE_ACTIVE" });
    await assertGenerationFormalPublicationAbsent(project, claimFence);
    assert.equal(await gate.readProjectGate({ projectId: claimFence.projectId }), true);
    assert.equal(await createImagegenProductionProjectIntegrityGate({
      storeFile: gateFile,
    }).readProjectGate({ projectId: claimFence.projectId }), true);
  });

  await t.test("staged recovery", async (context) => {
    const project = await makeProject();
    context.after(() => rm(project.root, { recursive: true, force: true }));
    const executionId = `execution-${"d".repeat(32)}`;
    const claimFence = makeClaimFence({ executionId, slot: 1 });
    const prompt = "project-gated recovered generation";
    await preparePooledProject({ project, finalPrompt: prompt, executionId });
    await startManagedGeneration({
      root: project.root,
      executionId,
      slot: 1,
      claimFence,
    });
    const generated = await writeGeneratedEvent({
      projectRoot: project.root,
      prompt,
      directory: "project-gated-recovery-codex-home",
    });
    await assert.rejects(
      generationCoordinatorCapability.settleCompleted({
        root: project.root,
        executionId,
        slot: 1,
        claimFence,
        ...generated,
        maybeFault: (phase) => {
          if (phase === "before_final_commit") {
            throw new Error("leave generation artifacts staged for recovery");
          }
        },
      }),
      /leave generation artifacts staged for recovery/u,
    );
    const opened = await openPooledGenerationContext({ root: project.root });
    const execution = {
      projectId: claimFence.projectId,
      projectRoot: project.root,
      projectRootIdentity: opened.rootIdentity,
      executionId,
      workerCount: 1,
    };
    const recoveryPort = createGenerationImagegenLanePort({
      builtinGenerationSupervisor: {
        listPendingActions: async () => [],
        prepareManagedDispatch: async () => { throw new Error("not called"); },
      },
      resolveProjectRecord: async () => ({
        rootPath: project.root,
        identity: opened.rootIdentity,
        metadata: { projectId: claimFence.projectId },
      }),
      releaseProjectExecution: async () => true,
      renewProjectExecution: async (lease) => lease,
    });
    const gateFile = path.join(project.root, "project-integrity-gate.recovery.json");
    const gate = createImagegenProductionProjectIntegrityGate({ storeFile: gateFile });
    const pngSha256 = crypto.createHash("sha256").update(PNG).digest("hex");
    const promptSha256 = crypto.createHash("sha256").update(prompt, "utf8").digest("hex");
    const verifiedEvidence = {
      threadId: "thread-generation-recovery",
      turnId: "turn-generation-recovery",
      itemId: "item-generation-recovery",
      promptSha256,
      sourceImageFingerprint: null,
      referenceFingerprints: [],
      stagedPath: generated.generatedPath,
      pngSha256,
    };
    let recoveryCommitAttempted = false;
    const recovering = recoveryPort.commitRecovered({
      execution,
      fullFence: {
        accountIdentityHash: "f".repeat(64),
        projectRootIdentity: opened.rootIdentity,
        ...claimFence,
      },
      assetKey: project.item.key,
      receipt: {
        threadId: verifiedEvidence.threadId,
        turnId: verifiedEvidence.turnId,
        itemId: verifiedEvidence.itemId,
        promptSha256,
        sourceImageFingerprint: null,
        referenceFingerprints: [],
        savedPath: generated.generatedPath,
        pngSha256,
        imageCompletedAt: "2026-08-19T03:04:05.000Z",
        revisedPrompt: "项目阻断前已验证的生成 Prompt",
      },
      staged: {
        stagedPath: generated.generatedPath,
        pngSha256,
      },
      evidenceSummary: verifiedEvidence,
      generatedImageRoot: generated.generatedImageRoot,
      sessionRoots: generated.sessionRoots,
      withProjectIntegrityClear: async (operation) => {
        await blockGenerationProject(gate, project, claimFence);
        return gate.withProjectIntegrityClear({ projectId: claimFence.projectId }, operation);
      },
      verifyFenceInTransaction: async () => {
        recoveryCommitAttempted = true;
        return Object.freeze({ committed: true });
      },
    });

    await assert.rejects(recovering, { code: "PROJECT_INTEGRITY_GATE_ACTIVE" });
    assert.equal(recoveryCommitAttempted, false);
    await assertGenerationFormalPublicationAbsent(project, claimFence);
    assert.equal(await gate.readProjectGate({ projectId: claimFence.projectId }), true);
    assert.equal(await createImagegenProductionProjectIntegrityGate({
      storeFile: gateFile,
    }).readProjectGate({ projectId: claimFence.projectId }), true);
  });

  await t.test("clear gate publishes one immutable receipt across exact replay", async (context) => {
    const project = await makeProject();
    context.after(() => rm(project.root, { recursive: true, force: true }));
    const executionId = `execution-${"e".repeat(32)}`;
    const claimFence = makeClaimFence({ executionId, slot: 1 });
    const prompt = "project-gated clear generation";
    await preparePooledProject({ project, finalPrompt: prompt, executionId });
    await startManagedGeneration({
      root: project.root,
      executionId,
      slot: 1,
      claimFence,
    });
    const generated = await writeGeneratedEvent({
      projectRoot: project.root,
      prompt,
      directory: "project-gated-clear-codex-home",
    });
    const gate = createImagegenProductionProjectIntegrityGate({
      storeFile: path.join(project.root, "project-integrity-gate.clear.json"),
    });
    let gateEntries = 0;
    let fenceChecks = 0;
    const settlement = {
      root: project.root,
      executionId,
      slot: 1,
      claimFence,
      ...generated,
      withProjectIntegrityClear: (operation) => {
        gateEntries += 1;
        return gate.withProjectIntegrityClear({
          projectId: claimFence.projectId,
        }, operation);
      },
      verifyFenceInTransaction: async () => {
        fenceChecks += 1;
      },
    };
    await generationCoordinatorCapability.settleCompleted(settlement);
    const publication = generationFormalPublicationPaths(project, claimFence);
    const originalReceipt = await readFile(publication.galleryReceipt, "utf8");
    const replay = await generationCoordinatorCapability.settleCompleted(settlement);
    assert.equal(replay.recovered.claimId, claimFence.claimId);
    assert.equal(gateEntries, 2, "normal completion and exact replay both enter the gate");
    assert.equal(fenceChecks, 2, "exact replay re-proves the fence inside the lane transaction");
    assert.equal(await readFile(publication.galleryReceipt, "utf8"), originalReceipt);
    assert.deepEqual(
      (await readdir(path.dirname(publication.galleryReceipt))).filter((name) => name.endsWith(".json")),
      [path.basename(publication.galleryReceipt)],
    );

    await writeFile(publication.output, PNG_DIFFERENT);
    await assert.rejects(
      generationCoordinatorCapability.settleCompleted(settlement),
      { code: "FORMAL_OUTPUT_HASH_CONFLICT" },
    );
    assert.equal(gateEntries, 3, "tampered replay still enters the project gate");
    assert.equal(
      fenceChecks,
      2,
      "tampered formal PNG is rejected before scheduler authority can be confirmed",
    );

  });

  await t.test("a different blob at the formal hash path is project-blocking and never overwritten", async (context) => {
    const project = await makeProject();
    context.after(() => rm(project.root, { recursive: true, force: true }));
    const executionId = `execution-${"f".repeat(32)}`;
    const claimFence = makeClaimFence({ executionId, slot: 1 });
    const prompt = "project-gated Gallery blob conflict";
    await preparePooledProject({ project, finalPrompt: prompt, executionId });
    await startManagedGeneration({
      root: project.root,
      executionId,
      slot: 1,
      claimFence,
    });
    const generated = await writeGeneratedEvent({
      projectRoot: project.root,
      prompt,
      directory: "project-gated-blob-conflict-codex-home",
    });
    const publication = generationFormalPublicationPaths(project, claimFence);
    await mkdir(path.dirname(publication.galleryBlob), { recursive: true });
    await writeFile(publication.galleryBlob, PNG_DIFFERENT);
    const gate = createImagegenProductionProjectIntegrityGate({
      storeFile: path.join(project.root, "project-integrity-gate.blob-conflict.json"),
    });

    await assert.rejects(
      generationCoordinatorCapability.settleCompleted({
        root: project.root,
        executionId,
        slot: 1,
        claimFence,
        ...generated,
        withProjectIntegrityClear: (operation) => gate.withProjectIntegrityClear({
          projectId: claimFence.projectId,
        }, operation),
      }),
      (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT",
    );

    assert.deepEqual(await readFile(publication.galleryBlob), PNG_DIFFERENT);
    await Promise.all([
      publication.output,
      publication.workerReceipt,
      publication.galleryReceipt,
    ].map((target) => assert.rejects(stat(target), { code: "ENOENT" })));
    const progress = JSON.parse(await readFile(
      path.join(project.root, "cache", "出图进度.json"),
      "utf8",
    ));
    assert.notEqual(progress.items[project.item.key].status, "completed");
  });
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
          await generationCoordinatorCapability.settleFailed({
            root: project.root,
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
          await generationCoordinatorCapability.settleFailed({
            root: project.root,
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
  await preparePooledProject({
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
    generationCoordinatorCapability.settleCompleted({
      root: project.root,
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

  const recovery = await generationCoordinatorCapability.settleCompleted({
    root: project.root,
    executionId,
    slot: 1,
    claimFence,
  });
  assert.equal(recovery.recovered.claimId, claimFence.claimId);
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
  await preparePooledProject({ project, finalPrompt, executionId });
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
    const recovery = await generationCoordinatorCapability.settleCompleted({
      root: project.root,
      executionId,
      slot: 1,
      claimFence,
      generatedPath,
      generatedImageRoot: path.join(codexRoot, "generated_images"),
      sessionRoots: [sessionRoot],
    });
    assert.equal(recovery.completed.claimId, claim.claimId);
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
  assert.equal((await stat(project.outputAbsolute)).isFile(), true);
  const completed = JSON.parse(await readFile(progressPath, "utf8"));
  assert.equal(completed.items[project.item.key].status, "completed");
});

test("server recovery uses the frozen generation prompt when App Server omits revisedPrompt", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const executionId = `execution-${"a".repeat(32)}`;
  const claimFence = makeClaimFence({ executionId, slot: 1 });
  const finalPrompt = "App Server 未改写时使用的冻结普通出图 Prompt";
  await preparePooledProject({ project, finalPrompt, executionId });
  await startManagedGeneration({
    root: project.root,
    executionId,
    slot: 1,
    claimFence,
  });
  const generated = await writeGeneratedEvent({
    projectRoot: project.root,
    prompt: "此 JSONL 文本不得成为恢复回退来源",
    directory: "null-revised-prompt-codex-home",
  });
  const sessionId = path.basename(path.dirname(generated.generatedPath));
  const callId = path.basename(generated.generatedPath, path.extname(generated.generatedPath));
  const pngSha256 = crypto.createHash("sha256").update(PNG).digest("hex");

  await generationCoordinatorCapability.settleCompleted({
    root: project.root,
    executionId,
    slot: 1,
    claimFence,
    ...generated,
    recoveryPromptEvidence: {
      version: 1,
      kind: "imagegen-revised-prompt-evidence",
      claimType: "generation",
      claimId: project.item.key,
      nonce: claimFence.nonce,
      sessionId,
      callId,
      eventTimestamp: "2026-08-30T01:02:03.000Z",
      savedImageSha256: pngSha256,
      revisedPrompt: null,
    },
    recoveryExpectedPromptSha256: crypto
      .createHash("sha256")
      .update(finalPrompt, "utf8")
      .digest("hex"),
  });

  const progress = JSON.parse(await readFile(
    path.join(project.root, "cache", "出图进度.json"),
    "utf8",
  ));
  const receiptPath = path.resolve(
    project.root,
    ...progress.items[project.item.key].galleryReceiptPath.split("/"),
  );
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(receipt.usedPrompt, finalPrompt);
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
    generationCoordinatorCapability.settleCompleted({
      root: project.root,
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
    withProjectIntegrityClear: withOpenProjectIntegrity,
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

test("generation immutable receipt preserves historical v2 blobPath compatibility", async (t) => {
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
    usedPrompt: "immutable blob path prompt",
    backend: "builtin",
    generationIdentity: "55555555-5555-4555-8555-555555555555",
  });
  const paths = getImageRevisionPaths(project.root);
  const created = await writeGalleryReceiptImmutable(paths, receipt);
  const alternate = {
    ...created.receipt,
    blobPath: path.posix.join(
      "state",
      "gallery",
      "blobs",
      created.receipt.file.sha256.slice(0, 2),
      `${created.receipt.file.sha256}.png`,
    ),
  };
  assert.notEqual(alternate.blobPath, created.receipt.blobPath);
  await writeFile(
    path.join(paths.galleryReceiptRoot, `${created.receipt.imageId}.json`),
    `${JSON.stringify(alternate, null, 2)}\n`,
    "utf8",
  );

  const receiptPath = path.join(paths.galleryReceiptRoot, `${created.receipt.imageId}.json`);
  const directReplay = await writeGalleryReceiptImmutable(paths, created.receipt);
  assert.equal(directReplay.reused, true);
  assert.equal(directReplay.receipt.blobPath, alternate.blobPath);
  assert.deepEqual(JSON.parse(await readFile(receiptPath, "utf8")), alternate);

  const prepared = await prepareGalleryReceiptImmutable(paths, created.receipt, {
    sourcePath: project.outputAbsolute,
  });
  try {
    const preparedReplay = await writeGalleryReceiptImmutable(paths, created.receipt, {
      preparedPublication: prepared,
    });
    assert.equal(preparedReplay.reused, true);
    assert.equal(preparedReplay.receipt.blobPath, alternate.blobPath);
  } finally {
    await discardPreparedGalleryReceipt(prepared);
  }

  const tampered = { ...alternate, usedPrompt: `${alternate.usedPrompt} tampered` };
  await writeFile(receiptPath, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
  await assert.rejects(
    writeGalleryReceiptImmutable(paths, created.receipt),
    (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT",
  );
});

test("generation prepared publication reuses a legal legacy v1 receipt", async (t) => {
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
    usedPrompt: "legacy receipt replay prompt",
    backend: "builtin",
    generationIdentity: "66666666-6666-4666-8666-666666666666",
  });
  const paths = getImageRevisionPaths(project.root);
  const created = await writeGalleryReceiptImmutable(paths, receipt);
  const { blobPath: _blobPath, ...legacyFields } = created.receipt;
  const legacyReceipt = { ...legacyFields, version: 1 };
  const receiptPath = path.join(paths.galleryReceiptRoot, `${created.receipt.imageId}.json`);
  await writeFile(receiptPath, `${JSON.stringify(legacyReceipt, null, 2)}\n`, "utf8");
  const prepared = await prepareGalleryReceiptImmutable(paths, created.receipt, {
    sourcePath: project.outputAbsolute,
  });
  try {
    const replay = await writeGalleryReceiptImmutable(paths, created.receipt, {
      preparedPublication: prepared,
    });
    assert.equal(replay.reused, true);
    assert.equal(replay.receipt.version, 1);
    assert.deepEqual(JSON.parse(await readFile(receiptPath, "utf8")), legacyReceipt);
  } finally {
    await discardPreparedGalleryReceipt(prepared);
  }
});

test("prepared formal output syncs its parent directory after exclusive publication", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-durability-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    publicationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
  });
  const synchronized = [];
  const synchronizedFiles = [];
  let publicCopyAttempts = 0;

  await installPreparedImagegenOutput(prepared, {
    platform: "win32",
    linkFile: async () => { throw new Error("Windows publication must not use hard links"); },
    copyFile: async () => {
      publicCopyAttempts += 1;
      throw new Error("Windows publication must install the private candidate atomically");
    },
    syncPublishedFile: async (target) => {
      assert.equal(target, outputPath);
      synchronizedFiles.push(target);
    },
    syncDirectory: async (directory) => {
      if (directory === outputRoot) assert.deepEqual(await readFile(outputPath), PNG);
      synchronized.push(directory);
    },
  });

  assert.deepEqual(synchronizedFiles, [outputPath]);
  assert.equal(synchronized.length >= 2, true);
  assert.equal(synchronized.every((directory) => directory === outputRoot), true);
  assert.equal(publicCopyAttempts, 0);
});

test("prepared formal output never adopts a same-bytes target replaced before ownership capture", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-install-identity-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const replacementPath = `${outputPath}.external`;
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  await writeFile(replacementPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    publicationId: "37373737-3737-4737-8737-373737373737",
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
  });
  let externalIdentity = null;

  await assert.rejects(installPreparedImagegenOutput(prepared, {
    platform: "win32",
    maybeFault: async (stage) => {
      if (stage !== "after_namespace_install_before_target_identity_capture") return;
      await rm(outputPath);
      await rename(replacementPath, outputPath);
      externalIdentity = await stat(outputPath, { bigint: true });
    },
  }), (error) => error?.reasonCode === "FORMAL_OUTPUT_HASH_CONFLICT");

  const retained = await stat(outputPath, { bigint: true });
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(outputPath), PNG);
});

test("prepared Gallery blob cannot leave a partial final target when publication copy is interrupted", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  const publicationId = "38383838-3838-4838-8838-383838383838";
  const prepared = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId,
  });
  let interrupted = false;
  try {
    await installPreparedGalleryBlob(prepared, {
      platform: "win32",
      copyFile: async (_source, target) => {
        await writeFile(target, PNG.subarray(0, 24), { flag: "wx" });
        interrupted = true;
        const error = new Error("simulated crash during public target copy");
        error.simulateProcessCrash = true;
        throw error;
      },
    });
  } catch (error) {
    if (error?.simulateProcessCrash !== true) throw error;
  }

  const replayed = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId,
  });
  const installed = await installPreparedGalleryBlob(replayed, { platform: "win32" });
  assert.deepEqual(await readFile(installed.absolute), PNG);
  if (interrupted) assert.notDeepEqual(await readFile(installed.absolute), PNG.subarray(0, 24));
});

test("formal-output publication revalidates an intermediate directory immediately before install", {
  skip: process.platform !== "win32",
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-final-path-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputParent = path.join(outputRoot, "nested");
  const heldParent = path.join(outputRoot, "nested-owned");
  const outside = path.join(root, "outside");
  const outputPath = path.join(outputParent, "result.png");
  const probe = path.join(outputRoot, "junction-probe");
  await mkdir(outputParent, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(stagedPath, PNG);
  try {
    await symlink(outside, probe, "junction");
    await rm(probe);
  } catch (error) {
    if (["EPERM", "EACCES"].includes(error?.code)) {
      t.skip("Windows policy does not permit creating a directory junction");
      return;
    }
    throw error;
  }
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    publicationId: "59595959-5959-4959-8959-595959595959",
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
  });
  let swapped = false;
  let setupError = null;
  await assert.rejects(installPreparedImagegenOutput(prepared, {
    platform: "win32",
    maybeFault: async (stage) => {
      if (stage !== "before_namespace_install_path_revalidation" || swapped) return;
      try {
        await rename(outputParent, heldParent);
        await symlink(outside, outputParent, "junction");
      } catch (error) {
        setupError = error;
        throw error;
      }
      swapped = true;
    },
  }), () => {
    assert.ifError(setupError);
    return true;
  });
  assert.equal(swapped, true);
  await assert.rejects(stat(path.join(outside, "result.png")), /ENOENT/u);
  await rm(outputParent);
  await rename(heldParent, outputParent);
  assert.deepEqual(await readFile(prepared.temporaryPath), PNG);
  await assert.rejects(stat(outputPath), /ENOENT/u);
});

test("a Windows publication retracts only its exact target when file sync fails", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-file-sync-failure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    publicationId: "abababab-abab-4bab-8bab-abababababab",
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
  });
  await assert.rejects(installPreparedImagegenOutput(prepared, {
    platform: "win32",
    syncPublishedFile: async () => {
      const error = new Error("target file sync unavailable");
      error.code = "EIO";
      throw error;
    },
  }), { code: "EIO" });
  await assert.rejects(stat(outputPath), /ENOENT/u);
  await assert.rejects(stat(prepared.temporaryPath), /ENOENT/u);
  const replayed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    publicationId: "abababab-abab-4bab-8bab-abababababab",
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
  });
  await installPreparedImagegenOutput(replayed, { platform: "win32" });
  assert.deepEqual(await readFile(outputPath), PNG);
});

test("prepared formal output reuses only the exact claim-scoped crash candidate", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-crash-reuse-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const publicationId = "77777777-7777-4777-8777-777777777777";
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);

  const beforeCrash = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });
  const unrelated = path.join(outputRoot, ".other-claim.publish.tmp");
  await writeFile(unrelated, "other claim must remain", "utf8");
  const reusedCandidateDirectorySyncs = [];

  const afterRestart = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
    syncCandidateDirectory: async (directory) => {
      reusedCandidateDirectorySyncs.push(directory);
    },
  });
  assert.equal(afterRestart.temporaryPath, beforeCrash.temporaryPath);
  assert.deepEqual(await readFile(afterRestart.temporaryPath), PNG);
  assert.deepEqual(reusedCandidateDirectorySyncs, [outputRoot]);

  const installed = await installPreparedImagegenOutput(afterRestart);
  assert.equal(installed.sha256, expected.sha256);
  assert.deepEqual(await readFile(outputPath), PNG);
  await assert.rejects(stat(afterRestart.temporaryPath), /ENOENT/u);
  assert.equal(await readFile(unrelated, "utf8"), "other claim must remain");
});

test("a restarted formal-output prepare preserves an unjournaled same-bytes candidate replacement", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-restart-replacement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const publicationId = "57575757-5757-4757-8757-575757575757";
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const moduleUrl = pathToFileURL(path.join(
    repositoryRoot,
    "engine/scripts/lib/imagegen-output-staging.mjs",
  )).href;
  const { stdout } = await execFileAsync(process.execPath, [
    "--input-type=module",
    "-e",
    `import { prepareStagedImagegenOutputInstall } from ${JSON.stringify(moduleUrl)};
const prepared = await prepareStagedImagegenOutputInstall(${JSON.stringify({
      outputRoot,
      outputPath,
      stagedPath,
      expected,
      publicationId,
    })});
process.stdout.write(JSON.stringify({ temporaryPath: prepared.temporaryPath }));`,
  ]);
  const crashed = JSON.parse(stdout);
  const replacement = `${crashed.temporaryPath}.external`;
  await writeFile(replacement, PNG);
  await rm(crashed.temporaryPath);
  await rename(replacement, crashed.temporaryPath);

  const recovered = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });
  assert.notEqual(recovered.temporaryPath, crashed.temporaryPath);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG);
  const replayed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });
  assert.equal(replayed.temporaryPath, recovered.temporaryPath);
  await installPreparedImagegenOutput(replayed, { platform: "win32" });
  assert.deepEqual(await readFile(outputPath), PNG);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG);
  await assert.rejects(stat(replayed.candidateOwnership.containerPath), /ENOENT/u);
});

test("formal-output prepare never owner-marks a same-bytes replacement before its first identity read", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-copy-identity-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const publicationId = "67676767-6767-4767-8767-676767676767";
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  let externalPath = null;
  let externalIdentity = null;

  await assert.rejects(prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
    maybeFault: async (stage, payload) => {
      if (stage !== "after_owned_candidate_copy_before_path_identity") return;
      externalPath = payload.temporaryPath;
      const replacement = `${externalPath}.external`;
      await writeFile(replacement, PNG);
      externalIdentity = await stat(replacement, { bigint: true });
      await rm(externalPath);
      await rename(replacement, externalPath);
    },
  }), { code: "IMAGEGEN_FORMAL_OUTPUT_CONFLICT" });

  const retained = await stat(externalPath, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  const recovered = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });
  assert.notEqual(recovered.temporaryPath, externalPath);
  const replayed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });
  assert.equal(replayed.temporaryPath, recovered.temporaryPath);
  await installPreparedImagegenOutput(replayed, { platform: "win32" });
  assert.deepEqual(await readFile(outputPath), PNG);
  assert.deepEqual(await readFile(externalPath), PNG);
});

test("a restarted formal-output prepare skips a read-only same-bytes candidate replacement", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-readonly-replacement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const publicationId = "39393939-3939-4939-8939-393939393939";
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const crashed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });
  const replacement = `${crashed.temporaryPath}.external`;
  await writeFile(replacement, PNG);
  await rm(crashed.temporaryPath);
  await rename(replacement, crashed.temporaryPath);
  await chmod(crashed.temporaryPath, 0o444);
  t.after(() => chmod(crashed.temporaryPath, 0o666).catch(() => {}));

  const recovered = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });

  assert.notEqual(recovered.temporaryPath, crashed.temporaryPath);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG);
  await installPreparedImagegenOutput(recovered, { platform: "win32" });
  assert.deepEqual(await readFile(outputPath), PNG);
});

test("a verified formal publication is not blocked by unknown owner-marker contents", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-marker-contents-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId: "40404040-4040-4040-8040-404040404040",
  });
  const unknown = prepared.candidateOwnership.markerPath;

  await installPreparedImagegenOutput(prepared, {
    platform: "win32",
    maybeFault: async (stage) => {
      if (stage === "after_candidate_unlink") await writeFile(unknown, "external marker data");
    },
  });

  assert.deepEqual(await readFile(outputPath), PNG);
  assert.equal(await readFile(unknown, "utf8"), "external marker data");
  const replayed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId: "40404040-4040-4040-8040-404040404040",
  });
  assert.notEqual(replayed.existing, null);
  assert.equal(await readFile(unknown, "utf8"), "external marker data");
});

test("a verified formal publication is not failed by owner-scaffold cleanup I/O", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-scaffold-cleanup-io-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "53535353-5353-4353-8353-535353535353",
  });

  const installed = await installPreparedImagegenOutput(prepared, {
    platform: "win32",
    maybeFault: async (stage) => {
      if (stage === "before_owned_candidate_marker_retire") {
        throw Object.assign(new Error("owner scaffold cleanup unavailable"), { code: "EIO" });
      }
    },
  });

  assert.equal(installed.sha256, sha256(PNG));
  assert.deepEqual(await readFile(outputPath), PNG);
  assert.equal((await stat(prepared.candidateOwnership.markerPath)).isFile(), true);
});

test("formal publication never retires a same-name owner-marker replacement", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-marker-replacement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "41414141-4141-4141-8141-414141414141",
  });
  let replacementIdentity = null;

  await installPreparedImagegenOutput(prepared, {
    platform: "win32",
    maybeFault: async (stage) => {
      if (stage !== "before_owned_candidate_marker_retire") return;
      await rm(prepared.candidateOwnership.markerPath, { force: true });
      await writeFile(prepared.candidateOwnership.markerPath, "external marker");
      replacementIdentity = await stat(prepared.candidateOwnership.markerPath, { bigint: true });
    },
  });

  assert.ok(replacementIdentity);
  const retained = await stat(prepared.candidateOwnership.markerPath, { bigint: true });
  assert.equal(retained.dev, replacementIdentity.dev);
  assert.equal(retained.ino, replacementIdentity.ino);
  assert.deepEqual(await readFile(outputPath), PNG);
});

test("a restarted formal prepare never adopts a same-name owner-marker replacement", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-marker-restart-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const publicationId = "54545454-5454-4454-8454-545454545454";
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const crashed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });
  await rm(crashed.candidateOwnership.markerPath);
  await writeFile(crashed.candidateOwnership.markerPath, "");

  const replayed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });
  assert.notEqual(
    replayed.candidateOwnership.containerPath,
    crashed.candidateOwnership.containerPath,
  );
  assert.equal(await readFile(crashed.candidateOwnership.markerPath, "utf8"), "");
  await installPreparedImagegenOutput(replayed, { platform: "win32" });
  assert.deepEqual(await readFile(outputPath), PNG);
});

test("formal publication never retires a same-name owner-container replacement", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-container-replacement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "52525252-5252-4252-8252-525252525252",
  });
  const external = path.join(prepared.candidateOwnership.containerPath, "external.txt");

  await installPreparedImagegenOutput(prepared, {
    platform: "win32",
    maybeFault: async (stage) => {
      if (stage !== "before_owned_candidate_container_retire") return;
      await rm(prepared.candidateOwnership.containerPath, { recursive: true });
      await mkdir(prepared.candidateOwnership.containerPath);
      await writeFile(external, "external container");
    },
  });

  assert.deepEqual(await readFile(outputPath), PNG);
  assert.equal(await readFile(external, "utf8"), "external container");
  const replayed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "52525252-5252-4252-8252-525252525252",
  });
  assert.notEqual(replayed.existing, null);
  assert.equal(await readFile(external, "utf8"), "external container");
});

test("formal publication replays a crash after owner-marker retirement", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-marker-retire-crash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const publicationId = "42424242-4242-4242-8242-424242424242";
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });

  await assert.rejects(installPreparedImagegenOutput(prepared, {
    platform: "win32",
    maybeFault: async (stage) => {
      if (stage !== "before_owned_candidate_container_retire") return;
      throw Object.assign(new Error("simulated owner-scaffold retirement crash"), {
        simulateProcessCrash: true,
      });
    },
  }), (error) => error?.simulateProcessCrash === true);
  assert.deepEqual(await readFile(outputPath), PNG);

  const replayed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId,
  });
  assert.notEqual(replayed.existing, null);
  await assert.rejects(stat(prepared.candidateOwnership.containerPath), /ENOENT/u);
});

test("formal candidate preparation preserves unowned crash objects and reuses durable ownership", async (t) => {
  const stages = [
    ["after_owned_candidate_container_create", "43434343-4343-4343-8343-434343434343", false],
    ["after_owned_candidate_copy_before_identity_marker", "44444444-4444-4444-8444-444444444444", false],
    ["after_owned_candidate_marker_anchor_create", "55555555-5555-4555-8555-555555555555", false],
    ["after_owned_candidate_identity_marker", "45454545-4545-4545-8545-454545454545", true],
  ];
  for (const [crashStage, publicationId, ownedBeforeCrash] of stages) {
    await t.test(crashStage, async (child) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-create-phase-"));
      child.after(() => removeCrashFixture(root));
      const stagedPath = path.join(root, "staged.png");
      const outputRoot = path.join(root, "formal");
      const outputPath = path.join(outputRoot, "result.png");
      const expected = {
        sha256: sha256(PNG),
        size: PNG.length,
        width: 1,
        height: 1,
      };
      await mkdir(outputRoot, { recursive: true });
      await writeFile(stagedPath, PNG);
      let crashPayload = null;
      await assert.rejects(prepareStagedImagegenOutputInstall({
        outputRoot,
        outputPath,
        stagedPath,
        expected,
        publicationId,
        maybeFault: async (stage, payload) => {
          if (stage !== crashStage) return;
          crashPayload = payload;
          throw Object.assign(new Error(`simulated crash at ${crashStage}`), {
            simulateProcessCrash: true,
          });
        },
      }), (error) => error?.simulateProcessCrash === true);
      assert.ok(crashPayload);
      const crashedContainer = crashPayload.containerPath
        ?? path.dirname(crashPayload.temporaryPath ?? crashPayload.anchorPath);

      const replayed = await prepareStagedImagegenOutputInstall({
        outputRoot,
        outputPath,
        stagedPath,
        expected,
        publicationId,
      });
      assert.equal(
        replayed.candidateOwnership.containerPath === crashedContainer,
        ownedBeforeCrash,
      );
      await installPreparedImagegenOutput(replayed, { platform: "win32" });
      assert.deepEqual(await readFile(outputPath), PNG);
      if (!ownedBeforeCrash) {
        const preserved = await stat(crashedContainer);
        assert.equal(preserved.isDirectory(), true);
      }
    });
  }
});

test("formal publication replays every durable owner-scaffold retirement phase", async (t) => {
  const stages = [
    ["before_owned_candidate_marker_retire", "46464646-4646-4646-8646-464646464646"],
    ["after_owned_candidate_marker_retire", "47474747-4747-4747-8747-474747474747"],
    ["before_owned_candidate_container_retire", "48484848-4848-4848-8848-484848484848"],
    ["after_owned_candidate_container_retire", "49494949-4949-4949-8949-494949494949"],
    ["before_owned_candidate_retirement_marker_retire", "50505050-5050-4050-8050-505050505050"],
    ["after_owned_candidate_retirement_marker_retire", "51515151-5151-4151-8151-515151515151"],
  ];
  for (const [crashStage, publicationId] of stages) {
    await t.test(crashStage, async (child) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-retire-phase-"));
      child.after(() => removeCrashFixture(root));
      const stagedPath = path.join(root, "staged.png");
      const outputRoot = path.join(root, "formal");
      const outputPath = path.join(outputRoot, "result.png");
      const expected = {
        sha256: sha256(PNG),
        size: PNG.length,
        width: 1,
        height: 1,
      };
      await mkdir(outputRoot, { recursive: true });
      await writeFile(stagedPath, PNG);
      const prepared = await prepareStagedImagegenOutputInstall({
        outputRoot,
        outputPath,
        stagedPath,
        expected,
        publicationId,
      });
      await assert.rejects(installPreparedImagegenOutput(prepared, {
        platform: "win32",
        maybeFault: async (stage) => {
          if (stage !== crashStage) return;
          throw Object.assign(new Error(`simulated crash at ${crashStage}`), {
            simulateProcessCrash: true,
          });
        },
      }), (error) => error?.simulateProcessCrash === true);
      assert.deepEqual(await readFile(outputPath), PNG);

      const replayed = await prepareStagedImagegenOutputInstall({
        outputRoot,
        outputPath,
        stagedPath,
        expected,
        publicationId,
      });
      assert.notEqual(replayed.existing, null);
      const scaffolds = (await readdir(outputRoot))
        .filter((name) => name.includes(".publish-candidate-"));
      assert.deepEqual(scaffolds, []);
    });
  }
});

test("prepared formal output preserves a changed partial candidate and creates a fresh owned one", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-partial-crash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const crashed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId: "12121212-1212-4212-8212-121212121212",
  });
  await rm(crashed.temporaryPath);
  await writeFile(crashed.temporaryPath, PNG.subarray(0, 24));

  const recovered = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId: "12121212-1212-4212-8212-121212121212",
  });
  assert.notEqual(recovered.temporaryPath, crashed.temporaryPath);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG.subarray(0, 24));
  assert.deepEqual(await readFile(recovered.temporaryPath), PNG);
  await installPreparedImagegenOutput(recovered);
  assert.deepEqual(await readFile(outputPath), PNG);
});

test("prepared formal output preserves a wrong-hash candidate and creates a fresh owned one", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-wrong-candidate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const crashed = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId: "13131313-1313-4313-8313-131313131313",
  });
  await rm(crashed.temporaryPath);
  await writeFile(crashed.temporaryPath, PNG_DIFFERENT);

  const recovered = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected,
    publicationId: "13131313-1313-4313-8313-131313131313",
  });
  assert.notEqual(recovered.temporaryPath, crashed.temporaryPath);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG_DIFFERENT);
  await installPreparedImagegenOutput(recovered, { platform: "win32" });
  assert.deepEqual(await readFile(outputPath), PNG);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG_DIFFERENT);
});

test("prepared formal output fails closed with a replaced POSIX link source", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-link-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "88888888-8888-4888-8888-888888888888",
  });
  const replacement = `${prepared.temporaryPath}.replacement`;
  const replacementBytes = Buffer.alloc(PNG.length, 0x41);
  await writeFile(replacement, replacementBytes);

  await assert.rejects(
    installPreparedImagegenOutput(prepared, {
      platform: "linux",
      linkFile: async (source, target) => {
        await rm(source);
        await rename(replacement, source);
        await linkFile(source, target);
      },
    }),
    (error) => error?.reasonCode === "FORMAL_OUTPUT_HASH_CONFLICT",
  );
  assert.deepEqual(await readFile(outputPath), replacementBytes);
});

test("prepared formal output preserves a POSIX link when exact retraction is unavailable", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-source-disappears-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "23232323-2323-4323-8323-232323232323",
  });

  await assert.rejects(
    installPreparedImagegenOutput(prepared, {
      platform: "linux",
      linkFile: async (source, target) => {
        await linkFile(source, target);
        await rm(source);
      },
    }),
    (error) => error?.reasonCode === "FORMAL_OUTPUT_HASH_CONFLICT",
  );
  assert.deepEqual(await readFile(outputPath), PNG);
});

test("prepared formal output preserves a changed candidate before exact namespace install", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-candidate-replaced-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "14141414-1414-4414-8414-141414141414",
  });
  const replacementPath = `${prepared.temporaryPath}.replacement`;
  const replacementBytes = Buffer.alloc(PNG.length, 0x43);
  await writeFile(replacementPath, replacementBytes);

  await assert.rejects(
    installPreparedImagegenOutput(prepared, {
      maybeFault: async (phase) => {
        if (phase !== "after_source_identity_capture_before_namespace_install") return;
        await rm(prepared.temporaryPath);
        await rename(replacementPath, prepared.temporaryPath);
      },
    }),
    (error) => error?.reasonCode === "FORMAL_OUTPUT_HASH_CONFLICT",
  );
  assert.deepEqual(await readFile(prepared.temporaryPath), replacementBytes);
  await assert.rejects(stat(outputPath), /ENOENT/u);
});

test("prepared formal output preserves a same-bytes candidate replacement before exact install", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-final-candidate-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "30303030-3030-4030-8030-303030303030",
  });
  const replacementPath = `${prepared.temporaryPath}.replacement`;
  await writeFile(replacementPath, PNG);

  await assert.rejects(
    installPreparedImagegenOutput(prepared, {
      platform: "win32",
      maybeFault: async (phase) => {
        if (phase !== "after_source_identity_capture_before_namespace_install") return;
        await rm(prepared.temporaryPath);
        await rename(replacementPath, prepared.temporaryPath);
      },
    }),
    (error) => error?.reasonCode === "FORMAL_OUTPUT_HASH_CONFLICT",
  );
  assert.deepEqual(await readFile(prepared.temporaryPath), PNG);
  await assert.rejects(stat(outputPath), /ENOENT/u);
});

test("discarding a prepared formal output never deletes a replaced candidate path", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-discard-replaced-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "20202020-2020-4020-8020-202020202020",
  });
  const replacementPath = `${prepared.temporaryPath}.replacement`;
  const replacementBytes = Buffer.alloc(PNG.length, 0x47);
  await writeFile(replacementPath, replacementBytes);

  await assert.rejects(
    discardPreparedImagegenOutput(prepared, {
      maybeFault: async (phase) => {
        if (phase !== "before_discard_candidate_unlink") return;
        await rm(prepared.temporaryPath);
        await rename(replacementPath, prepared.temporaryPath);
      },
    }),
    (error) => error?.reasonCode === "FORMAL_OUTPUT_HASH_CONFLICT",
  );
  assert.deepEqual(await readFile(prepared.temporaryPath), replacementBytes);
});

test("prepared formal output never retracts a target path replaced after link identity capture", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-target-replaced-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "15151515-1515-4515-8515-151515151515",
  });
  const replacementPath = `${outputPath}.replacement`;
  const replacementBytes = Buffer.alloc(PNG.length, 0x44);
  await writeFile(replacementPath, replacementBytes);

  await assert.rejects(
    installPreparedImagegenOutput(prepared, {
      maybeFault: async (phase) => {
        if (phase !== "after_link_identity") return;
        await rm(outputPath);
        await rename(replacementPath, outputPath);
      },
    }),
    (error) => error?.reasonCode === "FORMAL_OUTPUT_HASH_CONFLICT",
  );
  assert.deepEqual(await readFile(outputPath), replacementBytes);
});

test("prepared formal output never retracts a same-bytes replacement after final target identity capture", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "imagegen-output-final-target-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedPath = path.join(root, "staged.png");
  const outputRoot = path.join(root, "formal");
  const outputPath = path.join(outputRoot, "result.png");
  await mkdir(outputRoot, { recursive: true });
  await writeFile(stagedPath, PNG);
  const prepared = await prepareStagedImagegenOutputInstall({
    outputRoot,
    outputPath,
    stagedPath,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "35353535-3535-4535-8535-353535353535",
  });
  const replacementPath = `${outputPath}.replacement`;
  await writeFile(replacementPath, PNG);

  await assert.rejects(installPreparedImagegenOutput(prepared, {
    platform: "win32",
    syncPublishedFile: async () => {
      throw Object.assign(new Error("target sync failed"), { code: "EIO" });
    },
    maybeFault: async (phase) => {
      if (phase !== "after_target_retract_identity_before_exact_unlink") return;
      await rm(outputPath);
      await rename(replacementPath, outputPath);
    },
  }), (error) => error?.reasonCode === "FORMAL_OUTPUT_HASH_CONFLICT");
  assert.deepEqual(await readFile(outputPath), PNG);
});

test("prepared Gallery blob reuses only the exact operation-scoped crash candidate", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  const publicationId = "99999999-9999-4999-8999-999999999999";
  const beforeCrash = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId,
  });
  const candidateParent = path.dirname(beforeCrash.candidateOwnership.containerPath);
  const unrelated = path.join(candidateParent, ".other-operation.publish.tmp");
  await writeFile(unrelated, "other operation must remain", "utf8");
  const reusedCandidateDirectorySyncs = [];

  const afterRestart = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId,
    syncCandidateDirectory: async (directory) => {
      reusedCandidateDirectorySyncs.push(directory);
    },
  });
  assert.equal(afterRestart.temporaryPath, beforeCrash.temporaryPath);
  assert.deepEqual(await readFile(afterRestart.temporaryPath), PNG);
  assert.deepEqual(reusedCandidateDirectorySyncs, [candidateParent]);

  let publicCopyAttempts = 0;
  const installed = await installPreparedGalleryBlob(afterRestart, {
    platform: "win32",
    linkFile: async () => { throw new Error("Windows publication must not use hard links"); },
    copyFile: async () => {
      publicCopyAttempts += 1;
      throw new Error("Windows blob publication must atomically install its private candidate");
    },
  });
  assert.equal(installed.snapshot.sha256, expected.sha256);
  assert.equal(publicCopyAttempts, 0);
  assert.deepEqual(await readFile(installed.absolute), PNG);
  await assert.rejects(stat(afterRestart.temporaryPath), /ENOENT/u);
  assert.equal(await readFile(unrelated, "utf8"), "other operation must remain");
});

test("a restarted Gallery blob prepare preserves an unjournaled same-bytes candidate replacement", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const publicationId = "58585858-5858-4858-8858-585858585858";
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  const pathsModuleUrl = pathToFileURL(path.join(
    repositoryRoot,
    "engine/scripts/lib/image-revision/paths.mjs",
  )).href;
  const blobModuleUrl = pathToFileURL(path.join(
    repositoryRoot,
    "engine/scripts/lib/image-revision/blob-store.mjs",
  )).href;
  const { stdout } = await execFileAsync(process.execPath, [
    "--input-type=module",
    "-e",
    `import { getImageRevisionPaths } from ${JSON.stringify(pathsModuleUrl)};
import { prepareGalleryBlob } from ${JSON.stringify(blobModuleUrl)};
const paths = getImageRevisionPaths(${JSON.stringify(project.root)});
const prepared = await prepareGalleryBlob({
  paths,
  sourcePath: ${JSON.stringify(project.outputAbsolute)},
  expected: ${JSON.stringify(expected)},
  publicationId: ${JSON.stringify(publicationId)},
});
process.stdout.write(JSON.stringify({ temporaryPath: prepared.temporaryPath }));`,
  ]);
  const crashed = JSON.parse(stdout);
  const replacement = `${crashed.temporaryPath}.external`;
  await writeFile(replacement, PNG);
  await rm(crashed.temporaryPath);
  await rename(replacement, crashed.temporaryPath);

  const recovered = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId,
  });
  assert.notEqual(recovered.temporaryPath, crashed.temporaryPath);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG);
  const replayed = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId,
  });
  assert.equal(replayed.temporaryPath, recovered.temporaryPath);
  const installed = await installPreparedGalleryBlob(replayed, { platform: "win32" });
  assert.deepEqual(await readFile(installed.absolute), PNG);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG);
  await assert.rejects(stat(replayed.candidateOwnership.containerPath), /ENOENT/u);
});

test("Gallery blob prepare never owner-marks a same-bytes replacement before its first identity read", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const publicationId = "68686868-6868-4868-8868-686868686868";
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  let externalPath = null;
  let externalIdentity = null;

  await assert.rejects(prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId,
    maybeFault: async (stage, payload) => {
      if (stage !== "after_owned_candidate_copy_before_path_identity") return;
      externalPath = payload.temporaryPath;
      const replacement = `${externalPath}.external`;
      await writeFile(replacement, PNG);
      externalIdentity = await stat(replacement, { bigint: true });
      await rm(externalPath);
      await rename(replacement, externalPath);
    },
  }), { code: "GALLERY_BLOB_INTEGRITY_CONFLICT" });

  const retained = await stat(externalPath, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  const recovered = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId,
  });
  assert.notEqual(recovered.temporaryPath, externalPath);
  const replayed = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId,
  });
  assert.equal(replayed.temporaryPath, recovered.temporaryPath);
  const installed = await installPreparedGalleryBlob(replayed, { platform: "win32" });
  assert.deepEqual(await readFile(installed.absolute), PNG);
  assert.deepEqual(await readFile(externalPath), PNG);
});

test("prepared Gallery blob preserves a changed partial candidate and creates a fresh owned one", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  const crashed = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId: "16161616-1616-4616-8616-161616161616",
  });
  await rm(crashed.temporaryPath);
  await writeFile(crashed.temporaryPath, PNG.subarray(0, 24));

  const recovered = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId: "16161616-1616-4616-8616-161616161616",
  });
  assert.notEqual(recovered.temporaryPath, crashed.temporaryPath);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG.subarray(0, 24));
  assert.deepEqual(await readFile(recovered.temporaryPath), PNG);
  const installed = await installPreparedGalleryBlob(recovered);
  assert.deepEqual(await readFile(installed.absolute), PNG);
});

test("prepared Gallery blob preserves a wrong-hash candidate and creates a fresh owned one", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  const crashed = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId: "17171717-1717-4717-8717-171717171717",
  });
  await rm(crashed.temporaryPath);
  await writeFile(crashed.temporaryPath, PNG_DIFFERENT);

  const recovered = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
    publicationId: "17171717-1717-4717-8717-171717171717",
  });
  assert.notEqual(recovered.temporaryPath, crashed.temporaryPath);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG_DIFFERENT);
  const installed = await installPreparedGalleryBlob(recovered, { platform: "win32" });
  assert.deepEqual(await readFile(installed.absolute), PNG);
  assert.deepEqual(await readFile(crashed.temporaryPath), PNG_DIFFERENT);
});

test("prepared Gallery blob fails closed with a replaced POSIX link source", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const prepared = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  });
  const replacement = `${prepared.temporaryPath}.replacement`;
  const replacementBytes = Buffer.alloc(PNG.length, 0x42);
  await writeFile(replacement, replacementBytes);

  await assert.rejects(
    installPreparedGalleryBlob(prepared, {
      platform: "linux",
      linkFile: async (source, target) => {
        await rm(source);
        await rename(replacement, source);
        await linkFile(source, target);
      },
    }),
    (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT",
  );
  assert.deepEqual(await readFile(prepared.target.absolute), replacementBytes);
});

test("prepared Gallery blob preserves a POSIX link when exact retraction is unavailable", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const prepared = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "24242424-2424-4424-8424-242424242424",
  });

  await assert.rejects(
    installPreparedGalleryBlob(prepared, {
      platform: "linux",
      linkFile: async (source, target) => {
        await linkFile(source, target);
        await rm(source);
      },
    }),
    (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT",
  );
  assert.deepEqual(await readFile(prepared.target.absolute), PNG);
});

test("prepared Gallery blob preserves a changed candidate before exact namespace install", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const prepared = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "18181818-1818-4818-8818-181818181818",
  });
  const replacementPath = `${prepared.temporaryPath}.replacement`;
  const replacementBytes = Buffer.alloc(PNG.length, 0x45);
  await writeFile(replacementPath, replacementBytes);

  await assert.rejects(
    installPreparedGalleryBlob(prepared, {
      maybeFault: async (phase) => {
        if (phase !== "after_source_identity_capture_before_namespace_install") return;
        await rm(prepared.temporaryPath);
        await rename(replacementPath, prepared.temporaryPath);
      },
    }),
    (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT",
  );
  assert.deepEqual(await readFile(prepared.temporaryPath), replacementBytes);
  await assert.rejects(stat(prepared.target.absolute), /ENOENT/u);
});

test("prepared Gallery blob preserves a same-bytes candidate replacement before exact install", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const prepared = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "29292929-2929-4929-8929-292929292929",
  });
  const replacementPath = `${prepared.temporaryPath}.replacement`;
  await writeFile(replacementPath, PNG);

  await assert.rejects(
    installPreparedGalleryBlob(prepared, {
      platform: "win32",
      maybeFault: async (phase) => {
        if (phase !== "after_source_identity_capture_before_namespace_install") return;
        await rm(prepared.temporaryPath);
        await rename(replacementPath, prepared.temporaryPath);
      },
    }),
    (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT",
  );
  assert.deepEqual(await readFile(prepared.temporaryPath), PNG);
  await assert.rejects(stat(prepared.target.absolute), /ENOENT/u);
});

test("discarding a prepared Gallery blob never deletes a replaced candidate path", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const prepared = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "21212121-2121-4121-8121-212121212121",
  });
  const replacementPath = `${prepared.temporaryPath}.replacement`;
  const replacementBytes = Buffer.alloc(PNG.length, 0x48);
  await writeFile(replacementPath, replacementBytes);

  await assert.rejects(
    discardPreparedGalleryBlob(prepared, {
      maybeFault: async (phase) => {
        if (phase !== "before_discard_candidate_unlink") return;
        await rm(prepared.temporaryPath);
        await rename(replacementPath, prepared.temporaryPath);
      },
    }),
    (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT",
  );
  assert.deepEqual(await readFile(prepared.temporaryPath), replacementBytes);
});

test("prepared Gallery blob never retracts a target path replaced after link identity capture", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const prepared = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "19191919-1919-4919-8919-191919191919",
  });
  const replacementPath = `${prepared.target.absolute}.replacement`;
  const replacementBytes = Buffer.alloc(PNG.length, 0x46);
  await writeFile(replacementPath, replacementBytes);

  await assert.rejects(
    installPreparedGalleryBlob(prepared, {
      maybeFault: async (phase) => {
        if (phase !== "after_link_identity") return;
        await rm(prepared.target.absolute);
        await rename(replacementPath, prepared.target.absolute);
      },
    }),
    (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT",
  );
  assert.deepEqual(await readFile(prepared.target.absolute), replacementBytes);
});

test("prepared Gallery blob never retracts a same-bytes replacement after final target identity capture", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const prepared = await prepareGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected: {
      sha256: sha256(PNG),
      size: PNG.length,
      width: 1,
      height: 1,
    },
    publicationId: "36363636-3636-4636-8636-363636363636",
  });
  const replacementPath = `${prepared.target.absolute}.replacement`;
  await writeFile(replacementPath, PNG);

  await assert.rejects(installPreparedGalleryBlob(prepared, {
    platform: "win32",
    syncPublishedFile: async () => {
      throw Object.assign(new Error("target sync failed"), { code: "EIO" });
    },
    maybeFault: async (phase) => {
      if (phase !== "after_target_retract_identity_before_exact_unlink") return;
      await rm(prepared.target.absolute);
      await rename(replacementPath, prepared.target.absolute);
    },
  }), (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT");
  assert.deepEqual(await readFile(prepared.target.absolute), PNG);
});

test("prepared Gallery blob replays every namespace-to-candidate-retire crash window", async (t) => {
  const crashWindows = [
    ["after_namespace_install_before_target_identity_capture", "31313131-3131-4131-8131-313131313131"],
    ["after_target_identity_capture_before_source_validation", "32323232-3232-4232-8232-323232323232"],
    ["after_link_identity", "33333333-3333-4333-8333-333333333333"],
    ["after_candidate_unlink", "34343434-3434-4434-8434-343434343434"],
  ];

  for (const [crashStage, publicationId] of crashWindows) {
    await t.test(crashStage, async (child) => {
      const project = await makeProject();
      child.after(() => rm(project.root, { recursive: true, force: true }));
      await writeFile(project.outputAbsolute, PNG);
      const paths = getImageRevisionPaths(project.root);
      const expected = {
        sha256: sha256(PNG),
        size: PNG.length,
        width: 1,
        height: 1,
      };
      const prepared = await prepareGalleryBlob({
        paths,
        sourcePath: project.outputAbsolute,
        expected,
        publicationId,
      });
      const candidatePath = prepared.temporaryPath;

      await assert.rejects(installPreparedGalleryBlob(prepared, {
        platform: "win32",
        maybeFault: async (stage) => {
          if (stage !== crashStage) return;
          const crash = new Error(`simulated crash at ${crashStage}`);
          crash.simulateProcessCrash = true;
          throw crash;
        },
      }), (error) => error?.simulateProcessCrash === true);

      const recovered = await prepareGalleryBlob({
        paths,
        sourcePath: project.outputAbsolute,
        expected,
        publicationId,
      });
      const installed = await installPreparedGalleryBlob(recovered, { platform: "win32" });
      assert.equal(installed.snapshot.sha256, expected.sha256);
      assert.deepEqual(await readFile(prepared.target.absolute), PNG);
      await assert.rejects(stat(candidatePath), /ENOENT/u);
    });
  }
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

test("existing Gallery blob preparation rejects replacement after hashing", async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await writeFile(project.outputAbsolute, PNG);
  const paths = getImageRevisionPaths(project.root);
  const expected = {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1,
  };
  const installed = await installGalleryBlob({
    paths,
    sourcePath: project.outputAbsolute,
    expected,
  });
  let replacementRan = false;

  await assert.rejects(
    prepareGalleryBlob({
      paths,
      sourcePath: project.outputAbsolute,
      expected,
      publicationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      maybeFault: async (phase) => {
        if (phase !== "after_existing_blob_hash") return;
        replacementRan = true;
        await writeFile(installed.absolute, PNG_DIFFERENT);
      },
    }),
    (error) => error?.reasonCode === "GALLERY_RECEIPT_CONFLICT",
  );
  assert.equal(replacementRan, true);
  assert.deepEqual(await readFile(installed.absolute), PNG_DIFFERENT);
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
