import { readFile } from 'node:fs/promises';

const VERSION = 1;

const exactBlock = (left, right) => left.id === right.id
  && left.fixedReason === right.fixedReason
  && left.fingerprint === right.fingerprint
  && JSON.stringify(left.fence) === JSON.stringify(right.fence)
  && JSON.stringify(left.quarantinedResult) === JSON.stringify(right.quarantinedResult);

const storedBlock = (normalized) => Object.freeze({
  fullFence: normalized.fence,
  reasonCode: normalized.fixedReason,
  quarantinedResult: normalized.quarantinedResult
});

/** Durable outbox for the gate -> scheduler -> claim-journal upgrade saga. */
export const createProjectIntegrityUpgradeStore = ({
  storeFile,
  normalizeProjectBlock,
  writeJsonFileAtomic
}) => {
  const empty = () => Object.freeze({ version: VERSION, projects: Object.freeze({}) });
  const read = async () => {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(storeFile, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return empty();
      throw error;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || Object.keys(parsed).sort().join('\0') !== ['projects', 'version'].sort().join('\0')
      || parsed.version !== VERSION || !parsed.projects
      || typeof parsed.projects !== 'object' || Array.isArray(parsed.projects)) {
      throw new TypeError('project integrity upgrade store is invalid');
    }
    const projects = {};
    for (const [projectId, entry] of Object.entries(parsed.projects)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).sort().join('\0') !== ['previous', 'replacement'].sort().join('\0')) {
        throw new TypeError('project integrity upgrade entry is invalid');
      }
      const previous = normalizeProjectBlock(entry.previous);
      const replacement = normalizeProjectBlock(entry.replacement);
      if (projectId !== previous.id || projectId !== replacement.id
        || exactBlock(previous, replacement)) {
        throw new TypeError('project integrity upgrade crossed its project or blocker scope');
      }
      projects[projectId] = Object.freeze({ previous, replacement });
    }
    return Object.freeze({ version: VERSION, projects: Object.freeze(projects) });
  };
  const write = (store) => writeJsonFileAtomic(storeFile, {
    version: VERSION,
    projects: Object.fromEntries(Object.entries(store.projects).map(([projectId, entry]) => [
      projectId,
      {
        previous: storedBlock(entry.previous),
        replacement: storedBlock(entry.replacement)
      }
    ]))
  });

  const beginWhileLocked = async ({ previous, replacement }) => {
    const store = await read();
    const existing = store.projects[previous.id] ?? null;
    if (existing !== null) {
      if (!exactBlock(existing.previous, previous)
        || !exactBlock(existing.replacement, replacement)) {
        const error = new Error('project integrity upgrade outbox conflicts with another saga');
        error.code = 'PROJECT_INTEGRITY_GATE_UPGRADE_CONFLICT';
        throw error;
      }
      return false;
    }
    await write({
      version: VERSION,
      projects: { ...store.projects, [previous.id]: { previous, replacement } }
    });
    return true;
  };

  const completeWhileLocked = async ({ previous, replacement }) => {
    const store = await read();
    const existing = store.projects[previous.id] ?? null;
    if (existing === null) return false;
    if (!exactBlock(existing.previous, previous)
      || !exactBlock(existing.replacement, replacement)) {
      const error = new Error('project integrity upgrade completion crossed another saga');
      error.code = 'PROJECT_INTEGRITY_GATE_UPGRADE_CONFLICT';
      throw error;
    }
    const projects = { ...store.projects };
    delete projects[previous.id];
    await write({ version: VERSION, projects });
    return true;
  };

  return Object.freeze({ read, beginWhileLocked, completeWhileLocked });
};
