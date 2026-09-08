import { createHash } from 'node:crypto';
import { lstat, realpath, mkdir, open, unlink, rmdir } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fail } from './gallery/errors.mjs';

const categories = Object.freeze({ characters: '角色', extras: '群演', scenes: '场景', props: '道具', creatures: '生物', external: '未分类' });
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const assertDirectory = async (path) => {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) {
    fail('GALLERY_EXPORT_DIRECTORY_CHANGED', '交付目录在导出期间变为链接或发生变化，已停止写入', { status: 409 });
  }
};
const safeName = (name, label) => {
  if (typeof name !== 'string' || !name.trim() || name.length > 180 || /[<>:"/\\|?*\x00-\x1f]/u.test(name)
    || /[. ]$/u.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)
    || ['.', '..'].includes(name)) fail('GALLERY_EXPORT_NAME_INVALID', `${label}不能用作交付文件名：${name}`, { status: 422 });
  return name;
};

// Resolve the complete season catalog, never a filtered/paged UI list or output mirror.
export async function planGalleryDelivery({ projectId, projectName, galleryService }) {
  const folderName = safeName(projectName, '项目名称');
  const { styles } = await galleryService.listStyles({ projectId });
  const files = [];
  const targets = new Set();
  const images = new Set();
  for (const style of styles) {
    for (const image of style.images) {
      if (!image.isCurrent || image.outputPurpose === 'primary' && image.imageId !== style.currentImageId) continue;
      if (images.has(image.imageId)) fail('GALLERY_EXPORT_IDENTITY_CONFLICT', `图片被多个造型引用：${style.name}`, { status: 409 });
      images.add(image.imageId);
      const source = await galleryService.getRevisionSource({ projectId, imageId: image.imageId });
      const extension = extname(source.sourcePath).toLowerCase();
      // Gallery storage currently validates PNG blobs. Never rename converted bytes to the original upload extension.
      if (extension !== '.png') fail('GALLERY_EXPORT_FORMAT_INVALID', `图库原图格式无法确认：${style.name}`, { status: 409 });
      const category = style.currentFormalBinding?.assetType ?? style.assetType;
      const directory = categories[category] ?? '未分类';
      const assetId = style.assetId;
      const name = safeName(source.binding ? source.effectiveAssetName : style.name, '资产名称');
      const purpose = image.outputPurpose === 'primary' ? null
        : safeName(image.derivation?.savedPreset?.outputPurpose ?? image.derivation?.presetTitle ?? image.outputPurpose, '补充图片用途');
      const filename = safeName(`${assetId ? `${safeName(assetId, '资产编号')}_` : ''}${name}${purpose ? `-${purpose}` : ''}${extension}`, '图片文件名');
      const relativePath = join(directory, filename);
      const key = relativePath.normalize('NFC').toLocaleLowerCase('en-US');
      if (targets.has(key)) fail('GALLERY_EXPORT_FILE_CONFLICT', `交付文件重名：${directory}/${filename}。请修正资产名称或补充图片用途后重试。`, { status: 409 });
      targets.add(key);
      files.push({ imageId: image.imageId, relativePath, sha256: source.sha256, size: source.size });
    }
  }
  if (!files.length) fail('GALLERY_EXPORT_EMPTY', '本季图库还没有可交付的已采用图片', { status: 409 });
  return { projectId, folderName, files };
}

export async function exportGalleryDelivery({ projectId, projectName, galleryService, destinationRoot }) {
  if (typeof destinationRoot !== 'string' || !isAbsolute(destinationRoot)) fail('GALLERY_EXPORT_DIRECTORY_INVALID', '请选择有效的交付文件夹');
  const selected = resolve(destinationRoot);
  const info = await lstat(selected).catch(() => null);
  const parent = info?.isDirectory() && !info.isSymbolicLink() ? await realpath(selected) : null;
  if (!parent) fail('GALLERY_EXPORT_DIRECTORY_INVALID', '选择的交付目录不可用或是链接');
  const plan = await planGalleryDelivery({ projectId, projectName, galleryService });
  const target = join(parent, plan.folderName);
  if (relative(parent, target) !== plan.folderName) fail('GALLERY_EXPORT_DIRECTORY_INVALID', '交付目录越界');
  if (await lstat(target).catch((error) => { if (error.code === 'ENOENT') return null; throw error; })) {
    fail('GALLERY_EXPORT_DIRECTORY_EXISTS', `交付位置已存在“${plan.folderName}”，请选择其他目录或先移走该文件夹；不会覆盖或合并。`, { status: 409 });
  }
  const createdFiles = [], createdDirectories = [];
  try {
    await assertDirectory(parent);
    // Exclusive project directory creation also rejects a concurrent export.
    await mkdir(target); createdDirectories.push(target);
    for (const directory of Object.values(categories)) {
      await assertDirectory(parent); await assertDirectory(target);
      const path = join(target, directory); await mkdir(path); createdDirectories.push(path);
    }
    for (const file of plan.files) {
      const { bytes } = await galleryService.readImage({ projectId, imageId: file.imageId });
      if (bytes.length !== file.size || hash(bytes) !== file.sha256) fail('GALLERY_EXPORT_SOURCE_CHANGED', `图库原图发生变化：${basename(file.relativePath)}`, { status: 409 });
      const path = join(target, file.relativePath);
      await assertDirectory(parent); await assertDirectory(target); await assertDirectory(dirname(path));
      const handle = await open(path, 'wx'); createdFiles.push(path);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    }
  } catch (error) {
    // Only remove this invocation's known files and empty directories; never recursively delete user content.
    for (const path of createdFiles.reverse()) await (async () => {
      await assertDirectory(parent); await assertDirectory(target); await assertDirectory(dirname(path)); await unlink(path);
    })().catch(() => {});
    for (const path of createdDirectories.reverse()) await (async () => {
      await assertDirectory(parent); await assertDirectory(target); await rmdir(path);
    })().catch(() => {});
    if (error.code === 'EEXIST') fail('GALLERY_EXPORT_FILE_CONFLICT', '交付位置在导出期间出现同名文件或文件夹，未覆盖', { status: 409 });
    throw error;
  }
  return { projectId, directory: target, fileCount: plan.files.length, files: plan.files.map(({ relativePath }) => relativePath) };
}
