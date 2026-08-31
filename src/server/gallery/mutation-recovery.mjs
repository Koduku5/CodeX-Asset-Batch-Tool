import { recoverCurrentVersionPublication } from './current-version-publication.mjs';
import { recoverTrashPurge } from './trash-purge-journal.mjs';

export const recoverGalleryMutationJournals = async ({
  projectRoot,
  paths,
  beforeWrite,
  currentVersionFault,
  lifecycleFault
}) => {
  const purgeRecovery = await recoverTrashPurge({
    projectRoot, paths, beforeWrite, lifecycleFault
  });
  await recoverCurrentVersionPublication({
    projectRoot,
    paths,
    beforeWrite,
    maybeFault: currentVersionFault
  });
  return purgeRecovery;
};
