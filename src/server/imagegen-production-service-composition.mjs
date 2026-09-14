import { isAbsolute } from 'node:path';

import { runImagegenAppServerAttempt } from './imagegen-app-server-attempt.mjs';
import { createImagegenProductionCoordinator } from './imagegen-production-coordinator.mjs';
import { createImagegenProductionLanePorts } from './imagegen-production-lane-ports.mjs';
import { createImagegenProductionRuntime } from './imagegen-production-runtime.mjs';
import { createImagegenProjectClaimJournal } from './imagegen-project-claim-journal.mjs';
import {
  createImagegenIntegrityVerdictAuthority
} from './imagegen-recovery/integrity-verdict-authority.mjs';

const requireManagedCodexWorkspaceContract = (service) => {
  if (!service
    || typeof service.prepare !== 'function'
    || typeof service.workspaceRoot !== 'string'
    || !isAbsolute(service.workspaceRoot)) {
    throw new TypeError('managedCodexWorkspace must expose an absolute workspaceRoot and prepare');
  }
  return service;
};

const requireProductionManagedCodexWorkspaceContract = (service) => {
  requireManagedCodexWorkspaceContract(service);
  if (typeof service.prepareClaimStaging !== 'function'
    || typeof service.copyInput !== 'function') {
    throw new TypeError(
      'production managedCodexWorkspace must expose prepareClaimStaging and copyInput'
    );
  }
  return service;
};

export const resolveImagegenProductionEnabled = ({
  configured,
  softwareWorkspace,
  desktopMode,
  managedCodexApplicationStateRoot,
  managedCodexWorkspace,
  managedCodexThreadStartCoordinator
}) => {
  const enabled = configured ?? Boolean(
    softwareWorkspace
      && desktopMode === true
      && managedCodexApplicationStateRoot
      && managedCodexWorkspace
  );
  if (typeof enabled !== 'boolean') {
    throw new TypeError('imagegenProductionEnabled must be boolean');
  }
  if (enabled) {
    if (!softwareWorkspace || desktopMode !== true
      || typeof managedCodexApplicationStateRoot !== 'string'
      || !isAbsolute(managedCodexApplicationStateRoot)
      || !managedCodexThreadStartCoordinator) {
      throw new TypeError(
        'production ImageGen requires desktop software mode and an absolute managed app state root'
      );
    }
    requireProductionManagedCodexWorkspaceContract(managedCodexWorkspace);
  }
  return enabled;
};

export const createImagegenProductionServiceComposition = ({
  enabled,
  codexAppServerManager,
  managedCodexApplicationStateRoot,
  managedCodexWorkspace,
  managedCodexThreadStartCoordinator,
  builtinGenerationSupervisor,
  galleryRevisionSupervisor,
  resolveProjectRecord,
  releaseProjectExecution,
  renewProjectExecution,
  projectIntegrityGate = null,
  runtimeBridge = null,
  productionOptions = {}
}, {
  createLanePorts = createImagegenProductionLanePorts,
  createCoordinator = createImagegenProductionCoordinator,
  createRuntime = createImagegenProductionRuntime,
  defaultRunAppServerAttempt = runImagegenAppServerAttempt
} = {}) => {
  if (!enabled) {
    return Object.freeze({ lanePorts: null, coordinator: null });
  }
  if (!codexAppServerManager
    || typeof codexAppServerManager.withAccountScopedClientAdmission !== 'function') {
    throw new TypeError(
      'production ImageGen requires one account-scoped Codex App Server manager'
    );
  }
  const lanePorts = productionOptions.imagegenProductionLanePorts
    ?? createLanePorts({
      builtinGenerationSupervisor,
      galleryRevisionSupervisor,
      resolveProjectRecord,
      releaseProjectExecution,
      renewProjectExecution
    });
  const integrityVerdictAuthority = runtimeBridge === null
    ? null
    : createImagegenIntegrityVerdictAuthority();
  const coordinator = productionOptions.imagegenProductionCoordinator
    ?? createCoordinator({
      applicationStateRoot: managedCodexApplicationStateRoot,
      codexAppServerManager,
      managedCodexWorkspace,
      managedCodexThreadStartCoordinator,
      lanePorts,
      ...(projectIntegrityGate === null ? {} : { projectIntegrityGate }),
      ...(integrityVerdictAuthority === null ? {} : {
        createJournal: (options) => createImagegenProjectClaimJournal({
          ...options,
          verifyIntegrityResolutionVerdict: integrityVerdictAuthority.verify
        })
      }),
      runAppServerAttempt: productionOptions.runImagegenAppServerAttempt
        ?? defaultRunAppServerAttempt,
      ...(productionOptions.readForeignImagegenTerminalThread
        ? { readForeignTerminalThread: productionOptions.readForeignImagegenTerminalThread }
        : {}),
      ...(productionOptions.createImagegenThreadPinAdapter
        ? { createPinAdapter: productionOptions.createImagegenThreadPinAdapter }
        : {}),
      ...(productionOptions.openImagegenGlobalScheduler
        ? { openScheduler: productionOptions.openImagegenGlobalScheduler }
        : {})
    });
  if (!coordinator
    || typeof coordinator.start !== 'function'
    || typeof coordinator.shutdown !== 'function'
    || typeof coordinator.hasActivity !== 'function'
    || typeof coordinator.inspect !== 'function') {
    throw new TypeError('imagegenProductionCoordinator has an invalid contract');
  }
  let runtime = null;
  if (runtimeBridge !== null) {
    runtime = productionOptions.imagegenProductionRuntime ?? createRuntime({
      coordinator,
      codexAppServerManager,
      managedCodexWorkspace,
      projectIntegrityGate,
      resolveProjectRecord,
      integrityVerdictAuthority
    });
    runtimeBridge.attach(runtime);
  }
  return Object.freeze({ lanePorts, coordinator, runtime });
};
