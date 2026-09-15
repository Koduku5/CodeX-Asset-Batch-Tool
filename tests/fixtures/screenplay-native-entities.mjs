// Build current native child answers from test-authored candidate rows.
// This supplies deterministic persistence fixtures, not an extraction algorithm.
export function nativeEntitiesFixture(rows, task, input) {
  return rows.map(row => {
    const setting = row.scriptSetting ?? '';
    const offset = input.episode.text.indexOf(setting);
    const startByte = input.episode.sourceSpan.startByte + Buffer.byteLength(input.episode.text.slice(0, offset));
    const scene = input.episode.scenes.find(scene => scene.sourceSpan.startByte <= startByte
      && scene.sourceSpan.endByte >= startByte + Buffer.byteLength(setting)) ?? input.episode.scenes[0];
    const quote = setting ? { sceneIndex: scene.sceneIndex, text: Buffer.from(input.episode.text)
      .subarray(scene.sourceSpan.startByte - input.episode.sourceSpan.startByte,
        scene.sourceSpan.endByte - input.episode.sourceSpan.startByte).toString('utf8') } : null;
    return {
      name: row.proposedName,
      existingEntityId: null,
      revision: null,
      ...(task.category === 'people' ? { category: row.category ?? 'characters' } : {}),
      aliases: [], evidence: [],
      ...(task.category === 'people' ? { subjectKind: 'individual', identityFacts: [], relationships: [] } : {}),
      visualForms: [{ proposedName: row.proposedName, scriptSetting: setting,
        existingVisualId: null,
        visualDescription: setting, scriptSettingEvidence: quote ? [quote] : [],
        evidence: quote ? [quote] : [], occurrenceFacts: row.occurrenceFacts ?? [],
        visualScope: { basis: 'observation', appliesTo: row.occurrenceFacts ?? [], temporaryStates: [] } }]
    };
  });
}
