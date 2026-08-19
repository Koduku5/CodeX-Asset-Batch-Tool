import { isAbsolute, relative, resolve, sep } from 'node:path';

import { fail } from './contracts.mjs';

export const outside = (root, candidate) => {
  const offset = relative(root, candidate);
  return offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset);
};

export const safeTarget = (root, ...segments) => {
  const target = resolve(root, ...segments);
  if (outside(root, target)) fail('UNSAFE_PROJECT_PATH', '提示词分支分类路径越出项目根');
  return target;
};
