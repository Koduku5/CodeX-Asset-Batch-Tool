export const createTransactionOperations = ({ fail, hashPattern }) => {
  const valueEntries = (values) => {
    if (values instanceof Map || Array.isArray(values)) return Array.from(values);
    if (values && typeof values === "object") return Object.entries(values);
    fail("Transaction JSON values must be a Map, entries array, or plain object");
  };

  const serialize = (target, value) => {
    const serialized = JSON.stringify(value, null, 2);
    if (serialized === undefined) fail(`Transaction value is not JSON serializable: ${target}`);
    return Buffer.from(`${serialized}\n`);
  };

  return (values, options) => {
    if (options.operations !== undefined) {
      if (!Array.isArray(options.operations)) fail("Transaction operations must be an array");
      return options.operations.map((operation) => {
        if (!operation || typeof operation !== "object") fail("Transaction operation is invalid");
        const expected = Object.hasOwn(operation, "expectedBeforeExists")
          || Object.hasOwn(operation, "expectedBeforeSha256");
        if (expected && (typeof operation.expectedBeforeExists !== "boolean"
          || (operation.expectedBeforeExists
            ? !hashPattern.test(operation.expectedBeforeSha256 ?? "")
            : operation.expectedBeforeSha256 !== null))) {
          fail(`Transaction expected-before fingerprint is invalid: ${operation.target}`);
        }
        const before = expected ? {
          expectedBeforeExists: operation.expectedBeforeExists,
          expectedBeforeSha256: operation.expectedBeforeSha256,
        } : {};
        if (operation.action === "delete") return { target: operation.target, after: null, ...before };
        if (operation.action === "write-json") {
          return { target: operation.target, after: serialize(operation.target, operation.value), ...before };
        }
        if (operation.action === "write-bytes" && operation.value instanceof Uint8Array) {
          return { target: operation.target, after: Buffer.from(operation.value), ...before };
        }
        fail(`Unknown transaction operation: ${operation.action}`);
      });
    }
    const deletes = options.deletePaths ?? [];
    if (!Array.isArray(deletes)) fail("deletePaths must be an array");
    return [
      ...deletes.map((target) => ({ target, after: null })),
      ...valueEntries(values).map(([target, value]) => ({ target, after: serialize(target, value) })),
    ];
  };
};
