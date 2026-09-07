import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertSafeOutputPath, hasExactKeys, canonicalSha256 } from '../pipeline_runtime.mjs';
import { publishJsonExclusive } from '../pipeline-runtime/lock-protocol.mjs';

export const captureProductOutputIdentity = async (target) => {
  const stat = await lstat(target, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('产物输出身份必须来自普通文件');
  return { dev: Number(stat.dev), ino: Number(stat.ino), inoExact: stat.ino.toString(), size: Number(stat.size),
    birthtimeMs: Number(stat.birthtimeNs) / 1e6, ctimeMs: Number(stat.ctimeNs) / 1e6, mtimeMs: Number(stat.mtimeNs) / 1e6 };
};

export const validateProductOutputOwnership = (value, receipt) => {
  const identity = value?.identity;
  if (!hasExactKeys(value, ['version', 'imageId', 'outputPath', 'sha256', 'identity']) || value.version !== 1
    || value.imageId !== receipt.imageId || value.outputPath !== receipt.outputPath || value.sha256 !== receipt.file.sha256
    || !hasExactKeys(identity, ['dev', 'ino', 'inoExact', 'size', 'birthtimeMs', 'ctimeMs', 'mtimeMs'])
    || !['dev', 'ino', 'size', 'birthtimeMs', 'ctimeMs', 'mtimeMs'].every((key) => Number.isFinite(identity[key]))
    || !/^\d+$/u.test(identity.inoExact) || Number(identity.inoExact) !== identity.ino || identity.size !== receipt.file.size) {
    throw new Error('产物发布文件身份凭据无效');
  }
  return identity;
};

export const persistProductOutputOwnership = async (paths, receipt, before, outputPath) => {
  const identity = await captureProductOutputIdentity(outputPath);
  if (canonicalSha256(before) !== canonicalSha256(identity)) throw new Error('产物输出在回执发布期间已被替换');
  const directory = join(paths.galleryRoot, 'product-output-ownership');
  await assertSafeOutputPath(paths.galleryRoot, directory);
  await mkdir(directory, { recursive: true });
  const target = join(directory, `${receipt.imageId}.json`);
  await assertSafeOutputPath(paths.galleryRoot, target);
  const evidence = { version: 1, imageId: receipt.imageId, outputPath: receipt.outputPath, sha256: receipt.file.sha256, identity };
  await publishJsonExclusive(target, evidence).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  const existing = JSON.parse(await readFile(target, 'utf8'));
  validateProductOutputOwnership(existing, receipt);
  if (canonicalSha256(existing) !== canonicalSha256(evidence)) throw new Error('产物发布身份已存在且不同，禁止重新认领');
};
