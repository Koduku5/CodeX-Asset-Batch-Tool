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
