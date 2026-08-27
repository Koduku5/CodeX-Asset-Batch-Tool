/**
 * Fence an async registration to both the project visible at admission time and
 * the selection intent that admitted it. The intent check closes the interval
 * where a desktop project-selection RPC is already in flight but React still
 * renders the previous project as active.
 *
 * @param {{
 *   projectId: string,
 *   selectionIntent: number,
 *   readActiveProjectId: () => string | null,
 *   readSelectionIntent: () => number,
 * }} input
 * @returns {() => boolean}
 */
export function createExternalAssetRegistrationTargetGuard({
  projectId,
  selectionIntent,
  readActiveProjectId,
  readSelectionIntent,
}) {
  return () => (
    readActiveProjectId() === projectId
    && readSelectionIntent() === selectionIntent
  );
}

/**
 * Complete the externally visible registration handoff in a strict sequence.
 *
 * Keeping this orchestration outside React makes the commit boundary explicit:
 * the Prompt configuration may open only after both registration and the
 * project refresh have succeeded.
 *
 * @template T
 * @param {{
 *   registerWorkbook: () => Promise<T>,
 *   refreshProject: () => Promise<void>,
 *   onRegistered: () => void,
 *   isProjectCurrent: () => boolean,
 * }} dependencies
 * @returns {Promise<{ result: T, configurationOpened: boolean }>}
 */
export async function executeExternalAssetWorkbookRegistration({
  registerWorkbook,
  refreshProject,
  onRegistered,
  isProjectCurrent,
}) {
  const result = await registerWorkbook();

  if (!isProjectCurrent()) {
    return { result, configurationOpened: false };
  }

  await refreshProject();

  if (!isProjectCurrent()) {
    return { result, configurationOpened: false };
  }

  onRegistered();
  return { result, configurationOpened: true };
}
