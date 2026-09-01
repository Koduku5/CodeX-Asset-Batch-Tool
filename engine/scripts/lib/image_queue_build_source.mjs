import {
  assetTableQueueSourceFromQueue,
  readAssetTableQueueSourceFile,
  readCurrentFormalAssetRecords,
} from './image_queue_asset_source.mjs';

const ALLOWED_OPTIONS = new Set([
  '--api-prompts-env',
  '--asset-table-source-env',
  '--freeze-candidates-env',
  '--reference-redraw',
  '--scope-env',
]);

export const parseImageQueueBuilderOptions = (argv) => {
  const args = argv.slice(2);
  const optionArgs = args.slice(1);
  if (args.length < 1
    || optionArgs.some((value) => !ALLOWED_OPTIONS.has(value))
    || new Set(optionArgs).size !== optionArgs.length) {
    throw new Error(
      '用法：node build_image_queue.mjs <skill-root> [--api-prompts-env|--asset-table-source-env] [--freeze-candidates-env|--scope-env] [--reference-redraw]',
    );
  }
  const options = Object.freeze({
    skillRootArgument: args[0],
    apiPromptMode: optionArgs.includes('--api-prompts-env'),
    assetTableSourceMode: optionArgs.includes('--asset-table-source-env'),
    freezeCandidateMode: optionArgs.includes('--freeze-candidates-env'),
    referenceRedrawMode: optionArgs.includes('--reference-redraw'),
    scopeEnvironmentMode: optionArgs.includes('--scope-env'),
  });
  if (options.referenceRedrawMode && !options.apiPromptMode) {
    throw new Error('参考图批量重绘必须同时使用 --api-prompts-env');
  }
  if (options.referenceRedrawMode && options.scopeEnvironmentMode) {
    throw new Error('API 参考图批量重绘不接受内置出图冻结范围');
  }
  if (options.freezeCandidateMode
    && (options.referenceRedrawMode || options.scopeEnvironmentMode)) {
    throw new Error('冻结候选发现不能与参考图重绘或范围建队同时执行');
  }
  if (options.assetTableSourceMode && optionArgs.length !== 1) {
    throw new Error('根据资产表建立批量队列不能与其他建队模式同时执行');
  }
  return options;
};

export const resolveImageQueueAssetSource = async ({
  assetTableSourceMode,
  apiPromptMode,
  cacheDir,
  freezeCandidateMode,
  previousQueue,
  referenceRedrawMode,
  scopeEnvironmentMode,
  selectedAssetTableSourcePath,
  sheetOrder,
}) => {
  if (assetTableSourceMode) {
    return readAssetTableQueueSourceFile(selectedAssetTableSourcePath, sheetOrder);
  }
  if (previousQueue?.assetTableSource
    && (apiPromptMode || freezeCandidateMode || referenceRedrawMode || scopeEnvironmentMode)) {
    return assetTableQueueSourceFromQueue(previousQueue, sheetOrder);
  }
  return readCurrentFormalAssetRecords(cacheDir, sheetOrder);
};

export const imageQueueAssetSourceFields = (source) => Object.freeze({
  eligibilityFingerprint: source.eligibilityFingerprint ?? `formal:${source.sha256}`,
  ...(source.assetRegistration ? { assetRegistration: source.assetRegistration } : {}),
  ...(source.assetTableSource ? { assetTableSource: source.assetTableSource } : {}),
});
