const NAMESPACE_RACE_CODES = new Set([
  "EEXIST",
  "ENOENT",
  "ESAFEPATH",
  "ESOURCECHANGED",
]);

/**
 * Reserve one owner-private child through a parent-bound namespace adapter.
 * Races are reported in the caller's public conflict vocabulary; unsupported
 * platforms and operational failures remain explicit rather than falling back
 * to a pathname create.
 */
export const reserveOwnedPrivateEntry = async ({
  root,
  parentPath,
  entryName,
  platform,
  expectedParentIdentity = null,
  reserveEntry,
  conflict,
  description,
}) => {
  try {
    return await reserveEntry(parentPath, entryName, {
      root,
      platform,
      expectedParentIdentity,
    });
  } catch (error) {
    if (NAMESPACE_RACE_CODES.has(error?.code)) {
      throw conflict(`exclusive publication ${description} namespace changed before exact reserve`);
    }
    throw error;
  }
};
