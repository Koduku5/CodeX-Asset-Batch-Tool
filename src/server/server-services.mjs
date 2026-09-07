import { lstat, realpath } from 'node:fs/promises';
import { createSeriesProductionService } from './series-production-service.mjs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  compileLegacyDefinition,
  loadPromptCatalog,
  makeCatalogFingerprint,
  resolvePromptTemplate,
  validatePromptCatalog
} from '../../engine/scripts/lib/prompt_catalog.mjs';
import { recoverPendingTransaction } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { createBuiltinBatchService } from './builtin-batch-service.mjs';
import { createAssetTableQueueService } from './asset-table-queue-service.mjs';
import { createBuiltinGenerationSupervisor } from './builtin-generation-supervisor.mjs';
import { createCodexAppServerManager } from './codex-app-server-manager.mjs';
import { createCodexImagegenHandoffService } from './codex-imagegen-handoff.mjs';
import { createCodexProjectWorkspaceMaterializer } from './codex-project-workspace.mjs';
import { createCodexRuntimeConfigStore } from './codex-runtime-config.mjs';
import { createCodexRuntimeActivityOracle } from './codex-runtime-activity-oracle.mjs';
import { createUnavailableCodexAppServerStatusService } from './codex-app-server-status.mjs';
import { createExternalAssetRegistrationService } from './external-asset-registration-service.mjs';
import { createExternalAssetWorkbookParser } from './external-asset-workbook-parser.mjs';
import { createPendingAssetService } from './pending-asset-service.mjs';
import { createGalleryRevisionHandoffService } from './gallery-revision-handoff.mjs';
import { createGalleryImagegenPoolConfigStore } from './gallery-imagegen-pool-config-store.mjs';
import { createGalleryPromptRedrawPreparer } from './gallery-prompt-redraw-preparer.mjs';
import { createGalleryRevisionReferenceStore } from './gallery-revision-reference-store.mjs';
import { createGalleryRevisionService } from './gallery-revision-service.mjs';
import { createGalleryRevisionSupervisor } from './gallery-revision-supervisor.mjs';
import { createGalleryService } from './gallery-service.mjs';
import { createGalleryImportService } from './gallery-import-service.mjs';
import { createManagedCodexWorkspace } from './managed-codex-workspace.mjs';
import {
  createManagedCodexThreadStartCoordinator,
  createUnsupportedThreadPinAdapter,
  isManagedCodexThreadStartCoordinator
} from './managed-codex-thread-lifecycle.mjs';
import { createPipelineTaskRunner } from './pipeline-task-runner.mjs';
import {
  createImagegenProductionServiceComposition,
  resolveImagegenProductionEnabled
} from './imagegen-production-service-composition.mjs';
import {
  createImagegenProductionProjectIntegrityGate
} from './imagegen-production-project-integrity-gate.mjs';
import { createImagegenProductionRuntimeBridge } from './imagegen-production-runtime-bridge.mjs';
import { createProjectExecutionCoordinator } from './project-execution-coordinator.mjs';
import { createProjectRootIndex, ProjectRootIndexError } from './project-root-index.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { assertCurrentProjectLayoutV4 } from './project-storage/current-project-layout.mjs';
import { createPromptRegistryService } from './prompt-registry-service.mjs';
import { createPromptPresetStateStore } from './prompt-preset-state-store.mjs';
import {
  createPromptBranchAppServerClassificationService,
  createUnavailablePromptBranchAppServerClassificationService,
  PromptBranchAppServerClassificationServiceError
} from './prompt-branch-classification/app-server-service.mjs';
import { createPromptBranchAppServerRunner } from './prompt-branch-classification/app-server-runner.mjs';
import {
  createPromptBranchClassificationAttemptStore
} from './prompt-branch-classification/attempt-store.mjs';
import { createReferenceImageStore } from './reference-image-store.mjs';
import { createSoftwareWorkspace } from './software-workspace.mjs';
import { createProjectReaderResolver, createScreenplayServerServices, createServerReadyGate } from './server-service-foundation.mjs';
import { createStageTimingService } from './stage-timing-service.mjs';

const serverRoot = fileURLToPath(new URL('.', import.meta.url));
const applicationRoot = resolve(serverRoot, '../..');
const builtRendererRoot = resolve(applicationRoot, 'dist/renderer');
const defaultEngineRoot = resolve(applicationRoot, 'engine');
const defaultSkillsRoot = resolve(applicationRoot, 'skills');
const defaultSoftwareRoot = resolve(applicationRoot, '.local');

const requireStatusContract = (service) => {
  if (!service
    || typeof service.getStatus !== 'function'
    || typeof service.startLogin !== 'function') {
    throw new TypeError('codexStatusService must expose getStatus and startLogin');
  }
  return service;
};

const requireManagedCodexWorkspaceContract = (service) => {
  if (service === null) return null;
  if (!service
    || typeof service.prepare !== 'function'
    || typeof service.workspaceRoot !== 'string'
    || !isAbsolute(service.workspaceRoot)) {
    throw new TypeError('managedCodexWorkspace must expose an absolute workspaceRoot and prepare');
  }
  return service;
};

export const createBuiltinGenerationMutationAdmissions = ({
  builtinGenerationSupervisor,
  taskRunner
}) => {
  if (!builtinGenerationSupervisor
    || typeof builtinGenerationSupervisor.withExternalAssetRegistrationAdmission !== 'function'
    || typeof builtinGenerationSupervisor.withProjectDeletionAdmission !== 'function'
    || !taskRunner
    || typeof taskRunner.withExternalAssetRegistration !== 'function'
    || typeof taskRunner.withProjectDeletion !== 'function') {
    throw new TypeError('builtin generation mutation admission dependencies are required');
  }
  return Object.freeze({
    withExternalAssetRegistration: (projectId, operation) => (
      builtinGenerationSupervisor.withExternalAssetRegistrationAdmission(
        projectId,
        () => taskRunner.withExternalAssetRegistration(projectId, operation)
      )
    ),
    withProjectDeletion: (projectId, operation) => (
      builtinGenerationSupervisor.withProjectDeletionAdmission(
        projectId,
        () => taskRunner.withProjectDeletion(projectId, operation)
      )
    )
  });
};

const resolveExistingCacheDirectory = async (projectRoot, declaredCacheDir, offset) => {
  let cursor = projectRoot;
  for (const segment of offset.split(sep)) {
    cursor = resolve(cursor, segment);
    let info;
    try {
      info = await lstat(cursor);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('project cache path contains an unsafe component');
    }
    const canonical = await realpath(cursor);
    const samePath = process.platform === 'win32'
      ? canonical.toLowerCase() === cursor.toLowerCase()
      : canonical === cursor;
    if (!samePath) throw new Error('project cache path contains a link or reparse point');
  }
  return realpath(declaredCacheDir);
};

export const recoverIsolatedProjectTransactions = async ({
  projectIndex,
  recoverTransaction = recoverPendingTransaction,
  resolveProjectCache = resolveProjectScreenplayRoot
}) => {
  const projects = await projectIndex.scanResolvedProjects();
  for (const project of projects) {
    if (project.metadata.storageMode !== 'isolated-project'
      || project.metadata.availability !== 'available') continue;
    if (!await projectIndex.verifyProjectResolution(project)) {
      throw new ProjectRootIndexError(
        503,
        'PROJECT_TRANSACTION_RECOVERY_UNAVAILABLE',
        '项目在事务恢复前发生变化'
      );
    }
    try {
      const projectRoot = await realpath(project.rootPath);
      const declaredCacheDir = resolve(await resolveProjectCache(projectRoot));
      const declaredOffset = relative(projectRoot, declaredCacheDir);
      if (declaredOffset === ''
        || declaredOffset === '..'
        || declaredOffset.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
        || isAbsolute(declaredOffset)) {
        throw new Error('project cache directory escapes the project root');
      }
      const cacheDir = await resolveExistingCacheDirectory(
        projectRoot,
        declaredCacheDir,
        declaredOffset
      );
      if (cacheDir === null) continue;
      const offset = relative(projectRoot, cacheDir);
      if (offset === ''
        || offset === '..'
        || offset.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
        || isAbsolute(offset)) {
        throw new Error('project cache directory escapes the project root');
      }
      await recoverTransaction(cacheDir);
    } catch (error) {
      throw new ProjectRootIndexError(
        503,
        'PROJECT_TRANSACTION_RECOVERY_UNAVAILABLE',
        '项目事务暂时无法安全恢复'
      );
    }
  }
};

export const createServerServices = (options = {}) => {
  const resolvedStaticDirectory = resolve(
    options.staticDirectory
      ?? process.env.KA_PROMPT_STUDIO_STATIC_ROOT
      ?? builtRendererRoot
  );
  const softwareMode = options.softwareMode ?? !Object.hasOwn(options, 'installationRoot');
  const resolvedEngineRoot = resolve(options.engineRoot ?? options.packageRoot ?? defaultEngineRoot);
  const resolvedSkillsRoot = resolve(
    options.skillsRoot
      ?? (options.runtimeRoot ? resolve(options.runtimeRoot, 'skills') : defaultSkillsRoot)
  );
  const resolvedSoftwareRoot = resolve(options.softwareRoot ?? defaultSoftwareRoot);
  const managedCodexWorkspace = requireManagedCodexWorkspaceContract(options.managedCodexWorkspace ?? (
    options.desktopMode === true && options.managedCodexApplicationStateRoot
      ? createManagedCodexWorkspace({
        applicationStateRoot: options.managedCodexApplicationStateRoot
      })
      : null
  ));
  const managedCodexThreadStartCoordinator = managedCodexWorkspace
    ? (options.managedCodexThreadStartCoordinator
      ?? createManagedCodexThreadStartCoordinator())
    : null;
  if (!managedCodexWorkspace && options.managedCodexThreadStartCoordinator !== undefined) {
    throw new TypeError('managedCodexThreadStartCoordinator requires managedCodexWorkspace');
  }
  if (managedCodexThreadStartCoordinator
    && !isManagedCodexThreadStartCoordinator(managedCodexThreadStartCoordinator)) {
    throw new TypeError('managedCodexThreadStartCoordinator has an invalid contract');
  }
  const softwareWorkspace = softwareMode
    ? createSoftwareWorkspace({ softwareRoot: resolvedSoftwareRoot, engineRoot: resolvedEngineRoot })
    : null;
  const imagegenProductionEnabled = resolveImagegenProductionEnabled({
    configured: options.imagegenProductionEnabled,
    softwareWorkspace,
    desktopMode: options.desktopMode,
    managedCodexApplicationStateRoot: options.managedCodexApplicationStateRoot,
    managedCodexWorkspace,
    managedCodexThreadStartCoordinator
  });
  const resolvedInstallationRoot = softwareWorkspace
    ? softwareWorkspace.paths.workspaceRoot
    : resolve(options.installationRoot ?? resolvedEngineRoot);
  const projectIndex = createProjectRootIndex(resolvedInstallationRoot, { includeLegacy: !softwareWorkspace });
  const recoverTransaction = options.recoverPendingTransaction ?? recoverPendingTransaction;
  const ensureReady = createServerReadyGate({
    softwareWorkspace,
    projectIndex,
    recoverTransactions: ({ projectIndex: index }) => (
      recoverIsolatedProjectTransactions({ projectIndex: index, recoverTransaction })
    )
  });
  const resolveProjectRecord = async (projectId) => projectIndex.resolveProject(projectId);
  const resolveProjectRoot = async (projectId) => (await resolveProjectRecord(projectId)).rootPath;
  const projectExecutionCoordinator = softwareWorkspace ? createProjectExecutionCoordinator({
    resolveProjectRoot,
    recoverTransaction
  }) : null;
  const { legacyReader: legacyWorkbenchReader, getProjectReader } = createProjectReaderResolver(resolvedInstallationRoot);
  const codexRuntimeConfigStore = options.codexRuntimeConfigStore
    ?? createCodexRuntimeConfigStore({ softwareRoot: resolvedSoftwareRoot });
  let codexAppServerManager = null;
  const { screenplayCodexTurnPorts, screenplayPipelineSupervisor, screenplayPipelineDeliveryService } =
    createScreenplayServerServices({
    softwareWorkspace, options, codexRuntimeConfigStore, serverRoot,
    getCodexAppServerManager: () => codexAppServerManager,
    projectExecutionCoordinator
  });
  const taskRunner = softwareWorkspace ? createPipelineTaskRunner({
    resolveProjectRoot,
    materializeProjectRuntime: async ({ projectId }) => softwareWorkspace.materializeProjectRuntime(projectId),
    softwareSkillsRegistryPath: resolve(resolvedSkillsRoot, 'registry.json'),
    releaseProjectExecution: projectExecutionCoordinator.release,
    renewProjectExecution: projectExecutionCoordinator.renew,
    withProjectExecution: projectExecutionCoordinator.withProjectExecution,
    withProjectDeletionExecution: projectExecutionCoordinator.withProjectDeletion,
    withApiBatchExecution: projectExecutionCoordinator.withApiBatchExecution,
    withExternalAssetRegistrationExecution: projectExecutionCoordinator.withExternalAssetRegistrationAdmission,
    ...(codexRuntimeConfigStore ? { readRuntimeConfig: codexRuntimeConfigStore.get } : {})
  }) : null;
  const appServerEnvironment = options.environment ?? process.env;
  let imagegenProductionCoordinator = null;
  const imagegenProjectIntegrityGate = imagegenProductionEnabled
    ? createImagegenProductionProjectIntegrityGate({
        storeFile: join(
          options.managedCodexApplicationStateRoot,
          'imagegen-project-integrity-gates.v1.json'
        ),
        closeProjectAdmission: async ({ projectId, fullFence }) => {
          if (imagegenProductionCoordinator === null) {
            const error = new Error('production coordinator is not ready to close project admission');
            error.code = 'IMAGEGEN_PRODUCTION_RUNTIME_UNAVAILABLE';
            throw error;
          }
          return imagegenProductionCoordinator.setProjectAdmission({
            projectId,
            state: 'project_integrity_blocked',
            operationId: `integrity-block:${fullFence.claimId}:${fullFence.fenceEpoch}`,
            expectedAccountIdentityHash: fullFence.accountIdentityHash,
            expectedRuntimeGeneration: fullFence.runtimeGeneration
          });
        },
        openProjectAdmission: async ({ projectId, fullFence }) => {
          if (imagegenProductionCoordinator === null) {
            const error = new Error('production coordinator is not ready to reopen project admission');
            error.code = 'IMAGEGEN_PRODUCTION_RUNTIME_UNAVAILABLE';
            throw error;
          }
          return imagegenProductionCoordinator.setProjectAdmission({
            projectId,
            state: 'open',
            operationId: `integrity-open:${fullFence.claimId}:${fullFence.fenceEpoch}`,
            expectedAccountIdentityHash: fullFence.accountIdentityHash,
            deferActivation: true
          });
        },
        activateProjectAdmission: async ({ projectId, fullFence }) => {
          if (imagegenProductionCoordinator === null) {
            const error = new Error('production coordinator is not ready to activate project admission');
            error.code = 'IMAGEGEN_PRODUCTION_RUNTIME_UNAVAILABLE';
            throw error;
          }
          return imagegenProductionCoordinator.setProjectAdmission({
            projectId,
            state: 'open',
            operationId: `integrity-activate:${fullFence.claimId}:${fullFence.fenceEpoch}`,
            expectedAccountIdentityHash: fullFence.accountIdentityHash
          });
        }
      })
    : null;
  const imagegenProductionRuntimeBridge = imagegenProductionEnabled
    ? createImagegenProductionRuntimeBridge({
        projectIntegrityGate: imagegenProjectIntegrityGate
      })
    : null;
  const projectRuntimeActivityOracle = options.codexRuntimeActivityOracle ?? (
    projectExecutionCoordinator
      ? createCodexRuntimeActivityOracle({ projectIndex, projectExecutionCoordinator })
      : async () => false
  );
  const productionRuntimeActivityOracle = async () => (
    imagegenProductionCoordinator?.hasActivity() === true
      || await projectRuntimeActivityOracle()
  );
  codexAppServerManager = options.codexAppServerManager ?? (
    options.desktopMode === true && !options.codexStatusService
      ? createCodexAppServerManager({
        softwareRoot: resolvedSoftwareRoot,
        environment: appServerEnvironment,
        candidateManifestBase64: appServerEnvironment.KA_CODEX_DESKTOP_DISCOVERY_B64 ?? null,
        activityOracle: productionRuntimeActivityOracle
      })
      : null
  );
  const baseCodexStatusService = requireStatusContract(
    options.codexStatusService
      ?? codexAppServerManager
      ?? createUnavailableCodexAppServerStatusService()
  );
  const codexStatusService = baseCodexStatusService;
  let catalogPromise = null;
  const getCatalog = async () => {
    await ensureReady();
    if (catalogPromise === null) {
      const catalogLocation = softwareWorkspace
        ? resolve(softwareWorkspace.paths.sharedAssetsRoot, '图片生成', 'prompts', 'catalog.json')
        : undefined;
      catalogPromise = (catalogLocation ? loadPromptCatalog(catalogLocation) : loadPromptCatalog())
        .catch((error) => {
          catalogPromise = null;
          throw error;
        });
    }
    return catalogPromise;
  };
  const invalidateCatalog = () => { catalogPromise = null; };
  let pipelineRuntimePromise = null;
  const getPipelineRuntime = async () => {
    if (pipelineRuntimePromise === null) {
      const runtimeLocation = resolve(resolvedEngineRoot, 'scripts', 'lib', 'pipeline_runtime.mjs');
      pipelineRuntimePromise = import(pathToFileURL(runtimeLocation).href);
    }
    return pipelineRuntimePromise;
  };
  const materializeProjectRuntime = async ({ projectId }) => softwareWorkspace.materializeProjectRuntime(projectId);
  const referenceStore = softwareWorkspace ? createReferenceImageStore({
    resolveProjectRoot,
    materializeProjectRuntime
  }) : null;
  const builtinBatchService = softwareWorkspace ? createBuiltinBatchService({
    resolveProjectRoot,
    materializeProjectRuntime,
    referenceStore,
    getCatalog,
    getPipelineRuntime,
    makeCatalogFingerprint,
    resolvePromptTemplate,
    compileLegacyDefinition
  }) : null;
  let promptBranchAppServerClassificationService = null;
  if (softwareWorkspace) {
    promptBranchAppServerClassificationService =
      options.promptBranchAppServerClassificationService ?? null;
    if (promptBranchAppServerClassificationService === null
      && options.desktopMode === true
      && codexAppServerManager
      && managedCodexWorkspace
      && managedCodexThreadStartCoordinator
      && typeof options.managedCodexApplicationStateRoot === 'string') {
      if (typeof codexAppServerManager.withClientAdmission !== 'function') {
        throw new TypeError('production classification requires App Server client admission');
      }
      const attemptStore = createPromptBranchClassificationAttemptStore({
        stateFile: join(
          options.managedCodexApplicationStateRoot,
          'prompt-branch-classification-attempts.v1.json'
        )
      });
      let attemptStoreReady = null;
      let startupActiveAttemptCount = null;
      let startupAttemptRecovery = null;
      const ensureAttemptStore = () => {
        if (attemptStoreReady === null) {
          attemptStoreReady = attemptStore.initialize()
            .then((snapshot) => {
              startupActiveAttemptCount ??= snapshot.activeClaimIds.length;
              return snapshot;
            })
            .catch((error) => {
              attemptStoreReady = null;
              throw error;
            });
        }
        return attemptStoreReady;
      };
      const assertNoStartupAttempts = () => {
        if (startupActiveAttemptCount === 0) return;
        const error = new PromptBranchAppServerClassificationServiceError(
          'CODEX_CLASSIFICATION_RECOVERY_REQUIRED',
          '检测到上次进程遗留的活动分类 attempt；恢复完成前禁止创建新 claim'
        );
        error.protectedRecovery = true;
        throw error;
      };
      const recoverInterruptedStartupAttempts = async () => {
        await ensureAttemptStore();
        if (startupActiveAttemptCount === 0) return;
        if (startupAttemptRecovery === null) {
          startupAttemptRecovery = (async () => {
            const snapshot = await attemptStore.readSnapshot();
            const activeClaims = new Set(snapshot.activeClaimIds);
            const recoverable = snapshot.attempts.filter((attempt) => (
              activeClaims.has(attempt.identity.claimId)
              && attempt.settlement === null
              && attempt.turnOutcome === 'started'
              && typeof attempt.threadId === 'string'
              && typeof attempt.turnId === 'string'
            ));
            if (recoverable.length === 0) return;
            await codexAppServerManager.withClientAdmission(async (client) => {
              if (!client || typeof client.readThread !== 'function') return;
              for (const attempt of recoverable) {
                const response = await client.readThread(attempt.threadId, { includeTurns: true });
                const thread = response?.thread;
                if (!thread || thread.id !== attempt.threadId || !Array.isArray(thread.turns)) continue;
                const exactTurns = thread.turns.filter(({ id }) => id === attempt.turnId);
                if (exactTurns.length !== 1
                  || !['failed', 'interrupted'].includes(exactTurns[0].status)) continue;
                const terminalError = new PromptBranchAppServerClassificationServiceError(
                  'CODEX_CLASSIFICATION_TURN_TERMINATED_DURING_RESTART',
                  `分类 turn 已在应用重启期间进入 ${exactTurns[0].status} 终态`
                );
                await attemptStore.settleAttempt(Object.freeze({
                  attemptIdentity: attempt.identity,
                  outcome: 'classification_failed',
                  threadId: attempt.threadId,
                  turnId: attempt.turnId,
                  unit: Object.freeze({
                    kind: attempt.identity.unitKind,
                    key: attempt.identity.unitKey
                  }),
                  retryIndex: attempt.identity.retryIndex,
                  businessCommitted: false,
                  error: terminalError
                }));
              }
            });
            const recovered = await attemptStore.readSnapshot();
            startupActiveAttemptCount = recovered.activeClaimIds.length;
          })().finally(() => {
            startupAttemptRecovery = null;
          });
        }
        await startupAttemptRecovery;
        assertNoStartupAttempts();
      };
      const useAttemptStore = (method) => async (...args) => {
        await ensureAttemptStore();
        assertNoStartupAttempts();
        return attemptStore[method](...args);
      };
      const appServerRunner = createPromptBranchAppServerRunner({
        withClientAdmission: codexAppServerManager.withClientAdmission,
        managedCwd: managedCodexWorkspace.workspaceRoot,
        managedWorkspace: managedCodexWorkspace,
        threadStartCoordinator: managedCodexThreadStartCoordinator,
        pinAdapter: createUnsupportedThreadPinAdapter(),
        attemptIdentityFactory: useAttemptStore('attemptIdentityFactory'),
        attemptLedgerFactory: useAttemptStore('attemptLedgerFactory'),
        settleAttempt: useAttemptStore('settleAttempt')
      });
      promptBranchAppServerClassificationService = createPromptBranchAppServerClassificationService({
        assertAppServerAvailable: async () => {
          await managedCodexWorkspace.prepare();
          await recoverInterruptedStartupAttempts();
          return codexAppServerManager.withClientAdmission(async () => true);
        },
        resolveProjectRecord,
        materializeProjectRuntime,
        appServerRunner,
        resolveClassificationScope: builtinBatchService.prepareClassificationScope
      });
    }
    promptBranchAppServerClassificationService ??=
      createUnavailablePromptBranchAppServerClassificationService();
  }
  if (promptBranchAppServerClassificationService !== null
    && (typeof promptBranchAppServerClassificationService.assertAvailable !== 'function'
      || typeof promptBranchAppServerClassificationService.run !== 'function')) {
    throw new TypeError('promptBranchAppServerClassificationService has an invalid contract');
  }
  const promptRegistryService = softwareWorkspace ? createPromptRegistryService({
    sharedAssetsRoot: softwareWorkspace.paths.sharedAssetsRoot,
    getCatalog,
    invalidateCatalog,
    makeCatalogFingerprint,
    validatePromptCatalog
  }) : null;
  const imagegenHandoffService = softwareWorkspace ? createCodexImagegenHandoffService({
    resolveProjectRoot: resolveProjectRecord,
    beginProjectExecution: projectExecutionCoordinator.beginBuiltinImagegen,
    releaseProjectExecution: projectExecutionCoordinator.release,
    withProjectExecution: projectExecutionCoordinator.withProjectExecution,
    softwareScriptsRoot: resolve(resolvedEngineRoot, 'scripts'),
    softwareSkillsRoot: resolvedSkillsRoot,
    prepareOrchestratorWorkspace: createCodexProjectWorkspaceMaterializer({
      softwareSkillsRoot: resolvedSkillsRoot
    })
  }) : null;
  const builtinGenerationSupervisor = softwareWorkspace ? createBuiltinGenerationSupervisor({
    prepareGeneration: (projectId) => seriesProductionService.prepareGeneration(projectId),
    resolveProjectRoot: resolveProjectRecord,
    scanProjects: projectIndex.scanResolvedProjects,
    builtinBatchService,
    imagegenHandoffService,
    classificationService: promptBranchAppServerClassificationService,
    recoveryPort: imagegenProductionRuntimeBridge?.recoveryPort ?? null,
    resolveGenerationControl: imagegenProductionRuntimeBridge?.resolveGenerationControl ?? null,
    projectIntegrityGate: imagegenProjectIntegrityGate,
    quarantineActionResolver: options.quarantineActionResolver
      ?? imagegenProductionRuntimeBridge?.quarantineActionResolver,
    taskRunner,
    acquirePipelineTask: projectExecutionCoordinator.acquirePipelineTask,
    releaseProjectExecution: projectExecutionCoordinator.release,
    productionCoordinatorEnabled: imagegenProductionEnabled
  }) : null;
  const builtinGenerationMutationAdmissions = softwareWorkspace
    ? createBuiltinGenerationMutationAdmissions({ builtinGenerationSupervisor, taskRunner })
    : null;
  const galleryService = softwareWorkspace ? createGalleryService({
    resolveProjectRoot,
    migrateProjectLayout: assertCurrentProjectLayoutV4
  }) : null;
  const galleryRevisionReferenceStore = softwareWorkspace ? createGalleryRevisionReferenceStore({
    resolveProjectRoot,
    materializeProjectRuntime,
    migrateProjectLayout: assertCurrentProjectLayoutV4
  }) : null;
  const galleryImportService = softwareWorkspace ? createGalleryImportService({
    resolveProjectRoot,
    materializeProjectRuntime,
    galleryService,
    withGalleryMutationAdmission: projectExecutionCoordinator.withGalleryMutationAdmission
  }) : null;
  const galleryImagegenPoolConfigStore = softwareWorkspace ? createGalleryImagegenPoolConfigStore({
    resolveProjectRoot,
    defaultConcurrency: options.galleryConcurrency ?? 3,
    migrateProjectLayout: assertCurrentProjectLayoutV4
  }) : null;
  const galleryRevisionSupervisor = softwareWorkspace ? createGalleryRevisionSupervisor({
    resolveProjectRoot,
    scanProjects: projectIndex.scanResolvedProjects,
    withGalleryAdmission: async (projectId, lane, operation) => {
      if (taskRunner.hasActiveTask(projectId)) {
        const error = new Error('该项目已有流水线任务正在运行');
        error.code = 'PROJECT_TASK_BUSY';
        throw error;
      }
      return projectExecutionCoordinator.withGalleryImagegenAdmission(projectId, lane, operation);
    },
    hasActiveTask: async (projectId) => taskRunner.hasActiveTask(projectId),
    canDispatchGallery: async (projectId, lane) => !taskRunner.hasActiveTask(projectId)
      && await projectExecutionCoordinator.canDispatchGalleryImagegen(projectId, lane),
    galleryConcurrency: options.galleryConcurrency ?? 3,
    getGalleryConcurrency: galleryImagegenPoolConfigStore.getConfiguredConcurrency,
    migrateProjectLayout: assertCurrentProjectLayoutV4,
    recoveryPort: imagegenProductionRuntimeBridge?.galleryRecoveryPort ?? null,
    recoveryAdapter: imagegenProductionRuntimeBridge?.galleryRecoveryAdapter ?? null,
    productionCoordinatorEnabled: imagegenProductionEnabled
  }) : null;
  const galleryRevisionService = softwareWorkspace ? createGalleryRevisionService({
    galleryService,
    galleryImportService,
    revisionReferenceStore: galleryRevisionReferenceStore,
    resolveProjectRoot,
    materializeProjectRuntime,
    supervisor: galleryRevisionSupervisor,
    preparePromptRedraw: createGalleryPromptRedrawPreparer(),
    withCreationAdmission: builtinGenerationSupervisor.withGalleryCreationAdmission,
    galleryConcurrency: options.galleryConcurrency ?? 3,
    getGalleryConcurrency: galleryImagegenPoolConfigStore.getConfiguredConcurrency,
    productionCoordinatorEnabled: imagegenProductionEnabled
  }) : null;
  const galleryRevisionHandoffService = softwareWorkspace ? createGalleryRevisionHandoffService({
    resolveNativeWorkerContext: imagegenHandoffService.resolveNativeWorkerContext,
    beginDispatch: galleryRevisionSupervisor.beginDispatch,
    galleryConcurrency: options.galleryConcurrency ?? 3
  }) : null;
  const seriesProductionService = softwareWorkspace ? createSeriesProductionService({
    workspace: softwareWorkspace, galleryService, galleryRevisionService,
    withIdle: taskRunner.withProjectIdle, runDefaults: screenplayCodexTurnPorts.runMergeTurn
  }) : null;
  const pendingAssetService = softwareWorkspace ? createPendingAssetService({
    resolveProjectRoot,
    materializeProjectRuntime,
    withProjectIdle: taskRunner.withProjectIdle
  }) : null;
  const externalAssetWorkbookParser = softwareWorkspace
    ? options.externalAssetWorkbookParser ?? createExternalAssetWorkbookParser()
    : null;
  const externalAssetRegistrationService = softwareWorkspace ? createExternalAssetRegistrationService({
    resolveProjectRoot,
    materializeProjectRuntime,
    parseWorkbook: externalAssetWorkbookParser.parseWorkbook
  }) : null;
  const assetTableQueueService = softwareWorkspace
    ? options.assetTableQueueService ?? createAssetTableQueueService({
        resolveProjectRoot,
        materializeProjectRuntime,
        parseWorkbook: externalAssetWorkbookParser.parseWorkbook
      })
    : null;
  const stageTimingService = softwareWorkspace ? createStageTimingService({ resolveProjectRoot }) : null;
  const promptPresetStateStore = softwareWorkspace && options.desktopMode === true
    ? createPromptPresetStateStore({ softwareRoot: resolvedSoftwareRoot })
    : null;

  const productionComposition = createImagegenProductionServiceComposition({
    enabled: imagegenProductionEnabled,
    codexAppServerManager,
    managedCodexApplicationStateRoot: options.managedCodexApplicationStateRoot,
    managedCodexWorkspace,
    managedCodexThreadStartCoordinator,
    builtinGenerationSupervisor,
    galleryRevisionSupervisor,
    resolveProjectRecord,
    releaseProjectExecution: projectExecutionCoordinator?.release,
    renewProjectExecution: projectExecutionCoordinator?.renewBuiltinImagegen,
    projectIntegrityGate: imagegenProjectIntegrityGate,
    runtimeBridge: imagegenProductionRuntimeBridge,
    productionOptions: options
  });
  const imagegenProductionLanePorts = productionComposition.lanePorts;
  imagegenProductionCoordinator = productionComposition.coordinator;

  return Object.freeze({
    installationRoot: resolvedInstallationRoot,
    engineRoot: resolvedEngineRoot,
    skillsRoot: resolvedSkillsRoot,
    staticDirectory: resolvedStaticDirectory,
    softwareWorkspace,
    seriesProductionService,
    projectIndex,
    projectExecutionCoordinator,
    taskRunner,
    codexRuntimeConfigStore,
    screenplayCodexTurnPorts,
    screenplayPipelineSupervisor,
    screenplayPipelineDeliveryService,
    codexAppServerManager,
    managedCodexWorkspace,
    managedCodexThreadStartCoordinator,
    imagegenProductionEnabled,
    imagegenProductionLanePorts,
    imagegenProductionCoordinator,
    imagegenProjectIntegrityGate,
    imagegenProductionRuntime: productionComposition.runtime,
    codexStatusService,
    referenceStore,
    builtinBatchService,
    promptBranchAppServerClassificationService,
    promptRegistryService,
    imagegenHandoffService,
    builtinGenerationSupervisor,
    builtinGenerationMutationAdmissions,
    galleryService,
    galleryImportService,
    galleryRevisionSupervisor,
    galleryRevisionService,
    galleryRevisionReferenceStore,
    galleryImagegenPoolConfigStore,
    galleryRevisionHandoffService,
    pendingAssetService,
    externalAssetRegistrationService,
    assetTableQueueService,
    externalAssetWorkbookParser,
    stageTimingService,
    promptPresetStateStore,
    legacyWorkbenchReader,
    getProjectReader,
    ensureReady,
    getCatalog
  });
};
