// Model answers contain semantic values; invocation metadata is owned by the host.
// Only explicitly named constant fields are projected. Business discriminators,
// references, and union branches retain their original schema.
export const bindAgentOutput = (schema, {
  rootBindings = {}, constantFields = [], nestedConstantFields = []
} = {}) => {
  const projected = structuredClone(schema);
  const visit = (node, bindings = {}, root = false) => {
    const names = new Set(root ? constantFields : nestedConstantFields);
    const fixed = { ...bindings };
    for (const [key, property] of Object.entries(node.properties ?? {})) {
      if (!names.has(key) || Object.hasOwn(fixed, key)) continue;
      if (Object.hasOwn(property, 'const')) fixed[key] = property.const;
      else if (property.enum?.length === 1) fixed[key] = property.enum[0];
    }
    for (const key of Object.keys(fixed)) {
      if (!Object.hasOwn(node.properties ?? {}, key)) {
        throw new TypeError(`Host-owned field ${key} is absent from output schema`);
      }
      delete node.properties[key];
      node.required = node.required.filter((name) => name !== key);
    }
    const children = Object.fromEntries(Object.entries(node.properties ?? {})
      .map(([key, property]) => [key, visit(property)]));
    const item = node.items && !Array.isArray(node.items) ? visit(node.items) : null;
    return (value, restore) => {
      if (Array.isArray(value)) return item
        ? value.map((entry) => item(entry, restore)) : structuredClone(value);
      if (!value || typeof value !== 'object') return value;
      const result = structuredClone(value);
      for (const [key, child] of Object.entries(children)) {
        if (Object.hasOwn(result, key)) result[key] = child(result[key], restore);
      }
      for (const [key, content] of Object.entries(fixed)) {
        if (restore) {
          if (Object.hasOwn(result, key)) {
            throw new TypeError(`Agent returned host-owned field ${key}`);
          }
          result[key] = structuredClone(content);
        } else delete result[key];
      }
      return result;
    };
  };
  const transform = visit(projected, rootBindings, true);
  return Object.freeze({
    schema: projected,
    restore: (answer) => transform(answer, true),
    project: (receipt) => transform(receipt, false)
  });
};
