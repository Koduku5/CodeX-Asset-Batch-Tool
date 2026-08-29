const unavailable = () => {
  const error = new Error('production ImageGen runtime has not completed composition');
  error.code = 'IMAGEGEN_PRODUCTION_RUNTIME_UNAVAILABLE';
  error.protectedRecovery = true;
  throw error;
};

const requireMethods = (value, methods, label) => {
  if (!value || methods.some((method) => typeof value[method] !== 'function')) {
    throw new TypeError(`${label} has an invalid contract`);
  }
  return value;
};

export const createImagegenProductionRuntimeBridge = ({ projectIntegrityGate } = {}) => {
  const fixedGate = requireMethods(projectIntegrityGate, [
    'readProjectGate',
    'blockProject',
    'clearAfterVerifiedRecheck'
  ], 'projectIntegrityGate');
  let target = null;

  const attach = (runtime) => {
    if (target !== null) throw new Error('production ImageGen runtime bridge is already attached');
    requireMethods(runtime, [
      'recoverProject',
      'recheckQuarantinedResult',
      'discardQuarantinedResult',
      'resolveGenerationControl',
      'reconcileGallerySnapshot',
      'consumeGalleryRecovery'
    ], 'production ImageGen runtime');
    target = runtime;
    return true;
  };

  const invoke = (method, input) => {
    if (target === null) return Promise.reject(Object.assign(
      new Error('production ImageGen runtime has not completed composition'),
      { code: 'IMAGEGEN_PRODUCTION_RUNTIME_UNAVAILABLE', protectedRecovery: true }
    ));
    return target[method](input);
  };

  return Object.freeze({
    attach,
    projectIntegrityGate: fixedGate,
    recoveryPort: Object.freeze({
      recoverProject: (input) => invoke('recoverProject', input)
    }),
    quarantineActionResolver: Object.freeze({
      recheckQuarantinedResult: (input) => invoke('recheckQuarantinedResult', input),
      discardQuarantinedResult: (input) => invoke('discardQuarantinedResult', input)
    }),
    resolveGenerationControl: (input) => invoke('resolveGenerationControl', input),
    galleryRecoveryPort: Object.freeze({
      reconcileGallerySnapshot: (input) => invoke('reconcileGallerySnapshot', input)
    }),
    galleryRecoveryAdapter: Object.freeze({
      consume: (input) => invoke('consumeGalleryRecovery', input)
    }),
    assertAttached() {
      if (target === null) unavailable();
      return true;
    }
  });
};
