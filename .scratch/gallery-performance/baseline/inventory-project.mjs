import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('usage: node inventory-project.mjs <project-root>');
const formalPath = join(root, 'cache', 'screenplay', '正式资产.json');
const receiptsRoot = join(root, '.ka', 'state', 'gallery', 'receipts');
const blobsRoot = join(root, '.ka', 'state', 'gallery', 'blobs');
const outputRoot = join(root, '输出');

const listFiles = async (directory) => {
  const files = [];
  const walk = async (cursor) => {
    for (const entry of await readdir(cursor, { withFileTypes: true })) {
      const path = join(cursor, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  try { await walk(directory); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return files.sort();
};
const hash = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
const files = await listFiles(root);
const keyed = [
  join(root, '.ka', 'project.json'), formalPath,
  join(root, '.ka', 'state', 'gallery', 'index.json'),
  join(root, '.ka', 'state', 'gallery', 'current.json'),
  join(root, '.ka', 'state', 'gallery', 'styles.json'),
].filter((path) => files.includes(path));
const formal = JSON.parse(await readFile(formalPath, 'utf8'));
const assets = Array.isArray(formal) ? formal : formal.assets ?? formal.items ?? [];
const receipts = await listFiles(receiptsRoot);
const blobs = await listFiles(blobsRoot);
const outputs = (await listFiles(outputRoot)).filter((path) => ['.png', '.jpg', '.jpeg', '.webp'].includes(extname(path).toLowerCase()));
const totalBytes = (await Promise.all(files.map((path) => stat(path)))).reduce((sum, info) => sum + info.size, 0);
console.log(JSON.stringify({
  root, counts: { formalAssets: assets.length, galleryReceipts: receipts.length, galleryBlobs: blobs.length, outputImages: outputs.length, files: files.length, bytes: totalBytes },
  hashes: Object.fromEntries(await Promise.all(keyed.map(async (path) => [relative(root, path), await hash(path)]))),
}, null, 2));
