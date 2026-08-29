const issuedVerdicts = new WeakSet();

const plainRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

export const createImagegenIntegrityVerdictAuthority = () => {
  const issue = (input) => {
    if (!plainRecord(input)) throw new TypeError('integrity verdict input must be a plain object');
    const verdict = Object.freeze(structuredClone(input));
    issuedVerdicts.add(verdict);
    return verdict;
  };
  const verify = (verdict) => {
    if (!plainRecord(verdict) || !issuedVerdicts.has(verdict)) {
      const error = new Error('integrity verdict was not issued by the current evidence authority');
      error.code = 'IMAGEGEN_INTEGRITY_VERDICT_UNTRUSTED';
      throw error;
    }
    return verdict;
  };
  return Object.freeze({ issue, verify });
};
