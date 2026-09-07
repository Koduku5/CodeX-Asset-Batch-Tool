import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';
import { syncGalleryDirectory } from '../gallery/persistence.mjs';

// Only complete, synced bytes can become visible at the immutable final path.
// A crashed writer leaves a .tmp file, which neither gallery scanning nor a
// later attempt treats as an image. Existing final files are never overwritten.
export async function publishSeriesImage(root, target, bytes, { beforePublish = async () => {} } = {}) {
  await assertSafeTargetChain(root, target, '跨季图片');
  const directory = dirname(target);
  await mkdir(directory, { recursive: true });
  await assertSafeTargetChain(root, target, '跨季图片');
  const temporary = join(directory, `.series-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null;
    await beforePublish(temporary);
    await assertSafeTargetChain(root, target, '跨季图片');
    try { await link(temporary, target); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const stat = await lstat(target);
      if (!stat.isFile() || stat.size !== bytes.length
        || createHash('sha256').update(await readFile(target)).digest('hex')
          !== createHash('sha256').update(bytes).digest('hex')) throw error;
    }
  } finally { await handle?.close(); await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
  await syncGalleryDirectory(directory);
}
