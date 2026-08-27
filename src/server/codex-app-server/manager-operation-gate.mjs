export const createManagerOperationGate = () => {
  let tail = Promise.resolve();
  const run = (operation) => {
    if (typeof operation !== 'function') return Promise.reject(new TypeError('operation must be a function'));
    const result = tail.then(operation, operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  return Object.freeze({ run, drain: () => tail });
};
