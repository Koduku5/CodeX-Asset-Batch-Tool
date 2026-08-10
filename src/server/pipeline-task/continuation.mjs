const PHASES = new Set([
  'split',
  'analysis',
  'world-overview',
  'asset-visual-specs',
  'excel',
  'generation',
  'waiting-generation',
  'complete'
]);

const control = (canStart, nextAction, intent, reason, canPause = false) => Object.freeze({
  canStart,
  canPause,
  nextAction,
  intent,
  reason
});

/**
 * Resolves the one safe UI continuation for an authoritative project snapshot.
 * The server owns this decision so clients never infer commands from stage labels.
 */
export function derivePipelineContinuation({
  phase,
  executionActive,
  executionKnown = true,
  canPause = false,
  pendingKnown,
  pendingCount,
  screenplayKnown,
  screenplayCount
}) {
  if (!PHASES.has(phase)) return control(false, null, 'none', 'state-unavailable');
  if (!executionKnown) return control(false, null, 'none', 'execution-unknown');
  if (executionActive) return control(false, null, 'none', 'execution-active', canPause);

  if (phase === 'split') {
    if (screenplayKnown !== true || !Number.isInteger(screenplayCount) || screenplayCount < 1) {
      return control(false, null, 'none', 'screenplay-required');
    }
    return control(true, 'run-full-pipeline', 'start', 'ready');
  }

  if (phase === 'analysis' || phase === 'world-overview') {
    return control(true, 'run-full-pipeline', 'resume', 'ready');
  }

  if (phase === 'asset-visual-specs') {
    if (pendingKnown !== true || !Number.isInteger(pendingCount) || pendingCount < 0) {
      return control(false, null, 'none', 'state-unavailable');
    }
    if (pendingCount > 0) return control(false, null, 'none', 'pending-assets');
    return control(true, 'finalize-after-confirmation', 'resume', 'ready');
  }

  if (phase === 'excel') {
    return control(true, 'validate-and-build-workbook', 'resume', 'ready');
  }

  if (phase === 'waiting-generation') {
    return control(false, null, 'none', 'generation-ready');
  }
  if (phase === 'complete') return control(false, null, 'none', 'pipeline-complete');
  return control(false, null, 'none', 'execution-active');
}

export const PIPELINE_PHASES = Object.freeze([...PHASES]);
export const isCanonicalPipelinePhase = (phase) => PHASES.has(phase);
