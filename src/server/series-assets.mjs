import { randomUUID, createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readFile, readdir, lstat } from 'node:fs/promises';
import { publishSeriesImage } from './storage/series-image-publication.mjs';
import { join } from 'node:path';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import { withMergePartitionPublication } from './screenplay-pipeline/merge-lock-execution.mjs';
import { assertSafeTargetChain } from './software-workspace/path-safety.mjs';
import { jsonSha256 } from './screenplay-pipeline/episode-candidate-schema.mjs';
import { fail } from './screenplay-pipeline/contracts.mjs';
import { publishJsonExclusive } from '../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { validatePngBytes } from '../../engine/scripts/lib/pipeline-runtime/image-validation.mjs';

const ID = /^series-[a-f0-9-]{36}$/u;
const publicationScope = new AsyncLocalStorage();

// Re-entrance is scoped to this async operation, never to the process or library instance.
export const withSeriesPublication = async (workspaceRoot, seriesId, operation) => {
  const path = await new SeriesAssetLibrary(workspaceRoot).path(seriesId);
  const lockPath = join(path, 'publication.lock');
  const held = publicationScope.getStore();
  if (held?.has(lockPath)) return operation();
  return withMergePartitionPublication(lockPath, () => publicationScope.run(
    new Set([...(held ?? []), lockPath]), operation
  ));
};

export const assertSeriesSnapshotCompatible = (current, snapshot, assets) => {
  const confirmed = assets.filter((asset) => asset.decision !== 'pending');
  const affected = new Set(confirmed.flatMap((asset) => asset.entityId ? [asset.entityId] : []));
  const shape = (data, id) => ({ entity: data.entities.find((item) => item.entityId === id),
    visuals: data.visuals.filter((item) => item.entityId === id).map(({ images, ...visual }) => visual) });
  const changed = [...affected].filter((id) => jsonSha256(shape(current, id)) !== jsonSha256(shape(snapshot, id)));
  const names = new Set(confirmed.filter((asset) => !asset.entityId).flatMap((asset) => [asset.entityName,
    ...(asset.aliases ?? []).map((alias) => alias.name)]).filter(Boolean).map((name) => name.normalize('NFKC').trim()));
  if (current.revision !== snapshot.revision && current.entities.some((entity) =>
    !snapshot.entities.some((old) => old.entityId === entity.entityId)
    && [entity.name, ...entity.aliases.map((alias) => alias.name)].some((name) => names.has(name.normalize('NFKC').trim())))) {
    fail('SERIES_RECHECK_REQUIRED', '系列库已新增对象，请重新核对本季拟新增项');
  }
  if (changed.length) fail('SERIES_RECHECK_REQUIRED', `以下实体已更新，需要重新核对：${changed.join('、')}`);
};
export const normalizeSeriesSettings = (input = { enabled: false }) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || typeof input.enabled !== 'boolean'
    || Object.keys(input).some((key) => !['enabled', 'seriesId', 'seasonNumber'].includes(key))) {
    fail('SERIES_SETTINGS_INVALID', '跨季设置无效');
  }
  if (!input.enabled) return { enabled: false, seriesId: null, seasonNumber: null };
  if (!ID.test(input.seriesId ?? '') || !Number.isSafeInteger(input.seasonNumber)
    || input.seasonNumber < 1 || input.seasonNumber > 10000) {
    fail('SERIES_SETTINGS_INVALID', '请选择系列并填写有效季编号');
  }
  return { enabled: true, seriesId: input.seriesId, seasonNumber: input.seasonNumber };
};

export class SeriesAssetLibrary {
  constructor(workspaceRoot) { this.workspaceRoot = workspaceRoot; this.root = join(workspaceRoot, 'series-assets'); }
  async path(seriesId) {
    if (!ID.test(seriesId ?? '')) fail('SERIES_ID_INVALID', '系列编号无效');
    const path = join(this.root, seriesId);
    await assertSafeTargetChain(this.workspaceRoot, path, '系列资产库');
    return path;
  }
  async list() {
    await assertSafeTargetChain(this.workspaceRoot, this.root, '系列资产库');
    let entries;
    try { entries = await readdir(this.root); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return Promise.all(entries.filter((id) => ID.test(id)).map(async (id) => {
      const data = await this.read(id);
      return { seriesId: data.seriesId, name: data.name, revision: data.revision };
    }));
  }
  async create(name, requestedId = null) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 200) fail('SERIES_NAME_INVALID', '系列名称无效');
    const seriesId = requestedId ?? `series-${randomUUID()}`;
    const path = await this.path(seriesId);
    await mkdir(path, { recursive: true });
    await assertSafeTargetChain(this.workspaceRoot, path, '系列资产库');
    const data = { version: 1, seriesId, name: name.trim(), revision: 0, entities: [], visuals: [], seasons: [], evidence: {} };
    try { await publishJsonExclusive(join(path, 'library.json'), data); }
    catch (error) {
      if (error.code !== 'EEXIST' || !requestedId) throw error;
      return this.read(seriesId);
    }
    return data;
  }
  async read(seriesId) {
    const path = join(await this.path(seriesId), 'library.json');
    await assertSafeTargetChain(this.workspaceRoot, path, '系列资产库');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) fail('SERIES_STATE_INVALID', '系列库不是有界普通文件');
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (data.version !== 1 || data.seriesId !== seriesId || !Number.isSafeInteger(data.revision)
      || !Array.isArray(data.entities) || !Array.isArray(data.visuals) || !Array.isArray(data.seasons)
      || !data.evidence || typeof data.evidence !== 'object') fail('SERIES_STATE_INVALID', '系列库结构无效');
    return data;
  }
  async snapshot(settings) {
    const normalized = normalizeSeriesSettings(settings);
    // OFF is an I/O boundary, not merely a filter on results.
    return normalized.enabled ? this.read(normalized.seriesId) : null;
  }
  async archiveSource(seriesId, document) {
    if (!/^[a-f0-9]{64}$/u.test(document?.sourceFingerprint ?? '')) fail('SERIES_SOURCE_INVALID', '原文版本无效');
    const root = join(await this.path(seriesId), 'sources');
    await assertSafeTargetChain(this.workspaceRoot, root, '系列原文归档');
    await mkdir(root, { recursive: true });
    const path = join(root, `${document.sourceFingerprint}.json`);
    const value = { sourceFingerprint: document.sourceFingerprint, normalizedText: document.normalizedText,
      episodes: document.episodes, textHash: jsonSha256(document.normalizedText) };
    try { await publishJsonExclusive(path, value); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = await this.readSource(seriesId, document.sourceFingerprint);
      if (jsonSha256(previous) !== jsonSha256(value)) fail('SERIES_SOURCE_CONFLICT', '同一原文版本内容发生冲突');
    }
  }
  async readSource(seriesId, fingerprint) {
    if (!/^[a-f0-9]{64}$/u.test(fingerprint ?? '')) fail('SERIES_SOURCE_INVALID', '原文版本无效');
    const path = join(await this.path(seriesId), 'sources', `${fingerprint}.json`);
    await assertSafeTargetChain(this.workspaceRoot, path, '系列原文归档');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) fail('SERIES_SOURCE_INVALID', '原文归档无效');
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (value.sourceFingerprint !== fingerprint || value.textHash !== jsonSha256(value.normalizedText)) fail('SERIES_SOURCE_INVALID', '原文归档校验失败');
    return value;
  }
  async addImage({ seriesId, visualId, visualVersion, bytes, styleId, projectId, sealId, assetId }) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 8 || bytes.length > 32 * 1024 * 1024
      || !validatePngBytes(bytes)
      || !['anime', 'cg', 'live-action'].includes(styleId)) fail('SERIES_IMAGE_INVALID', '只允许有效风格下的有界 PNG 图片');
    const path = await this.path(seriesId);
    return withSeriesPublication(this.workspaceRoot, seriesId, async () => {
      const data = await this.read(seriesId);
      const visual = data.visuals.find((item) => item.visualId === visualId && item.version === visualVersion);
      const usage = data.seasons.find((season) => season.projectId === projectId && season.sealId === sealId)?.assets
        .find((item) => item.assetId === assetId && item.visualId === visualId && item.visualVersion === visualVersion);
      if (!visual || !usage) fail('SERIES_IMAGE_INVALID', '图片必须属于本季已确认的视觉引用');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const imageId = `image-${sha256}`;
      const directory = join(path, 'images');
      await assertSafeTargetChain(this.workspaceRoot, directory, '系列图片');
      await mkdir(directory, { recursive: true });
      const target = join(directory, `${sha256}.png`);
      await assertSafeTargetChain(this.workspaceRoot, target, '系列图片');
      await publishSeriesImage(this.workspaceRoot, target, bytes);
      if (!visual.images.some((image) => image.imageId === imageId && image.styleId === styleId)) {
        visual.images.push({ imageId, styleId, sha256 });
      }
      // Pin only this season's art reference. Older seasons keep their previous image.
      usage.images ??= {};
      usage.images[styleId] = imageId;
      data.revision++;
      await writeJsonFileAtomic(join(path, 'library.json'), data);
      return { imageId, styleId, sha256 };
    });
  }
  async readImage(seriesId, imageId) {
    if (!/^image-[a-f0-9]{64}$/u.test(imageId ?? '')) fail('SERIES_IMAGE_INVALID', '图片编号无效');
    const data = await this.read(seriesId);
    const entry = data.visuals.flatMap((visual) => visual.images).find((image) => image.imageId === imageId);
    if (!entry) fail('SERIES_IMAGE_INVALID', '该图片不属于系列库');
    const path = join(await this.path(seriesId), 'images', `${entry.sha256}.png`);
    await assertSafeTargetChain(this.workspaceRoot, path, '系列图片');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) fail('SERIES_IMAGE_INVALID', '系列图片文件无效');
    const bytes = await readFile(path);
    if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256 || !validatePngBytes(bytes)) fail('SERIES_IMAGE_INVALID', '系列图片校验失败');
    return bytes;
  }
  async publishGalleryStyle({ seriesId, projectId, style, image = null, bytes = null }) {
    if (style.creationSource.projectId !== projectId) fail('SERIES_STYLE_AUTHORITY', '只有创作来源可以发布造型');
    return withSeriesPublication(this.workspaceRoot, seriesId, async () => {
      const data = await this.read(seriesId);
      const before = JSON.stringify(data);
      let visual = data.visuals.find((item) => item.galleryStyle?.creationSource.projectId === projectId
        && item.galleryStyle.galleryStyleId === style.galleryStyleId);
      visual ??= data.visuals.find((item) => item.sourceProjectId === projectId
        && item.sourceAssetId === style.currentFormalBinding?.assetId && !item.retired);
      if (!visual) {
        const entityId = data.visuals.find((item) => item.galleryStyle?.creationSource.projectId === projectId
          && item.galleryStyle.localEntityId === style.entityId)?.entityId ?? style.entityId;
        if (!data.entities.some((item) => item.entityId === entityId)) data.entities.push({
          entityId, name: style.entity.name, category: style.assetType, aliases: []
        });
        visual = { visualId: `visual-${style.galleryStyleId.slice(6)}`, version: 1, entityId,
          sourceProjectId: projectId, sourceSeasonNumber: style.creationSource.seasonNumber,
          sourceAssetId: style.firstFormalBinding?.assetId ?? null, images: [], evidenceIds: [] };
        data.visuals.push(visual);
      }
      const firstFormalBinding = visual.galleryStyle?.firstFormalBinding ?? style.firstFormalBinding;
      visual.galleryStyle = { galleryStyleId: style.galleryStyleId, entityId: visual.entityId,
        localEntityId: style.entityId, name: style.name, description: style.description, assetType: style.assetType,
        entityName: style.entity.name, creationSource: style.creationSource, firstFormalBinding,
        sourceReference: style.sourceReference, createdAt: style.createdAt };
      if (!style.firstFormalBinding) { visual.name = style.name; visual.scriptSetting = style.description; }
      // Shared availability follows the source's adopted primary, never a candidate or a local copy.
      if (image && bytes) {
        if (!Buffer.isBuffer(bytes) || bytes.length > 32 * 1024 * 1024 || !validatePngBytes(bytes)
          || createHash('sha256').update(bytes).digest('hex') !== image.sha256) fail('SERIES_IMAGE_INVALID', '造型主图校验失败');
        const directory = join(await this.path(seriesId), 'images');
        await assertSafeTargetChain(this.workspaceRoot, directory, '系列主图');
        await mkdir(directory, { recursive: true });
        const target = join(directory, `${image.sha256}.png`);
        await assertSafeTargetChain(this.workspaceRoot, target, '系列主图');
        await publishSeriesImage(this.workspaceRoot, target, bytes);
        const published = { ...image, imageId: `image-${image.sha256}`, styleId: image.styleId ?? 'anime' };
        if (!visual.images.some((item) => item.imageId === published.imageId)) visual.images.push(published);
        visual.currentImage = published;
        visual.galleryImageId = image.galleryImageId;
        visual.provisional = false;
      } else { delete visual.currentImage; delete visual.galleryImageId; }
      if (JSON.stringify(data) !== before) {
        data.revision++;
        await writeJsonFileAtomic(join(await this.path(seriesId), 'library.json'), data);
      }
      return visual;
    });
  }
  async pinImage({ seriesId, projectId, sealId, assetId, imageId, styleId }) {
    return withSeriesPublication(this.workspaceRoot, seriesId, async () => {
      const data = await this.read(seriesId);
      const usage = data.seasons.find((season) => season.projectId === projectId && season.sealId === sealId)
        ?.assets.find((asset) => asset.assetId === assetId);
      const visual = data.visuals.find((item) => item.visualId === usage?.visualId && item.version === usage?.visualVersion);
      if (!visual?.images.some((image) => image.imageId === imageId && image.styleId === styleId)) fail('SERIES_IMAGE_INVALID', '图片不属于本季引用的视觉及风格');
      await this.readImage(seriesId, imageId);
      usage.images ??= {};
      usage.images[styleId] = imageId;
      data.revision++;
      await writeJsonFileAtomic(join(await this.path(seriesId), 'library.json'), data);
      return usage;
    });
  }
  async publish({ settings, snapshot, projectId, sealId, assets, evidence = {} }) {
    settings = normalizeSeriesSettings(settings);
    if (!settings.enabled) return null;
    if (!snapshot || snapshot.seriesId !== settings.seriesId) fail('SERIES_SNAPSHOT_INVALID', '缺少本次运行的系列库快照');
    const path = await this.path(settings.seriesId);
    return withSeriesPublication(this.workspaceRoot, settings.seriesId, async () => {
      const current = await this.read(settings.seriesId);
      const previous = current.seasons.find((season) => season.projectId === projectId && season.sealId === sealId);
      if (previous) return previous;
      assertSeriesSnapshotCompatible(current, snapshot, assets);
      const entityIds = new Map();
      const usage = [];
      for (const asset of assets) {
        if (asset.decision === 'pending') continue;
        let entityId = asset.entityId || entityIds.get(asset.entityKey);
        if (!entityId) {
          entityId = `entity-${randomUUID()}`;
          current.entities.push({ entityId, category: asset.category, name: asset.entityName, aliases: asset.aliases ?? [] });
          entityIds.set(asset.entityKey, entityId);
        }
        const entity = current.entities.find((item) => item.entityId === entityId);
        if (!entity || entity.category !== asset.category) fail('SERIES_ENTITY_INVALID', '系列实体归属无效');
        for (const alias of asset.aliases ?? []) {
          if (!entity.aliases.some((previous) => jsonSha256(previous) === jsonSha256(alias))) entity.aliases.push(alias);
        }
        for (const field of ['identityFacts', 'relationships', 'evidenceScopes', 'factProjectionScopes']) {
          if (!Array.isArray(asset[field])) continue;
          entity[field] = [...new Map([...(entity[field] ?? []), ...asset[field]].map(value => [jsonSha256(value), value])).values()];
        }
        if (asset.entityEvidenceIds?.length) entity.evidenceIds = [...new Set([...(entity.evidenceIds ?? []), ...asset.entityEvidenceIds])];
        let visual;
        if (asset.decision === 'reuse') {
          visual = current.visuals.find((item) => item.visualId === asset.visualId && item.version === asset.visualVersion);
          if (!visual || visual.entityId !== entityId) fail('SERIES_VISUAL_INVALID', '复用视觉不属于该实体或版本不存在');
        } else if (asset.decision === 'new') {
          visual = { visualId: `visual-${randomUUID()}`, entityId, version: 1,
            sourceProjectId: projectId, sourceSeasonNumber: settings.seasonNumber, sourceAssetId: asset.assetId,
            name: asset.assetName, scriptSetting: asset.scriptSetting,
            ...(typeof asset.productionNotes === 'string' ? { productionNotes: asset.productionNotes } : {}),
            ...(asset.defaultAssessment ? { defaultAssessment: structuredClone(asset.defaultAssessment),
              isDefault: asset.defaultAssessment.status === 'default' } : {}),
            evidenceIds: asset.evidenceIds ?? [], images: [] };
          current.visuals.push(visual);
        } else fail('SERIES_DECISION_INVALID', '系列归属尚未确认');
        usage.push({ assetId: asset.assetId, entityId, visualId: visual.visualId, visualVersion: visual.version,
          images: asset.images ?? {} });
      }
      for (const [key, value] of Object.entries(evidence)) {
        if (current.evidence[key] && jsonSha256(current.evidence[key]) !== jsonSha256(value)) fail('SERIES_EVIDENCE_CONFLICT', '证据编号冲突');
        current.evidence[key] = value;
      }
      for (const entity of current.entities) if (entity.relationships) entity.relationships = entity.relationships.map(fact => {
        if (fact.scope?.sealId !== sealId || fact.scope?.projectId !== projectId || !Object.hasOwn(fact, 'targetEntityKey')) return fact;
        const { targetEntityKey, ...stored } = fact;
        return { ...stored, targetEntityId: stored.targetEntityId || entityIds.get(targetEntityKey) || null };
      });
      const season = { projectId, seasonNumber: settings.seasonNumber, sealId, assets: usage };
      current.seasons.push(season);
      current.revision += 1;
      await writeJsonFileAtomic(join(path, 'library.json'), current);
      return season;
    });
  }
}
