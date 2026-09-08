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

