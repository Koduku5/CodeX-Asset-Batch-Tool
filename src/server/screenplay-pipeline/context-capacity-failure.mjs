export const isContextCapacityFailure = error => error?.outcomeUnknown === false && (
  ['context_length_exceeded', 'context_window_exceeded', 'contextWindowExceeded'].includes(error.code)
  || /(?:exceed[^.]*context|context (?:window|length)[^.]*exceed|maximum context length|ran out of room in the model.s context window)/iu.test(error.message ?? '')
);

