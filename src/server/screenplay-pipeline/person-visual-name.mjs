// Presentation naming is not evidence of identity, default status or scope.
// Keep source candidates untouched and never rename frozen series assets.
export function personVisualLabel(entityName, proposedName, aliases = []) {
  let label = String(proposedName ?? '').trim();
  const names = [...new Set([entityName, ...aliases.map(alias => typeof alias === 'string' ? alias : alias.name)])]
    .filter(Boolean).sort((a, b) => b.length - a.length);
  const brackets = [['【', '】'], ['（', '）'], ['(', ')']];
  for (let depth = 0; depth < 4; depth++) {
    const before = label;
    for (const name of names) {
      if (label.startsWith(name)) { label = label.slice(name.length).trim(); break; }
    }
    const pair = brackets.find(([left, right]) => label.startsWith(left) && label.endsWith(right));
    if (pair) label = label.slice(pair[0].length, -pair[1].length).trim();
    if (label === before) break;
  }
  if (!label || /^(?:默认|基础|普通|常规)(?:形态|造型)$/u.test(label)
    || /默认(?:形态|造型)$/u.test(label) || label === '造型未明示') return '';
  return label.replace(/造型$/u, '').trim();
}

export const personAssetName = (entityName, label) => `${entityName}【${label || '默认形态'}】`;

export function directoryPersonName(visual, entity, assertions = []) {
  if (!['characters', 'extras'].includes(visual.category) || visual.seriesVisual) return { label: visual.label, assetName: visual.assetName };
  const aliases = [...(entity.aliases ?? []), ...assertions.map(candidate => candidate.entity?.name).filter(Boolean)];
  // Later observations enrich this visual's evidence, not its identity or
  // default label. Only an explicit new visual has its own clothing name.
  const label = personVisualLabel(entity.name, visual.label, aliases);
  return { label: label || '默认形态', assetName: personAssetName(entity.name, label) };
}
