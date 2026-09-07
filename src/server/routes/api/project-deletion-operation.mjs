export const deleteManagedProject = async (services, projectId, HttpError) => {
  if (!services.builtinGenerationMutationAdmissions?.withProjectDeletion) {
    throw new HttpError(503, 'BUILTIN_GENERATION_SUPERVISOR_UNAVAILABLE', '普通出图安全协调器尚未启用');
  }
  return services.builtinGenerationMutationAdmissions.withProjectDeletion(projectId, async () => {
    if (typeof services.screenplayPipelineSupervisor?.coordinateProjectDeletion !== 'function') {
      throw new HttpError(503, 'SCREENPLAY_PIPELINE_SUPERVISOR_UNAVAILABLE', '剧本流水线安全协调器尚未启用');
    }
    await services.screenplayPipelineSupervisor.coordinateProjectDeletion({ projectId, operationId: `delete-project-${projectId}` });
    return services.softwareWorkspace.deleteProject(projectId);
  });
};
