/**
 * Tiny monotonic gate for UI requests whose late responses must be ignored.
 * A token is valid only until the next begin/invalidate call.
 */
export function createLatestRequestGate() {
  let generation = 0;
  return Object.freeze({
    begin() {
      generation += 1;
      return generation;
    },
    /** @param {number | null} [token] */
    invalidate(token = null) {
      if (token === null || token === generation) generation += 1;
    },
    isCurrent(token) {
      return token === generation;
    }
  });
}
