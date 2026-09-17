import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { SeriesAssetLibrary } from './series-assets.mjs';
import { readSafeJson } from './gallery/path-safety.mjs';
import { publishSeriesImage } from './storage/series-image-publication.mjs';
import { writeJsonAtomic } from './gallery/persistence.mjs';
import { assertStyleId, normalizeStyle } from './gallery/style-contracts.mjs';
import { makePrimaryImageGroupId } from './gallery/service-contracts.mjs';
import { fail } from './gallery/errors.mjs';
import { captureProductOutputIdentity, persistProductOutputOwnership } from '../../engine/scripts/lib/image-revision/product-output-ownership.mjs';
import { galleryIdentityFolder } from '../../engine/scripts/lib/gallery-output-layout.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const pathFor = (project) => join(project.projectRoot, '.ka/state/series/gallery.json');
const localId = (projectId, style) => `style-${hash(JSON.stringify([projectId, style.creationSource])).slice(0, 32)}`;
const keyFor = (style) => `${style.creationSource.projectId}:${style.galleryStyleId}`;
const categories = { characters: '角色', creatures: '生物', extras: '群演', scenes: '场景', props: '道具', external: '外部资产' };
const fileStamp = async (path) => {
  try {
    const value = await stat(path, { bigint: true });
    return `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
};

// This service consumes the same visual catalog as identity matching. Local
// intake is a durable intent, independent of screenplay use and formal IDs.
export function createSeriesGalleryService({ workspace, galleryService, acceptFormal = null }) {
  const library = new SeriesAssetLibrary(workspace.workspaceRoot);
  const projectFor = async (id) => {
    const project = await workspace.getProject(id);
    if (!project.seriesAssets?.enabled) fail('SERIES_DISABLED', '当前项目未开启跨季管理', { status: 409 });
    return project;
  };
  const read = async (project) => {
    const state = await readSafeJson(project.projectRoot, pathFor(project), { optional: true });
    if (!state) return { version: 1, seriesId: project.seriesAssets.seriesId, entries: {} };
    if (state.version !== 1 || state.seriesId !== project.seriesAssets.seriesId
      || !state.entries || Array.isArray(state.entries)) fail('SERIES_GALLERY_STATE_INVALID', '跨季图库接入状态无效', { status: 409 });
    for (const entry of Object.values(state.entries)) normalizeStyle(entry.style);
    return state;
  };
  const save = (project, state) => writeJsonAtomic(project.projectRoot, pathFor(project), state);
  const head = async (projectId) => {
    const project = await projectFor(projectId);
    const seriesRoot = await library.path(project.seriesAssets.seriesId);
    const members = (await workspace.listProjects()).filter((member) => member.seriesAssets?.enabled
      && member.seriesAssets.seriesId === project.seriesAssets.seriesId)
      .sort((left, right) => left.projectId.localeCompare(right.projectId));
    const paths = [
      join(seriesRoot, 'library.json'),
      join(project.projectRoot, '.ka/state/gallery/index.json'),
      join(project.projectRoot, '.ka/state/gallery/current.json'),
      join(project.projectRoot, '.ka/state/gallery/styles.json'),
      join(project.projectRoot, '.ka/state/series/production.json'),
      ...members.map((member) => pathFor(member)),
    ];
    const stamps = await Promise.all(paths.map(fileStamp));
    const membership = members.map((member) => ({
      projectId: member.projectId,
      seriesId: member.seriesAssets.seriesId,
      seasonNumber: member.seriesAssets.seasonNumber,
    }));
    return { version: 1, projectId, generation: hash(JSON.stringify({ membership, stamps })) };
  };
  const publish = async (project) => {
    const catalog = await galleryService.listStyles({ projectId: project.projectId });
    const shared = await library.read(project.seriesAssets.seriesId);
    const usage = shared.seasons.filter((season) => season.projectId === project.projectId).at(-1);
    // Establish reviewed formal entity mappings before publishing free styles.
    for (const style of [...catalog.styles].sort((a, b) => Number(Boolean(b.currentFormalBinding)) - Number(Boolean(a.currentFormalBinding)))) {
      const binding = usage?.assets.find((item) => item.assetId === style.currentFormalBinding?.assetId);
      const historical = shared.visuals.find((item) => item.visualId === binding?.visualId);
      if (historical && historical.sourceProjectId !== project.projectId) {
        if (historical.galleryStyle) await galleryService.attachSharedSource({ projectId: project.projectId,
          galleryStyleId: style.galleryStyleId, source: historical.galleryStyle });
        continue;
      }
      if (style.creationSource.projectId !== project.projectId) continue;
      let image = null; let bytes = null;
      const current = style.images.find((item) => item.imageId === style.currentImageId
        && item.outputPurpose === 'primary' && item.integrityStatus === 'available'
        && ['root', 'ok'].includes(item.lineageStatus));
      if (current) {
        const source = await galleryService.getRevisionSource({ projectId: project.projectId, imageId: current.imageId });
        if (source.originKind !== 'cross_season') {
          bytes = (await galleryService.readImage({ projectId: project.projectId, imageId: current.imageId })).bytes;
          image = { galleryImageId: current.imageId, sha256: source.sha256, prompt: source.prompt,
            promptSource: source.promptSource, createdAt: source.createdAt };
        }
      }
      const published = await library.publishGalleryStyle({ seriesId: project.seriesAssets.seriesId, projectId: project.projectId,
        style: { ...style, creationSource: { ...style.creationSource,
          seasonNumber: style.creationSource.seasonNumber ?? project.seriesAssets.seasonNumber } }, image, bytes });
      if (published.galleryStyle.firstFormalBinding && !style.firstFormalBinding) {
        await galleryService.attachSharedSource({ projectId: project.projectId,
          galleryStyleId: style.galleryStyleId, source: published.galleryStyle });
      }
    }
  };
  const ingest = async (project, state, entry, visual) => {
    if (!entry.pending && !visual.currentImage) return;
    if (!entry.pending) {
      const imageId = `img-${hash(randomUUID())}`;
      const style = entry.style;
      const folder = galleryIdentityFolder({ subject: style.entityName ?? style.name, form: style.name,
        entityId: style.entityId, styleId: style.galleryStyleId });
      entry.pending = { image: visual.currentImage, imageId,
        createdAt: new Date().toISOString(),
        relativePath: `输出/资产图/${categories[style.assetType]}/${folder}/${imageId}.png` };
      await save(project, state);
    }
    const pending = entry.pending;
    const bytes = await library.readImage(project.seriesAssets.seriesId, pending.image.imageId);
    const style = entry.style;
    const assetKey = `${style.assetType}:${style.galleryStyleId}`;
    const relativePath = pending.relativePath ?? `输出/资产图/跨季接图/${style.galleryStyleId}/${pending.imageId}.png`;
    const target = join(project.projectRoot, relativePath);
    await publishSeriesImage(project.projectRoot, target, bytes);
    await persistProductOutputOwnership({ galleryRoot: join(project.projectRoot, '.ka/state/gallery') }, {
      imageId: pending.imageId, outputPath: relativePath, file: { sha256: pending.image.sha256, size: bytes.length }
    }, await captureProductOutputIdentity(target), target);
    await galleryService.registerReceipt({ projectId: project.projectId, receipt: {
      version: 5, imageId: pending.imageId, assetId: style.galleryStyleId, assetType: style.assetType,
      assetName: style.name, assetKey, sourcePath: relativePath,
      imageOwner: { version: 1, productId: makePrimaryImageGroupId(assetKey), galleryStyleId: style.galleryStyleId, purpose: 'primary' },
      crossSeasonSource: { projectId: style.creationSource.projectId, galleryStyleId: style.creationSource.galleryStyleId,
        imageId: pending.image.galleryImageId, sha256: pending.image.sha256 },
      backend: 'imported', originKind: 'cross_season', status: 'history', createdAt: pending.createdAt,
      prompt: pending.image.prompt ?? '', promptSource: pending.image.prompt ? pending.image.promptSource ?? 'exact' : 'unavailable'
    } });
    const local = await galleryService.getStyle({ projectId: project.projectId, galleryStyleId: style.galleryStyleId });
    if (local.currentImageId !== pending.imageId) await galleryService.setCurrent({ projectId: project.projectId,
      imageId: pending.imageId, operationId: hash(`series-gallery:${pending.imageId}`).slice(0, 32) });
    entry.adoptedSourceImageId = pending.image.galleryImageId;
    entry.localImageId = pending.imageId;
    entry.pending = null;
    await save(project, state);
  };
  const sync = async (projectId) => {
    const project = await projectFor(projectId);
    await publish(project);
    const state = await read(project);
    const data = await library.read(project.seriesAssets.seriesId);
    for (const entry of Object.values(state.entries)) {
      const visual = data.visuals.find((item) => item.galleryStyle && keyFor(item.galleryStyle) === entry.sourceKey);
      if (!visual) continue;
      let local = (await galleryService.listStyles({ projectId })).styles.find((style) => style.galleryStyleId === entry.style.galleryStyleId);
      if (!local) {
        await galleryService.registerSharedStyle({ projectId, style: entry.style });
        local = await galleryService.getStyle({ projectId, galleryStyleId: entry.style.galleryStyleId });
      }
      if (visual.galleryStyle.firstFormalBinding && !entry.style.firstFormalBinding) {
        await galleryService.attachSharedSource({ projectId, galleryStyleId: entry.style.galleryStyleId, source: visual.galleryStyle });
        entry.style = { ...entry.style, firstFormalBinding: visual.galleryStyle.firstFormalBinding };
        await save(project, state);
      }
      if (entry.pending || !entry.adoptedSourceImageId && !local.currentImageId) await ingest(project, state, entry, visual);
    }
  };
  const list = async (projectId) => {
    const project = await projectFor(projectId);
    const state = await read(project);
    const data = await library.read(project.seriesAssets.seriesId);
    const local = (await galleryService.listStyles({ projectId })).styles;
    const production = await readSafeJson(project.projectRoot, join(project.projectRoot, '.ka/state/series/production.json'), { optional: true });
    const seriesProjects = (await workspace.listProjects()).filter((member) => member.seriesAssets?.enabled
      && member.seriesAssets.seriesId === project.seriesAssets.seriesId);
    const intakes = await Promise.all(seriesProjects.map(async (member) => ({ project: member, state: await read(member) })));
    const styles = data.visuals.filter((visual) => visual.galleryStyle).map((visual) => {
      const style = visual.galleryStyle;
      const entry = state.entries[keyFor(style)];
      const own = style.creationSource.projectId === projectId;
      const localStyle = local.find((item) => item.galleryStyleId === (own ? style.galleryStyleId : entry?.style.galleryStyleId))
        ?? local.find((item) => item.creationSource.projectId === style.creationSource.projectId
          && item.creationSource.galleryStyleId === style.galleryStyleId);
      const formalState = production?.assets?.[localStyle?.currentFormalBinding?.assetId];
      const used = new Map();
      if (style.creationSource.seasonNumber) used.set(style.creationSource.projectId, {
        projectId: style.creationSource.projectId, seasonNumber: style.creationSource.seasonNumber,
      });
      for (const season of data.seasons) if (season.assets.some((asset) => asset.visualId === visual.visualId)) {
        used.set(season.projectId, { projectId: season.projectId, seasonNumber: season.seasonNumber });
      }
      for (const intake of intakes) if (intake.state.entries[keyFor(style)]) {
        used.set(intake.project.projectId, { projectId: intake.project.projectId, seasonNumber: intake.project.seriesAssets.seasonNumber });
      }
      return { ...style, localStyleId: localStyle?.galleryStyleId ?? null, localImageId: localStyle?.currentImageId ?? null,
        usedSeasons: [...used.values()].sort((a, b) => a.seasonNumber - b.seasonNumber),
        currentImageId: visual.currentImage?.galleryImageId ?? null, sharedImageId: visual.currentImage?.imageId ?? null,
        sourceUpdated: Boolean(formalState?.sourceUpdated || entry && visual.currentImage && entry.adoptedSourceImageId !== visual.currentImage.galleryImageId
          && (entry.adoptedSourceImageId || localStyle?.currentImageId)),
        waiting: Boolean(formalState?.status === 'waiting_source' || entry && !entry.adoptedSourceImageId && !localStyle?.currentImageId), owned: own };
    });
    return { version: 1, projectId, generation: (await head(projectId)).generation, styles };
  };
  const take = async (projectId, input) => {
    assertStyleId(input?.galleryStyleId);
    if (!['take', 'accept'].includes(input.action)) fail('SERIES_GALLERY_REQUEST_INVALID', '请选择接入或接受更新', { status: 422 });
    const project = await projectFor(projectId);
    const data = await library.read(project.seriesAssets.seriesId);
    const visual = data.visuals.find((item) => item.galleryStyle?.galleryStyleId === input.galleryStyleId);
    if (!visual) fail('SERIES_STYLE_NOT_FOUND', '系列造型不存在', { status: 404 });
    const source = visual.galleryStyle;
    if (source.creationSource.projectId === projectId) fail('SERIES_STYLE_ALREADY_LOCAL', '该造型由本季创建', { status: 409 });
    const formal = (await galleryService.listStyles({ projectId })).styles.find((item) => item.currentFormalBinding
      && item.creationSource.projectId === source.creationSource.projectId && item.creationSource.galleryStyleId === source.galleryStyleId);
    if (formal) {
      if (input.action === 'accept') {
        if (!acceptFormal || visual.currentImage?.galleryImageId !== input.expectedSourceImageId) fail('SERIES_SOURCE_CHANGED', '来源已更新，请刷新后选择', { status: 409 });
        await acceptFormal(projectId, formal.currentFormalBinding.assetId, input.expectedSourceImageId);
      }
      return list(projectId);
    }
    const state = await read(project);
    const key = keyFor(source);
    let entry = state.entries[key];
    if (input.action === 'accept') {
      if (!entry || !input.expectedSourceImageId) fail('SERIES_GALLERY_REQUEST_INVALID', '接受更新需要已接入造型和来源版本', { status: 422 });
      if (entry.adoptedSourceImageId === input.expectedSourceImageId && !entry.pending) return list(projectId);
      if (visual.currentImage?.galleryImageId !== input.expectedSourceImageId) fail('SERIES_SOURCE_CHANGED', '来源已再次更新，请刷新后选择', { status: 409 });
    }
    if (!entry) {
      entry = { sourceKey: key, style: normalizeStyle({ ...source, galleryStyleId: localId(projectId, source) }),
        adoptedSourceImageId: null, localImageId: null, pending: null };
      state.entries[key] = entry;
      await save(project, state);
    }
    await galleryService.registerSharedStyle({ projectId, style: entry.style });
    const local = await galleryService.getStyle({ projectId, galleryStyleId: entry.style.galleryStyleId });
    if (entry.pending || input.action === 'accept' || !entry.adoptedSourceImageId && !local.currentImageId) await ingest(project, state, entry, visual);
    return list(projectId);
  };
  return { sync, head, list, take };
}
