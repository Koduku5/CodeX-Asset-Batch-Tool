export const isContextCapacityFailure = error => error?.outcomeUnknown === false && (
  ['context_length_exceeded', 'context_window_exceeded', 'contextWindowExceeded'].includes(error.code)
  || /(?:exceed[^.]*context|context (?:window|length)[^.]*exceed|maximum context length|ran out of room in the model.s context window)/iu.test(error.message ?? '')
);

// This transport error is emitted before any bytes of the request are written.
export const isLocalInputCapacityFailure = error => error?.outcomeUnknown === false
  && error.code === 'APP_SERVER_OUTBOUND_LINE_TOO_LARGE';

export const isInputCapacityFailure = error => isContextCapacityFailure(error) || isLocalInputCapacityFailure(error);

