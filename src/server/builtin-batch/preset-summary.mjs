export const builtinPresetSummary = ({ preset, referenceEntries = [], sheetNames }) => {
  const referenceIdsByFingerprint = new Map(referenceEntries.map((entry) => [
    `${entry.styleId}\0${entry.sheetName}\0${entry.sha256}`,
    entry.referenceId
  ]));
  return {
    version: preset.version,
    confirmedAt: preset.confirmedAt,
    completionPolicy: preset.completionPolicy ?? 'incremental',
    styleId: preset.styleId,
    generationLimit: preset.generationLimit,
    builtinConcurrency: preset.builtinConcurrency ?? 3,
    enabledSheets: [...preset.enabledSheets],
    referenceCountsBySheet: Object.fromEntries(sheetNames.map((sheetName) => [
      sheetName,
      preset.referencesBySheet[sheetName].length
    ])),
    selectedReferenceIdsBySheet: Object.fromEntries(sheetNames.map((sheetName) => [
      sheetName,
      preset.referencesBySheet[sheetName]
        .map((snapshot) => referenceIdsByFingerprint.get(
          `${preset.styleId}\0${sheetName}\0${snapshot.sha256}`
        ))
        .filter(Boolean)
    ])),
    referenceModeBySheet: { ...preset.referenceModeBySheet },
    catalogFingerprint: preset.catalogFingerprint,
    routeFingerprintsBySheet: { ...preset.routeFingerprintsBySheet }
  };
};
