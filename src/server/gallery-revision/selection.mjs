import { requireProjectId, requireImageIds, samePath, fail } from './contracts.mjs';

export const createGalleryRevisionSelection = ({ materializeProjectRuntime, resolveRoot, galleryService }) => {
  const resolveSelection = async ({ projectId, imageIds }) => {
    const id = requireProjectId(projectId);
    const selectedImageIds = requireImageIds(imageIds);
    await materializeProjectRuntime({ projectId: id });
    const [project, sources] = await Promise.all([
      resolveRoot(id),
      galleryService.getRevisionSources({ projectId: id, imageIds: selectedImageIds })
    ]);
    if (
      !Array.isArray(sources)
      || sources.length !== selectedImageIds.length
      || sources.some((source, index) => (
        source.imageId !== selectedImageIds[index]
        || !samePath(source.projectRoot, project.projectRoot)
        || typeof source.rootIdentity !== 'string'
        || !source.rootIdentity
        || source.rootIdentity !== project.rootIdentity
      ))
    ) {
      fail('REVISION_SOURCE_MISMATCH', '所选图片与当前项目不一致', { status: 409 });
    }
    return { id, selectedImageIds, project, sources };
  };

  return { resolveSelection };
};
