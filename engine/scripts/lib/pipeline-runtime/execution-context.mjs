import { AsyncLocalStorage } from "node:async_hooks";

const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const OWNERS = new Set(["pipeline", "builtin-imagegen", "server-operation"]);
const storage = new AsyncLocalStorage();

const normalizeContext = (context) => {
  if (!EXECUTION_ID.test(context?.executionId) || !OWNERS.has(context?.owner)) {
    throw new TypeError("project execution context is invalid");
  }
  return Object.freeze({ executionId: context.executionId, owner: context.owner });
};

export const currentProjectExecutionContext = () => storage.getStore() ?? null;

export const projectExecutionEnvironment = () => {
  const context = currentProjectExecutionContext();
  return context ? { KA_PROJECT_EXECUTION_ID: context.executionId } : {};
};

export const projectExecutionChildEnvironment = (source = {}) => {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError('child environment must be an object');
  }
  const sanitized = Object.fromEntries(Object.entries(source).filter(
    ([key, value]) => key.toUpperCase() !== 'KA_PROJECT_EXECUTION_ID'
      && typeof value === 'string'
  ));
  return { ...sanitized, ...projectExecutionEnvironment() };
};

export const runWithProjectExecutionContext = (context, operation) => {
  if (typeof operation !== "function") throw new TypeError("operation must be a function");
  const normalized = normalizeContext(context);
  return storage.run(normalized, () => operation(normalized));
};
