import { fail } from './contracts.mjs';

const MAX_APPENDS_PER_PATH = 20;

function locate(output, schema, path) {
  if (typeof path !== 'string' || !/^\/(entities|narrativeEvents)\//.test(path)) {
    fail('EPISODE_DIRECTED_PATH_INVALID', '定向处理只允许明确的本组资料路径');
  }
  const keys = path.slice(1).split('/');
  let value = output, shape = schema, parent = null, key = null;
  for (const [index, part] of keys.entries()) {
    parent = value; key = part;
    if (shape.type === 'array') {
      if (part === '-' && index === keys.length - 1) {
        if (!Array.isArray(value)) fail('EPISODE_DIRECTED_PATH_INVALID', '新增资料目标不是数组');
        return { parent, key, schema: shape.items, value: null };
      }
      if (!/^(0|[1-9][0-9]*)$/.test(part) || !Array.isArray(value) || Number(part) >= value.length) {
        fail('EPISODE_DIRECTED_PATH_INVALID', '定向处理索引不存在');
      }
      shape = shape.items;
    } else {
      if (!Object.hasOwn(shape.properties ?? {}, part) || !Object.hasOwn(value ?? {}, part)) {
        fail('EPISODE_DIRECTED_PATH_INVALID', '定向处理字段不存在');
      }
      shape = shape.properties[part];
    }
    value = value[part];
  }
  return { parent, key, value, schema: shape };
}

export function directedCorrectionContext(finding, output, schema) {
  if (!Array.isArray(finding.paths) || !finding.paths.length || new Set(finding.paths).size !== finding.paths.length) {
    fail('EPISODE_DIRECTED_PATH_INVALID', '查漏须指定不重复的资料路径');
  }
  const targets = finding.paths.map(path => ({ path, ...locate(output, schema, path) }));
  return {
    targets: targets.map(({ path, value }) => ({ path, value })),
    outputSchema: { type: 'object', additionalProperties: false,
      required: ['findingId', 'status', 'reason', 'evidence', 'patches'], properties: {
        findingId: { type: 'string', const: finding.id },
        status: { type: 'string', enum: ['resolved', 'needs_review'] }, reason: { type: 'string', minLength: 1 },
        evidence: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false,
          required: ['sceneIndex', 'text'], properties: { sceneIndex: { type: 'integer', minimum: 1 }, text: { type: 'string', minLength: 1 } } } },
        patches: { type: 'array', maxItems: targets.reduce((count, target) => count + (target.key === '-' ? MAX_APPENDS_PER_PATH : 1), 0), items: { anyOf: targets.map(({ path, schema: targetSchema }) => ({
          type: 'object', additionalProperties: false, required: ['path', 'value'],
          properties: { path: { type: 'string', const: path }, value: targetSchema }
        })) } }
      } }
  };
}

export function applyDirectedCorrection(output, schema, finding, correction) {
  const replacements = correction.patches.filter(patch => !patch.path.endsWith('/-'));
  if (new Set(replacements.map(patch => patch.path)).size !== replacements.length
    || correction.patches.some(patch => !finding.paths.includes(patch.path))
    || correction.patches.some(patch => patch.path.endsWith('/-')
      && correction.patches.filter(other => other.path === patch.path).length > MAX_APPENDS_PER_PATH)
    || correction.status === 'needs_review' && correction.patches.length) {
    fail('EPISODE_DIRECTED_SCOPE_INVALID', '定向补丁越界、重复或将未确定资料写成有效修正');
  }
  const next = structuredClone(output);
  for (const patch of correction.patches) {
    const target = locate(next, schema, patch.path);
    if (target.key === '-') {
      if (target.parent.some(value => JSON.stringify(value) === JSON.stringify(patch.value))) {
        fail('EPISODE_DIRECTED_SCOPE_INVALID', '不能重复追加相同资料');
      }
      target.parent.push(structuredClone(patch.value));
    }
    else target.parent[target.key] = structuredClone(patch.value);
  }
  return next;
}
