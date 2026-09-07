import { fail } from './errors.mjs';
import { makeCurrentState, readCurrentState } from './gallery-index.mjs';
import { restoreStorageIdentity } from './lifecycle-state.mjs';
import {
  assertImageId,
  assertProjectId,
  findReceipt,
  makePrimaryImageGroupId,
  normalizeClock
} from './service-contracts.mjs';
import {
  assertCurrentOperationId,
  readCurrentOperation
} from './current-version-operations.mjs';
import { assertExpectedCurrentPng } from './current-publication-images.mjs';
import { publishCurrentVersion } from './current-version-publication.mjs';
import { projectPath } from './path-safety.mjs';

const readMatchingReplay = async (projectRoot, paths, operationId, imageId) => {
  const replay = await readCurrentOperation(projectRoot, paths, operationId);
  if (!replay) return null;
  if (replay.imageId !== imageId) {
    fail('GALLERY_CURRENT_OPERATION_CONFLICT', '设置当前主图请求编号已绑定其他版本', {
      status: 409
    });
  }
  return replay.result;
};

export const createGalleryCurrentOperations = ({
  serializeWithCacheSafety,
  prepare,
  runWithRootCheckpoint,
  invalidateChangedRoot,
  reconcileAndCache,
  assertRootIdentityUnchanged,
  assertImagesNotReferencedByActiveWork,
  rebuildAndCache,
  clock,
  currentVersionFault
}) => {
  const setCurrent = async ({ projectId, imageId, operationId } = {}) => {
    const imageIdValue = assertImageId(imageId);
    const operationIdValue = assertCurrentOperationId(operationId);
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async (prepared) => {
      return runWithRootCheckpoint(prepared, async ({ projectRoot }) => {
        invalidateChangedRoot(id, prepared);
        const context = await reconcileAndCache(prepared, { allowStored: true });
        // Reconciliation may have completed a pointer-persisted crash and
        // materialized the idempotency record. Re-read before applying history
        // eligibility so the very first retry after restart returns its receipt.
        const recoveredReplay = await readMatchingReplay(
          projectRoot, context.paths, operationIdValue, imageIdValue
        );
        if (recoveredReplay) return recoveredReplay;
        const checkpoint = () => assertRootIdentityUnchanged(context);
        await checkpoint();
        const receipt = findReceipt(context.index, imageIdValue);
        if (receipt.integrityStatus !== 'available'
          || !['root', 'ok'].includes(receipt.lineageStatus)) {
          fail('GALLERY_VERSION_UNAVAILABLE', '图片版本完整性或谱系异常，不能设为当前主图', {
            status: 409
          });
        }
        const groupId = receipt.groupId ?? makePrimaryImageGroupId(receipt.assetKey);
        if (context.index.currentByGroup[groupId] === receipt.imageId) {
          fail('GALLERY_VERSION_NOT_HISTORY', '只有主图组历史版本可以设为当前主图', {
            status: 409
          });
        }
        // The route-level gallery mutation admission gate prevents an ordinary
        // claim from opening between this check and publication. This service
        // serializer keeps current/output mutations ordered within a project.
        await assertImagesNotReferencedByActiveWork(context, [receipt.imageId]);
        const nowIso = normalizeClock(clock);
        const previousCurrent = context.index.receipts.find((item) => (
          item.imageId === context.index.currentByGroup[groupId]
        ));
        const legacyProduct = receipt.outputPurpose !== 'primary' && !context.index.outputByGroup[groupId];
        const outputMainPath = context.index.outputByGroup[groupId] ?? (legacyProduct ? previousCurrent?.source.path : null);
        if (!previousCurrent || previousCurrent.groupId !== groupId
          || previousCurrent.assetKey !== receipt.assetKey || !outputMainPath) {
          fail('GALLERY_GROUP_STATE_INVALID', '主图组输出主图身份无效', { status: 409 });
        }
        const persistedCurrent = await readCurrentState(projectRoot, context.paths);
        const unownedCurrentImageId = persistedCurrent?.unownedOutputByGroup?.[groupId] ?? null;
        let previousOutputIdentity = persistedCurrent?.outputIdentityByGroup?.[groupId] ?? null;
        if (unownedCurrentImageId) {
          if (unownedCurrentImageId !== previousCurrent.imageId) {
            fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '主图文件在切换前发生变化，请重试', {
              status: 409
            });
          }
          const unownedOutput = projectPath(projectRoot, outputMainPath);
          const verified = await assertExpectedCurrentPng(
            projectRoot,
            unownedOutput.absolute,
            previousCurrent.source,
            '未登记的当前输出主图'
          );
          previousOutputIdentity = verified.identity;
          await currentVersionFault('after_unowned_current_output_identity_capture', {
            targetPath: unownedOutput.absolute,
            outputIdentity: verified.identity
          });
        }
        if (legacyProduct) {
          previousOutputIdentity = persistedCurrent?.sourceIdentityByImageId?.[previousCurrent.imageId] ?? null;
        }
        if (!previousOutputIdentity) {
          fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '主图组稳定输出缺少可验证的写入所有权', {
            status: 409
          });
        }
        const currentState = makeCurrentState(context.index, receipt, nowIso);
        if (legacyProduct) currentState.outputByGroup[groupId] = outputMainPath;
        const result = {
          version: 1,
          projectId: id,
          assetId: receipt.assetId,
          imageId: receipt.imageId,
          currentImageId: receipt.imageId
        };
        await publishCurrentVersion({
          context,
          paths: context.paths,
          groupId,
          operationId: operationIdValue,
          previousReceipt: previousCurrent,
          previousOutputIdentity,
          nextReceipt: receipt,
          targetRelativePath: outputMainPath,
          currentState,
          result,
          allowExistingNextOutput: context.index.legacyUnsyncedOutputByGroup?.[groupId]
            === previousCurrent.imageId,
          beforeWrite: checkpoint,
          maybeFault: currentVersionFault
        });
        await checkpoint();
        const committedCurrentState = await readCurrentState(projectRoot, context.paths);
        if (committedCurrentState?.currentByGroup?.[groupId] !== receipt.imageId
          || !committedCurrentState.outputIdentityByGroup?.[groupId]) {
          fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图提交状态缺少稳定输出身份', {
            status: 409
          });
        }
        const receipts = new Map(context.index.receipts.map((item) => [
          item.imageId, restoreStorageIdentity(item)
        ]));
        try {
          await rebuildAndCache(context, receipts, nowIso, {
            currentState: committedCurrentState,
            persistCurrent: false
          });
        } catch (error) {
          if ([
            'PROJECT_ROOT_CHANGED',
            'PROJECT_ROOT_UNAVAILABLE',
            'PROJECT_ROOT_UNSAFE'
          ].includes(error?.code)) throw error;
          // Pointer/output and the idempotency receipt are already durable.
          // A later read repairs the derived index from those sources of truth.
        }
        return result;
      });
    }, { invalidateOnError: true });
  };

  return Object.freeze({ setCurrent });
};
