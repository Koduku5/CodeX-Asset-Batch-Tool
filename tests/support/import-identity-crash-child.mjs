import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createExternalAssetRegistrationService } from '../../src/server/external-asset-registration-service.mjs';
import { transactionalCommitJson } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';

const [root, input, stopIndex] = process.argv.slice(2);
const service = createExternalAssetRegistrationService({ resolveProjectRoot: async () => root,
  materializeProjectRuntime: async () => {}, parseWorkbook: async () => JSON.parse(await readFile(input, 'utf8')),
  transactionalCommit: (cacheRoot, kind, values, options) => transactionalCommitJson(cacheRoot, kind, values, {
    ...options, onEvent: (event, { index }) => {
      if (event === 'target-applied' && index === Number(stopIndex)) process.exit(86);
    }
  }) });
await service.registerWorkbook({ projectId: 'p', filename: 'test.xlsx', stream: Readable.from(['xlsx']) });
