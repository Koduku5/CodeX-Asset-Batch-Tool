import { installGalleryBlob } from './blob-store.mjs';
import { IMAGE_OUTPUT_RELATIVE_ROOT, TYPE_DIRECTORIES } from './constants.mjs';
import { fail } from './errors.mjs';
import {
  preserveCurrentState,
  readCurrentState,
  storeImmutableReceipt
} from './gallery-index.mjs';
import { activeTrashedImageIds, writeBindingState } from './lifecycle-state.mjs';
import { makeAssetKey, makeImportedImageId, normalizeReceipt } from './receipt-contracts.mjs';
import { assertProjectId, findReceipt, normalizeClock } from './service-contracts.mjs';
import { readGalleryOutputLayout } from '../../../engine/scripts/lib/gallery-output-layout.mjs';

const assertExternalAssetNotTrashed = (context, rawReceipts, assetKey) => {
  const trashedImageIds = activeTrashedImageIds(context.lifecycle.trash);
  if ([...rawReceipts.values()].some((receipt) => (
    receipt.assetKey === assetKey && trashedImageIds.has(receipt.imageId)
  ))) {
    fail('GALLERY_IMAGE_IN_TRASH', '回收站中的外部图片不能变更资产绑定', { status: 409 });
  }
};

export const createGalleryExternalAssetOperations = ({
  serializeWithCacheSafety,
  prepare,
  runWithRootCheckpoint,
  invalidateChangedRoot,
  reconcileAndCache,
  assertRootIdentityUnchanged,
  readVerifiedPng,
  loadAllRawReceipts,
  clock,
  contextWithLifecycle,
  rebuildAndCache,
  publicMutationResult,
  publishImportedOutput,
  assertImagesNotReferencedByActiveWork
}) => {
  const importExternalImage = async ({
    projectId,
    importId,
    sourceName,
    normalizedSourcePath,
    target = null
  } = {}) => {
    const id = assertProjectId(projectId);
    if (typeof importId !== 'string' || !/^[a-f0-9]{32}$/u.test(importId)) {
      fail('INVALID_GALLERY_IMPORT_ID', 'importId 无效');
    }
    const normalizedName = typeof sourceName === 'string' ? sourceName.normalize('NFC').trim() : '';
    if (!normalizedName || normalizedName.length > 255 || /[\u0000-\u001f\u007f]/u.test(normalizedName)) {
      fail('INVALID_GALLERY_IMPORT_NAME', '导入图片原始文件名无效');
    }
    return serializeWithCacheSafety(id, async (prepared) => {
      return runWithRootCheckpoint(prepared, async () => {
        invalidateChangedRoot(id, prepared);
        let context = await reconcileAndCache(prepared, { allowStored: true });
        const checkpoint = () => assertRootIdentityUnchanged(context);
        const staged = await readVerifiedPng(context.projectRoot, normalizedSourcePath);
        await checkpoint();
        const externalAssetId = `external-${importId}`;
        const assetKey = makeAssetKey('external', externalAssetId);
        const rawReceipts = await loadAllRawReceipts(context);
        const priorByImport = [...rawReceipts.values()].find((receipt) => receipt.importId === importId);
        if (priorByImport) {
          if (priorByImport.source.sha256 !== staged.snapshot.sha256
            || priorByImport.sourceName !== normalizedName) {
            fail('GALLERY_IMPORT_ID_CONFLICT', '同一 importId 已用于其他图片或文件名', { status: 409 });
          }
          if (target) {
            assertExternalAssetNotTrashed(context, rawReceipts, priorByImport.assetKey);
            const nowIso = normalizeClock(clock);
            const remaining = context.lifecycle.bindings.bindings
              .filter((binding) => binding.externalAssetKey !== assetKey);
            const bindings = await writeBindingState(context.projectRoot, context.paths, {
              version: 1,
              updatedAt: nowIso,
              bindings: [...remaining, {
                externalAssetKey: assetKey,
                targetAssetKey: target.assetKey,
                targetAssetId: target.assetId,
                targetAssetName: target.assetName,
                targetAssetType: target.assetType,
                boundAt: nowIso,
                updatedAt: nowIso
              }]
            }, { beforeWrite: checkpoint });
            context = contextWithLifecycle(context, Object.freeze({ ...context.lifecycle, bindings }));
            context = await rebuildAndCache(context, rawReceipts, nowIso);
          }
          const projected = context.index.receipts.find((item) => item.imageId === priorByImport.imageId)
            ?? priorByImport;
          return publicMutationResult(context, projected, {
            importId,
            sourceName: normalizedName,
            idempotent: true,
            binding: projected.binding ?? null
          });
        }

        const importedImageId = makeImportedImageId({
          assetKey,
          sha256: staged.snapshot.sha256
        });
        context.purgeTombstones.assertMutable(importedImageId);

        const outputLayout = target ? await readGalleryOutputLayout(context.projectRoot, [{
          assetId: target.assetId, category: target.assetType, assetName: target.assetName
        }]) : null;
        const folder = outputLayout?.folders.get(target.assetId);
        const targetRelative = [
          ...IMAGE_OUTPUT_RELATIVE_ROOT,
          TYPE_DIRECTORIES[folder ? target.assetType : 'external'],
          ...(folder ? [folder] : []),
          `${folder ? `${target.assetId}_` : ''}${externalAssetId}.png`
        ].join('/');
        await outputLayout?.assertUnchanged();
        const published = await publishImportedOutput(
          context,
          normalizedSourcePath,
          targetRelative,
          staged.snapshot
        );
        await installGalleryBlob(
          context.projectRoot,
          targetRelative,
          published.snapshot,
          { beforeWrite: checkpoint }
        );
        const createdAt = normalizeClock(clock);
        const targetAlreadyHasImage = Boolean(target && context.index.receipts.some(
          (receipt) => receipt.assetKey === target.assetKey
        ));
        const rawReceipt = normalizeReceipt({
          version: 3,
          imageId: importedImageId,
          assetKey,
          assetId: externalAssetId,
          assetName: normalizedName.replace(/\.[^.]+$/u, '') || normalizedName,
          assetType: 'external',
          parentImageId: null,
          backend: 'imported',
          originKind: 'external_import',
          sourceName: normalizedName,
          importId,
          prompt: '',
          promptSource: 'unavailable',
          storedStatus: targetAlreadyHasImage ? 'history' : 'current',
          source: { path: targetRelative, ...published.snapshot },
          createdAt
        }, { snapshot: published.snapshot, fallbackCreatedAt: createdAt });
        await storeImmutableReceipt(context.projectRoot, context.paths, rawReceipt, {
          beforeWrite: checkpoint
        });
        rawReceipts.set(rawReceipt.imageId, rawReceipt);

        if (target) {
          const remaining = context.lifecycle.bindings.bindings
            .filter((binding) => binding.externalAssetKey !== assetKey);
          const bindings = await writeBindingState(context.projectRoot, context.paths, {
            version: 1,
            updatedAt: createdAt,
            bindings: [...remaining, {
              externalAssetKey: assetKey,
              targetAssetKey: target.assetKey,
              targetAssetId: target.assetId,
              targetAssetName: target.assetName,
              targetAssetType: target.assetType,
              boundAt: createdAt,
              updatedAt: createdAt
            }]
          }, { beforeWrite: checkpoint });
          context = contextWithLifecycle(context, Object.freeze({
            ...context.lifecycle,
            bindings
          }));
        }
        const durableCurrent = targetAlreadyHasImage
          ? await readCurrentState(context.projectRoot, context.paths)
          : null;
        const preservedCurrent = targetAlreadyHasImage
          ? preserveCurrentState(context.index, createdAt, {
            sourceIdentityByImageId: durableCurrent?.sourceIdentityByImageId
              ?? context.index.sourceIdentityByImageId,
            unownedSourceImageIds: durableCurrent?.unownedSourceImageIds
              ?? context.index.unownedSourceImageIds
          })
          : null;
        context = await rebuildAndCache(context, rawReceipts, createdAt, preservedCurrent
          ? { currentState: preservedCurrent }
          : {});
        const projected = findReceipt(context.index, rawReceipt.imageId);
        return publicMutationResult(context, projected, {
          importId,
          sourceName: normalizedName,
          idempotent: false,
          binding: projected.binding ?? null
        });
      });
    }, { invalidateOnError: true });
  };

  const bindExternalAsset = async ({ projectId, externalAssetId, target } = {}) => {
    const id = assertProjectId(projectId);
    const externalId = typeof externalAssetId === 'string' ? externalAssetId.trim() : '';
    if (!/^external-[a-f0-9]{32}$/u.test(externalId)
      || !target || typeof target.assetKey !== 'string') {
      fail('INVALID_GALLERY_BINDING', '外部资产或绑定目标无效');
    }
    return serializeWithCacheSafety(id, async (prepared) => {
      invalidateChangedRoot(id, prepared);
      let context = await reconcileAndCache(prepared, { allowStored: true });
      return runWithRootCheckpoint(context, async () => {
        const assetKey = makeAssetKey('external', externalId);
        const rawReceipts = await loadAllRawReceipts(context);
        const source = [...rawReceipts.values()].find((receipt) => receipt.assetKey === assetKey);
        if (!source) fail('GALLERY_EXTERNAL_ASSET_NOT_FOUND', '外部资产不存在', { status: 404 });
        assertExternalAssetNotTrashed(context, rawReceipts, assetKey);
        await assertImagesNotReferencedByActiveWork(
          context,
          [...rawReceipts.values()]
            .filter((receipt) => receipt.assetKey === assetKey)
            .map((receipt) => receipt.imageId)
        );
        const existing = context.lifecycle.bindings.bindings.find(
          (binding) => binding.externalAssetKey === assetKey
        );
        if (existing?.targetAssetKey === target.assetKey) {
          const projected = findReceipt(context.index, source.imageId);
          return publicMutationResult(context, projected, { binding: projected.binding, idempotent: true });
        }
        const nowIso = normalizeClock(clock);
        const targetCurrentImageId = context.index.currentByAsset[target.assetKey] ?? null;
        const bindings = await writeBindingState(context.projectRoot, context.paths, {
          version: 1,
          updatedAt: nowIso,
          bindings: [
            ...context.lifecycle.bindings.bindings.filter((item) => item.externalAssetKey !== assetKey),
            {
              externalAssetKey: assetKey,
              targetAssetKey: target.assetKey,
              targetAssetId: target.assetId,
              targetAssetName: target.assetName,
              targetAssetType: target.assetType,
              boundAt: existing?.boundAt ?? nowIso,
              updatedAt: nowIso
            }
          ]
        }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
        context = contextWithLifecycle(context, Object.freeze({ ...context.lifecycle, bindings }));
        const preservedCurrent = targetCurrentImageId
          ? preserveCurrentState(context.index, nowIso)
          : null;
        context = await rebuildAndCache(context, rawReceipts, nowIso, preservedCurrent
          ? { currentState: preservedCurrent }
          : {});
        const projected = findReceipt(context.index, source.imageId);
        return publicMutationResult(context, projected, { binding: projected.binding, idempotent: false });
      });
    }, { invalidateOnError: true });
  };

  const unbindExternalAsset = async ({ projectId, externalAssetId } = {}) => {
    const id = assertProjectId(projectId);
    const externalId = typeof externalAssetId === 'string' ? externalAssetId.trim() : '';
    if (!/^external-[a-f0-9]{32}$/u.test(externalId)) {
      fail('INVALID_GALLERY_BINDING', '外部资产编号无效');
    }
    return serializeWithCacheSafety(id, async (prepared) => {
      invalidateChangedRoot(id, prepared);
      let context = await reconcileAndCache(prepared, { allowStored: true });
      return runWithRootCheckpoint(context, async () => {
        const assetKey = makeAssetKey('external', externalId);
        const existing = context.lifecycle.bindings.bindings.find(
          (binding) => binding.externalAssetKey === assetKey
        );
        if (!existing) {
          return Object.freeze({ version: 1, projectId: id, externalAssetId: externalId, idempotent: true });
        }
        const rawReceipts = await loadAllRawReceipts(context);
        if (![...rawReceipts.values()].some((receipt) => receipt.assetKey === assetKey)) {
          fail('GALLERY_EXTERNAL_ASSET_NOT_FOUND', '外部资产不存在', { status: 404 });
        }
        assertExternalAssetNotTrashed(context, rawReceipts, assetKey);
        await assertImagesNotReferencedByActiveWork(
          context,
          [...rawReceipts.values()]
            .filter((receipt) => receipt.assetKey === assetKey)
            .map((receipt) => receipt.imageId)
        );
        const nowIso = normalizeClock(clock);
        const bindings = await writeBindingState(context.projectRoot, context.paths, {
          version: 1,
          updatedAt: nowIso,
          bindings: context.lifecycle.bindings.bindings.filter(
            (binding) => binding.externalAssetKey !== assetKey
          )
        }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
        context = contextWithLifecycle(context, Object.freeze({ ...context.lifecycle, bindings }));
        context = await rebuildAndCache(context, rawReceipts, nowIso);
        return Object.freeze({
          version: 1,
          projectId: id,
          externalAssetId: externalId,
          idempotent: false
        });
      });
    }, { invalidateOnError: true });
  };

  return Object.freeze({ importExternalImage, bindExternalAsset, unbindExternalAsset });
};
