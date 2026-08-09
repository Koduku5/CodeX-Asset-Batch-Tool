import {
  normalizeRouteModule,
  routeModulesEqual,
} from './route-module-workbench.mjs';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

const validRevision = (value) => Number.isInteger(value) && value >= 1;

export function createFormalModuleBaseline(module, catalogFingerprint) {
  if (!SHA256_PATTERN.test(String(catalogFingerprint || ''))) {
    throw new TypeError('catalogFingerprint must be a SHA-256 fingerprint');
  }
  const normalized = normalizeRouteModule(module);
  if (!validRevision(normalized.revision)) throw new TypeError('formal module revision is invalid');
  return Object.freeze({
    catalogFingerprint,
    revision: normalized.revision,
    module: structuredClone(normalized),
  });
}

/**
 * Reconciles one local draft with a freshly loaded formal module.
 * A changed formal module never becomes the base of a changed local draft
 * without an explicit user decision.
 */
export function reconcileFormalModuleDraft({
  draft,
  registered,
  baseline = null,
  catalogFingerprint,
}) {
  const local = normalizeRouteModule(draft);
  if (!registered) {
    return baseline
      ? { draft: local, baseline, conflict: { kind: 'deleted', registered: null, catalogFingerprint } }
      : { draft: local, baseline: null, conflict: null };
  }

  const formal = normalizeRouteModule(registered);
  const currentBaseline = createFormalModuleBaseline(formal, catalogFingerprint);
  if (!baseline) {
    if (local.revision !== formal.revision) {
      return {
        draft: local,
        baseline: currentBaseline,
        conflict: { kind: 'revision-mismatch', registered: formal, catalogFingerprint },
      };
    }
    return { draft: local, baseline: currentBaseline, conflict: null };
  }

  const formalChanged = baseline.revision !== formal.revision
    || !routeModulesEqual(baseline.module, formal);
  if (!formalChanged) {
    return { draft: local, baseline: currentBaseline, conflict: null };
  }

  const localChanged = !routeModulesEqual(local, baseline.module);
  if (!localChanged) {
    return { draft: formal, baseline: currentBaseline, conflict: null };
  }
  return {
    draft: local,
    baseline,
    conflict: { kind: 'concurrent-update', registered: formal, catalogFingerprint },
  };
}

export function acceptFormalConflict({ conflict, keepLocalDraft, localDraft }) {
  if (!conflict || !SHA256_PATTERN.test(String(conflict.catalogFingerprint || ''))) {
    throw new TypeError('formal conflict is invalid');
  }
  if (keepLocalDraft) {
    return {
      draft: normalizeRouteModule(localDraft),
      baseline: conflict.registered
        ? createFormalModuleBaseline(conflict.registered, conflict.catalogFingerprint)
        : null,
    };
  }
  if (!conflict.registered) return { draft: null, baseline: null };
  return {
    draft: normalizeRouteModule(conflict.registered),
    baseline: createFormalModuleBaseline(conflict.registered, conflict.catalogFingerprint),
  };
}
