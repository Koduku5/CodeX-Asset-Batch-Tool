// Check raw answer paths before directory publication. Canonical candidate
// sorting loses these paths; a generic directory error cannot target a repair.
// This does not choose identities or weaken the final directory validation.
export function assertEpisodeAssociationReferences(output, directory) {
  const entities = new Map((directory?.entities ?? []).filter(e => !e.redirectTo).map(e => [e.entityId, e]));
  const visuals = new Map((directory?.visuals ?? []).map(v => [v.visualId, v]));
  const paths = new Set(), problems = [];
  for (const [index, entity] of output.entities.entries()) {
    const category = entity.category ?? output.category;
    const existing = entities.get(entity.existingEntityId);
    const invalidEntity = entity.existingEntityId !== null && (!existing || existing.category !== category);
    const invalidVisuals = entity.visualForms.flatMap((form, visualIndex) => {
      const visual = visuals.get(form.existingVisualId);
      return form.existingVisualId !== null && (!visual || visual.entityId !== entity.existingEntityId) ? [visualIndex] : [];
    });
    if (!invalidEntity && !invalidVisuals.length) continue;
    // Entity and visual references form one association. All visual references
    // for this entity may need adjustment if its entity reference changes.
    paths.add(`/entities/${index}/existingEntityId`);
    entity.visualForms.forEach((_, visualIndex) => paths.add(`/entities/${index}/visualForms/${visualIndex}/existingVisualId`));
    problems.push(`${entity.name} /entities/${index}：${invalidEntity ? '已有实体不存在、已重定向或类别不符；' : ''}${invalidVisuals.length ? '已有视觉不存在或不属于所填实体；' : ''}结合原文核对该实体与视觉引用，不改其他提取资料。新实体的视觉引用必须为 null，不能仅凭视觉归属或同名把它绑定成旧实体。`);
  }
  if (problems.length) throw Object.assign(new Error(problems.join('\n')), {
    code: 'EPISODE_DIRECTORY_REFERENCE_INVALID', repairPaths: [...paths], repairKind: 'association'
  });
}
