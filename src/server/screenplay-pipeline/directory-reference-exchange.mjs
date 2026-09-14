import { jsonSha256 } from './episode-candidate-schema.mjs';

const referenceKeys = new Set(['entityId', 'visualId', 'existingEntityId', 'existingVisualId',
  'existingTargetEntityId', 'targetEntityId', 'entityIds', 'mergeEntityIds']);

// Opaque IDs are expensive to copy repeatedly. A frozen, task-local bijection
// reduces wire tokens only: canonical receipts, source text and identity
// validation still use the original IDs. Never replace arbitrary string text.
export function createDirectoryReferenceExchange(directory) {
  const entries = [...(directory?.entities ?? []).map(e => [e.entityId, 'e']),
    ...(directory?.visuals ?? []).map(v => [v.visualId, 'v'])];
  let prefix = '@';
  while (entries.some(([id]) => id.startsWith(prefix))) prefix += '@';
  const encoded = new Map(entries.map(([id, kind], index) => [id, `${prefix}${kind}${index}`]));
  const decoded = new Map([...encoded].map(([id, ref]) => [ref, id]));
  const visit = (value, map, key = '') => {
    if (typeof value === 'string') return referenceKeys.has(key) ? map.get(value) ?? value : value;
    if (Array.isArray(value)) return value.map(item => visit(item, map, key));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, visit(item, map, field)]));
    return value;
  };
  return {
    revision: jsonSha256([...encoded]),
    encode: value => visit(value, encoded),
    decode: value => visit(value, decoded),
    rules: '\n本次目录的 entityId/visualId 使用短引用（如 @e0、@v1），仅本请求目录内有效。existingEntityId/existingVisualId、directoryRequest.entityIds 和 revision.mergeEntityIds 直接复制对应短引用；宿主无损恢复持久ID。短引用不表达身份相同或视觉相同。existingEntityId=null 时 existingVisualId 必须为 null；使用旧视觉时，其目录 entityId 必须等于所填 existingEntityId，不能为了复用视觉凭空确认实体同一。'
  };
}
