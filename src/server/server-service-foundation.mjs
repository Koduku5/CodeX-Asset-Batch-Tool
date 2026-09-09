import { reconcileCurrentFormalWorkbookCompletion } from '../../engine/scripts/lib/workbook/current-formal-workbook.mjs';
import { createScreenplayCodexTurnPorts } from './screenplay-codex-turn-ports.mjs';
import { createScreenplayPipelineDeliveryService } from './screenplay-pipeline-delivery-service.mjs';
import { createScreenplayPipelineSupervisor } from './screenplay-pipeline-supervisor.mjs';
import { createWorkbenchSnapshotReader } from './workbench-snapshot.mjs';

export const createServerReadyGate = ({ softwareWorkspace, projectIndex, recoverTransactions }) => {
  if (!softwareWorkspace) return async () => undefined;
  let readyPromise = null;
  return () => {
    if (readyPromise === null) {
      readyPromise = (async () => {
        await softwareWorkspace.initialize();
        await recoverTransactions({ projectIndex });
      })().catch((error) => {
        readyPromise = null;
        throw error;
      });
    }
    return readyPromise;
  };
};

export const createProjectReaderResolver = (installationRoot) => {
  const legacyReader = createWorkbenchSnapshotReader(installationRoot);
  const readers = new Map();
  const getProjectReader = (project) => {
    if (project.metadata.storageMode === 'legacy-root') return legacyReader;
    const key = `${project.metadata.storageMode}:${project.metadata.projectId}`;
    const cached = readers.get(key);
    if (cached && cached.rootPath === project.rootPath && cached.identity === project.identity) {
      return cached.reader;
    }
    const reader = createWorkbenchSnapshotReader(project.rootPath);
    readers.set(key, { rootPath: project.rootPath, identity: project.identity, reader });
    return reader;
  };
  return Object.freeze({ getProjectReader, legacyReader });
};

export const createScreenplayServerServices = ({
  softwareWorkspace,
  options,
  codexRuntimeConfigStore,
  serverRoot,
  getCodexAppServerManager,
  projectExecutionCoordinator
}) => {
  if (!softwareWorkspace) {
    return Object.freeze({
      screenplayCodexTurnPorts: null,
      screenplayPipelineSupervisor: null,
      screenplayPipelineDeliveryService: null
    });
  }
  const screenplayCodexTurnPorts = options.screenplayCodexTurnPorts ?? createScreenplayCodexTurnPorts({
    readRuntimeConfig: codexRuntimeConfigStore.get,
    workingDirectory: serverRoot,
    maximumConcurrentTurns: 12,
    withAppServerClient: async (operation) => {
      const manager = getCodexAppServerManager();
      if (!manager || typeof manager.withClientAdmission !== 'function') {
        const error = new Error('Codex App Server 暂不可用于剧本分析及会话恢复');
        error.code = 'CODEX_APP_SERVER_UNAVAILABLE';
        throw error;
      }
      return manager.withClientAdmission(operation);
    }
  });
  const screenplayPipelineSupervisor = options.screenplayPipelineSupervisor
    ?? createScreenplayPipelineSupervisor({
      workspace: softwareWorkspace,
      readProcessingSpeed: async () => (await codexRuntimeConfigStore.get()).analysisConcurrency,
      readRuntimeConfig: codexRuntimeConfigStore.get,
      runEpisodeSession: screenplayCodexTurnPorts.runEpisodeSession,
      reconcileExcelCompletion: reconcileCurrentFormalWorkbookCompletion,
      interruptProjectTurns: screenplayCodexTurnPorts.interruptProjectTurns,
      runMergeTurn: screenplayCodexTurnPorts.runMergeTurn,
      reconcileMergeTurn: screenplayCodexTurnPorts.reconcileMergeTurn,
      worldTargetModel: async () => options.screenplayWorldModel ?? (await codexRuntimeConfigStore.get()).model,
      resolveWorldModelCapability: screenplayCodexTurnPorts.resolveWorldModelCapability,
      measureWorldInvocation: screenplayCodexTurnPorts.measureWorldInvocation,
      runWorldTurn: screenplayCodexTurnPorts.runWorldTurn
    });
  const screenplayPipelineDeliveryService = options.screenplayPipelineDeliveryService
    ?? createScreenplayPipelineDeliveryService({
      supervisor: screenplayPipelineSupervisor,
      workspace: softwareWorkspace,
      withWorkbookRepairAdmission: (projectId, operation) => (
        projectExecutionCoordinator.withScreenplayWorkbookRepair(projectId, operation)
      ),
      runProductionNoteTurn: screenplayCodexTurnPorts.runProductionNoteTurn,
      reconcileProductionNoteTurn: screenplayCodexTurnPorts.reconcileProductionNoteTurn
    });
  return Object.freeze({
    screenplayCodexTurnPorts,
    screenplayPipelineSupervisor,
    screenplayPipelineDeliveryService
  });
};
