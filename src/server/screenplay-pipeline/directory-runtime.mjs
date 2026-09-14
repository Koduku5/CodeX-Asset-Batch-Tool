import { dirname, join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { screenplayPipelinePaths, fail } from './contracts.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';

export async function freezeDirectoryRuntime(projectRoot, sourceFingerprint, readRuntimeConfig) {
  const path = join(dirname(screenplayPipelinePaths(projectRoot).formalAssets), 'directory-runtime.json');
  const read = () => readBoundedImmutableJson(path, { errorCode: 'DIRECTORY_RUNTIME_INVALID', label: '分析运行配置' });
  let saved;
  try { saved = await read(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!saved) {
    const config = await readRuntimeConfig();
    const runtime = { model: config.model, reasoningEffort: config.reasoningEffort,
      analysisConcurrency: Math.min(4, config.analysisConcurrency ?? 4) };
    const value = { sourceFingerprint, runtime, hash: jsonSha256([sourceFingerprint, runtime]) };
    await mkdir(dirname(path), { recursive: true });
    try { await publishJsonExclusive(path, value); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    saved = await read();
  }
  if (saved.sourceFingerprint !== sourceFingerprint || saved.hash !== jsonSha256([sourceFingerprint, saved.runtime])) {
    fail('DIRECTORY_RUNTIME_INVALID', '分析运行配置与原文不一致');
  }
  return saved.runtime;
}
