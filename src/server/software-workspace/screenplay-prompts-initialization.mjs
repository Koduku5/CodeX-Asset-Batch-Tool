import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { assertSafeTargetChain, lstatOrNull } from './path-safety.mjs';
import { renameWithRetry } from './rename-retry.mjs';
import { fail } from './contracts.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const SHA256 = /^[a-f0-9]{64}$/u;
const isPrompt = (entry) => entry.type === 'file'
  && entry.path.startsWith('剧本资产分析/') && entry.path.endsWith('.md');

export async function initializeScreenplayPrompts(workspace, bundled, recorded) {
  const originPath = join(workspace.workspaceRoot, '.screenplay-prompts-source.json');
  await assertSafeTargetChain(workspace.softwareRoot, originPath, '剧本提示来源');
  const originInfo = await lstatOrNull(originPath);
  let origins = Object.fromEntries((recorded?.entries ?? []).filter(isPrompt).map(e => [e.path, e.sha256]));
  if (originInfo) {
    if (!originInfo.isFile() || originInfo.size > 64 * 1024) fail('SCREENPLAY_PROMPT_ORIGIN_INVALID', '剧本提示来源记录无效');
    const value = JSON.parse(await readFile(originPath, 'utf8'));
    if (value?.version !== 1 || !value.files || Array.isArray(value.files)
      || Object.values(value.files).some(hash => typeof hash !== 'string' || !SHA256.test(hash))) {
      fail('SCREENPLAY_PROMPT_ORIGIN_INVALID', '剧本提示来源记录无效');
    }
    origins = value.files;
  }
  const next = {};
  for (const entry of bundled.entries.filter(isPrompt)) {
    const source = join(workspace.engineRoot, 'assets', entry.path);
    const target = join(workspace.sharedAssetsRoot, entry.path);
    await assertSafeTargetChain(workspace.engineRoot, source, '捆绑剧本提示');
    await assertSafeTargetChain(workspace.softwareRoot, target, '运行剧本提示');
    const info = await lstatOrNull(target);
    if (info && !info.isFile()) fail('SCREENPLAY_PROMPT_TARGET_INVALID', '运行剧本提示必须是普通文件');
    const currentHash = info ? sha256(await readFile(target)) : null;
    if (currentHash !== entry.sha256 && (currentHash === null || currentHash === origins[entry.path])) {
      const bytes = await readFile(source);
      if (sha256(bytes) !== entry.sha256) fail('SOURCE_CHANGED_DURING_COPY', '捆绑剧本提示在更新期间变化');
      await mkdir(dirname(target), { recursive: true });
      await assertSafeTargetChain(workspace.softwareRoot, target, '运行剧本提示');
      if (currentHash === null) {
        // Exclusive creation never overwrites a user file created during startup.
        let handle;
        try {
          handle = await open(target, 'wx');
          await handle.writeFile(bytes); await handle.sync();
        } catch (error) { if (error.code !== 'EEXIST') throw error; }
        finally { await handle?.close(); }
      } else {
        const temporary = `${target}.tmp-${randomUUID()}`;
        let handle;
        try {
          handle = await open(temporary, 'wx');
          await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null;
          await assertSafeTargetChain(workspace.softwareRoot, target, '运行剧本提示');
          if (sha256(await readFile(target)) === currentHash) await renameWithRetry(temporary, target);
        } finally {
          await handle?.close();
          await rm(temporary, { force: true });
        }
      }
    }
    next[entry.path] = entry.sha256;
  }
  if (Object.keys(next).length && (!originInfo || JSON.stringify(origins) !== JSON.stringify(next))) {
    await writeJsonFileAtomic(originPath, { version: 1, files: next });
  }
}
