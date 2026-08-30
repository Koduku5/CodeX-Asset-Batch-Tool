import { spawn } from 'node:child_process';
import { link, lstat, unlink } from 'node:fs/promises';

const pathExists = (path) => lstat(path).then(() => true, (error) => {
  if (error?.code === 'ENOENT') return false;
  throw error;
});

const moveWithWindowsFileApi = async (source, target) => {
  const script = [
    '[System.IO.File]::Move(',
    '$env:KA_GALLERY_MOVE_SOURCE,',
    '$env:KA_GALLERY_MOVE_TARGET)'
  ].join(' ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded
    ], {
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        KA_GALLERY_MOVE_SOURCE: source,
        KA_GALLERY_MOVE_TARGET: target
      }
    });
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (exitCode === 0) return;
  const error = new Error('Windows 无覆盖文件移动失败');
  if (await pathExists(target)) error.code = 'EEXIST';
  else if (!await pathExists(source)) error.code = 'ENOENT';
  else error.code = 'EIO';
  throw error;
};

export const moveFileNoReplace = async (
  source,
  target,
  { platform = process.platform } = {}
) => {
  if (platform === 'win32') {
    await moveWithWindowsFileApi(source, target);
    return;
  }
  await link(source, target);
  await unlink(source);
};
