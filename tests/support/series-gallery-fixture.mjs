import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SeriesAssetLibrary } from '../../src/server/series-assets.mjs';
import { createSeriesGalleryService } from '../../src/server/series-gallery-service.mjs';
import { createGalleryService } from '../../src/server/gallery-service.mjs';
import { makePrimaryImageGroupId } from '../../src/server/gallery/service-contracts.mjs';
import { captureProductOutputIdentity, persistProductOutputOwnership } from '../../engine/scripts/lib/image-revision/product-output-ownership.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const png2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const put = async (path, bytes) => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, bytes); };
export async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'series-gallery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('系列图库测试');
  const projects = [1, 2].map((n) => ({ projectId: `s${n}`, projectRoot: join(root, `s${n}`),
    seriesAssets: { enabled: true, seriesId: series.seriesId, seasonNumber: n } }));
  for (const project of projects) {
    await mkdir(project.projectRoot);
    await put(join(project.projectRoot, '.ka/project.json'), JSON.stringify({ projectId: project.projectId, seriesAssets: project.seriesAssets }));
  }
  const workspace = { workspaceRoot: root, listProjects: async () => projects,
    getProject: async (id) => projects.find((project) => project.projectId === id) };
  const gallery = createGalleryService({ resolveProjectRoot: async (id) => workspace.getProject(id).then((p) => p.projectRoot) });
  const service = createSeriesGalleryService({ workspace, galleryService: gallery });
  const style = await gallery.registerStyle({ projectId: 's1', style: {
    entityId: 'person-1', name: '晚礼服', description: '自由设计的礼服', assetType: 'characters', creationSource: { seasonNumber: 1 }
  } });
  const addImage = async (projectId, targetStyle, label, bytes = png) => {
    const project = await workspace.getProject(projectId);
    const imageId = `img-${hash(label)}`;
    const path = `输出/资产图/角色/${imageId}.png`;
    await put(join(project.projectRoot, path), bytes);
    await persistProductOutputOwnership({ galleryRoot: join(project.projectRoot, '.ka/state/gallery') }, {
      imageId, outputPath: path, file: { sha256: hash(bytes), size: bytes.length }
    }, await captureProductOutputIdentity(join(project.projectRoot, path)), join(project.projectRoot, path));
    await gallery.registerReceipt({ projectId, receipt: {
      version: 4, imageId, assetId: targetStyle.galleryStyleId, assetName: targetStyle.name, assetType: targetStyle.assetType,
      sourcePath: path, backend: 'builtin', originKind: 'derivation', status: 'history',
      imageOwner: { version: 1, productId: makePrimaryImageGroupId(`${targetStyle.assetType}:${targetStyle.galleryStyleId}`),
        galleryStyleId: targetStyle.galleryStyleId, purpose: 'primary' },
      sourceReference: { imageId: `img-${hash('source')}`, galleryStyleId: `style-${hash('source').slice(0, 32)}`,
        productId: makePrimaryImageGroupId('characters:source'), sha256: hash(png), size: png.length }
    } });
    return imageId;
  };
  return { root, library, series, projects, workspace, gallery, service, style, addImage };
}
