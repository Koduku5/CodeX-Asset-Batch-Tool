import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { createGalleryService } from '../../src/server/gallery-service.mjs';
import { createGalleryRevisionService } from '../../src/server/gallery-revision-service.mjs';
import { ensureCurrentProjectLayoutV4 } from '../../src/server/project-storage/current-project-layout.mjs';
import { readImageRevisionQueue } from '../../engine/scripts/lib/image-revision/queue-store.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';
import { makeImageRevisionWorkerReceipt, writeImageRevisionWorkerReceipt } from '../../engine/scripts/lib/image-revision/receipt-contracts.mjs';
import { makeImagegenPromptEvidence, writeImagegenPromptEvidence } from '../../engine/scripts/lib/imagegen-prompt-evidence.mjs';
import { Readable } from 'node:stream';
import * as http from '../../src/server/server-http.mjs';
import { createGalleryApiRouteHandler } from '../../src/server/routes/api/gallery-api-routes.mjs';
import { GalleryAdapter } from '../../src/ui/services/gallery-adapter.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const revisedPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const put = async (root, relative, bytes) => {
  await mkdir(dirname(join(root, relative)), { recursive: true });
  await writeFile(join(root, relative), bytes);
};
const run = async (script, args) => JSON.parse((await promisify(execFile)(process.execPath,
  [fileURLToPath(new URL(`../../engine/scripts/pipeline/${script}.mjs`, import.meta.url)), ...args], { windowsHide: true })).stdout);
export const complete = async (f, batch, bytes = png) => {
  const { job } = await run('get_next_image_revision_job', [f.root, '--batch-id', batch.batchId]);
  const paths = getImageRevisionPaths(f.root);
  await writeFile(job.outputPath, bytes);
  await writeImagegenPromptEvidence({ evidenceRoot: paths.revisionCacheDir, evidencePath: paths.promptEvidencePath,
    evidence: makeImagegenPromptEvidence({ claimType: 'revision', claimId: job.imageId, nonce: job.workerReceipt.nonce,
      sessionId: '019f7d28-1b8c-7de1-a6ed-a317330fe8b9', callId: 'exec-0d65b63d-8925-47b4-b695-fbf755f502d8',
      eventTimestamp: new Date().toISOString(), savedImageSha256: hash(bytes), revisedPrompt: job.effectivePrompt }) });
  await writeImageRevisionWorkerReceipt(paths, makeImageRevisionWorkerReceipt({ nonce: job.workerReceipt.nonce,
    imageId: job.imageId, status: 'completed', outputPath: job.outputRelativePath, usedPrompt: job.effectivePrompt }));
  assert.equal((await run('update_image_revision_progress', [f.root, job.imageId, 'completed'])).status, 'completed');
  await f.gallery.reconcile({ projectId: 'p' });
  return job;
};
export const fixture = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-products-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(root);
  const gallery = createGalleryService({ resolveProjectRoot: async () => root });
  const sourcePath = '输出/资产图/角色/CHAR-001-EP1_小明.png';
  await put(root, sourcePath, png);
  const imageId = `img-${hash('source')}`;
  await gallery.registerReceipt({ projectId: 'p', receipt: { imageId, assetId: 'CHAR-001-EP1',
    assetKey: 'characters:CHAR-001-EP1', assetName: '小明（校服）', assetType: 'characters',
    sourcePath, backend: 'builtin', prompt: '旧图校服说明', promptSource: 'exact', inputFingerprint: hash('source-task') } });
  const revisions = () => createGalleryRevisionService({ galleryService: gallery,
    preparePromptRedraw: async () => ({ submittedPrompt: '重绘该产物，保留归属', source: 'historical_prompt', diff: '修正背景' }),
    resolveProjectRoot: async () => root, materializeProjectRuntime: async () => {} });
  return { root, gallery, imageId, revisions };
};
