import { copyFile, link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';

const samePath = (left, right) => process.platform === 'win32'
  ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
  : resolve(left) === resolve(right);

const optionalStat = async path => {
  try { return await lstat(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

export const initializeCodexRuntimeEnvironment = async ({ environment = process.env, applicationStateRoot }) => {
  if (typeof applicationStateRoot !== 'string' || !isAbsolute(applicationStateRoot)) {
    throw new TypeError('Codex applicationStateRoot must be an absolute path');
  }
  const root = resolve(applicationStateRoot);
  await mkdir(root, { recursive: true });
  if (!samePath(await realpath(root), root)) throw new Error('Codex application state root cannot be redirected');
  const runtimeHome = join(root, 'codex');
  await mkdir(runtimeHome, { recursive: true });
  const info = await lstat(runtimeHome);
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(runtimeHome), runtimeHome)) {
    throw new Error('Codex runtime home must be an ordinary application-owned directory');
  }
  const sourceHome = environment.CODEX_HOME || (environment.USERPROFILE && join(environment.USERPROFILE, '.codex'));
  if (sourceHome && !isAbsolute(sourceHome)) throw new Error('Source CODEX_HOME must be absolute');
  const marker = join(runtimeHome, '.ka-login-initialized.json');
  const initialized = await optionalStat(marker);
  if (initialized?.isSymbolicLink() || (initialized && !initialized.isFile())) {
    throw new Error('Codex login initialization marker is invalid');
  }
  if (!initialized) {
    const targetAuth = join(runtimeHome, 'auth.json');
    const target = await optionalStat(targetAuth);
    if (target?.isSymbolicLink() || (target && !target.isFile())) throw new Error('Codex login file is invalid');
    if (!target && sourceHome && !samePath(sourceHome, runtimeHome)) {
      const sourceAuth = join(sourceHome, 'auth.json');
      const source = await optionalStat(sourceAuth);
      if (source?.isFile() && !source.isSymbolicLink()) {
        // Publish only a complete login file; never overwrite an app login or refreshed token.
        const temporary = join(runtimeHome, `.auth-seed-${randomUUID()}.tmp`);
        try {
          await copyFile(sourceAuth, temporary);
          JSON.parse(await readFile(temporary, 'utf8'));
          await link(temporary, targetAuth).catch(error => { if (error.code !== 'EEXIST') throw error; });
        } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
      }
    }
    await writeFile(marker, '{"version":1}\n', { flag: 'wx' })
      .catch(error => { if (error.code !== 'EEXIST') throw error; });
  }
  return {
    ...environment,
    CODEX_HOME: runtimeHome,
    KA_DESKTOP_CODEX_HOME: runtimeHome,
    ...(sourceHome ? { KA_DESKTOP_SOURCE_CODEX_HOME: resolve(sourceHome) } : {})
  };
};
