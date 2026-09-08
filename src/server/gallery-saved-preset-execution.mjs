import { canonicalSha256, hasExactKeys } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { readDerivationBatches } from '../../engine/scripts/lib/image-revision/derivation-batch-store.mjs';
import { initialDerivationPresets, validateDerivationPresets } from '../shared/derivation-preset-contract.mjs';

export function createSavedPresetExecution({ readPresetState, resolveProject, batches, fail, freezeExecution = async () => ({ backend: 'builtin' }) }) {
  const list = async () => {
    const state = await readPresetState();
    const active = state?.presets.find((preset) => preset.id === state.activePresetId);
    const entries = state ? validateDerivationPresets(active?.derivationPresets ?? []) : initialDerivationPresets();
    return { version: 1, presets: entries.map((preset) => ({ ...preset, assetType: 'characters',
      acceptedSourceAssetTypes: ['characters', 'creatures', 'extras', 'scenes', 'props', 'external'],
      sourcePurpose: 'primary', description: `输出用途：${preset.outputPurpose}` })) };
  };
  const create = async (input) => {
    if (input.instruction !== undefined || input.parameters !== undefined || input.target !== undefined
      || typeof input.presetId !== 'string' || !Array.isArray(input.items) || !input.items.length
      || input.items.some((item) => !hasExactKeys(item, ['source'])
        || !hasExactKeys(item.source, ['imageId']) || !/^img-[a-f0-9]{64}$/u.test(item.source.imageId))) {
      fail('SAVED_PRESET_REQUIRED', '请勾选当前有效主图并使用已保存预设；衍生不再接受自由要求或目标造型');
    }
    if (!/^[a-f0-9]{32}$/u.test(input.requestId)) fail('INVALID_DERIVATION_REQUEST_ID', '衍生请求编号无效');
    const project = await resolveProject(input.projectId);
    const existing = (await readDerivationBatches(project.projectRoot)).batches.find((batch) => batch.batchId === `rev-batch-${input.requestId}`);
    if (existing) {
      if (existing.projectRootIdentity !== project.rootIdentity || !existing.request.presetSnapshot
        || existing.request.presetId !== input.presetId
        || canonicalSha256(existing.request.items.map(({ source }) => ({ source }))) !== canonicalSha256(input.items)) {
        fail('DERIVATION_REQUEST_CONFLICT', '同一请求编号已用于不同衍生内容', { status: 409 });
      }
      return batches.get({ projectId: input.projectId, batchId: existing.batchId });
    }
    const preset = (await list()).presets.find((entry) => entry.id === input.presetId);
    if (!preset) fail('SAVED_PRESET_UNAVAILABLE', '当前整套预设中已没有这条衍生预设，请刷新后选择', { status: 409 });
    const { id, version, title, instruction, outputPurpose, aspectRatio } = preset;
    const executionSnapshot = await freezeExecution({ projectId: input.projectId });
    return batches.create({ ...input, executionSnapshot, instruction: instruction.trim(), parameters: { aspectRatio },
      presetSnapshot: { kind: 'saved-preset', id, version, title, instruction, outputPurpose, aspectRatio } });
  };
  return { list, create };
}
