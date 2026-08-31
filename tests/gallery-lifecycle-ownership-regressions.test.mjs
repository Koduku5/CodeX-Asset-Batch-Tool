import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createGalleryService,
  GalleryServiceError
} from '../src/server/gallery-service.mjs';

const PROJECT_ID = 'project-a';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const imageId = (label) => `img-${sha256(Buffer.from(label))}`;

const writePng = async (root, relativePath, bytes = PNG) => {
  const target = join(root, ...relativePath.split('/'));
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, bytes);
  return target;
};

const createService = (root) => createGalleryService({
  resolveProjectRoot: async () => ({ rootPath: root }),
  clock: () => new Date('2026-08-31T00:00:00.000Z')
});

const generationReceipt = ({
  id,
  assetId,
  assetName,
  outputPath,
  createdAt = '2026-08-31T00:00:00.000Z'
}) => ({
  version: 1,
  imageId: id,
  assetKey: `characters:${assetId}`,
  assetId,
  assetName,
  assetType: 'characters',
  parentImageId: null,
  backend: 'builtin',
  status: 'current',
  outputPath,
  usedPrompt: `generation:${id}`,
  promptSource: 'exact',
  revisionInstruction: '',
  inputFingerprint: sha256(Buffer.from(`input:${id}`)),
  file: {
    sha256: sha256(PNG),
    size: PNG.length,
    width: 1,
    height: 1
  },
  createdAt
});

const makeRoot = async (context, prefix) => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

test('a legacy historical alias cannot transfer one stable source to another asset group',
  async (context) => {
    const root = await makeRoot(context, 'ka-gallery-legacy-alias-');
    const outputPath = '输出/资产图/角色/共享角色图.png';
    await writePng(root, outputPath);
    const service = createService(root);

    const initial = await service.list({ projectId: PROJECT_ID, refresh: true });
    assert.match(initial.assets[0].assetId, /^legacy-[a-f0-9]{16}$/u);

    const formalImageId = imageId('formal-cross-asset-legacy-alias');
    await assert.rejects(service.registerReceipt({
      projectId: PROJECT_ID,
      receipt: generationReceipt({
        id: formalImageId,
        assetId: 'CHAR-999-EP1',
        assetName: '不得接管旧别名',
        outputPath
      })
    }), (error) => {
      assert.equal(error instanceof GalleryServiceError, true);
      assert.equal(error.code, 'GALLERY_OUTPUT_PATH_CONFLICT');
      return true;
    });

    await assert.rejects(access(join(
      root,
      '.ka',
      'state',
      'gallery',
      'receipts',
      `${formalImageId}.json`
    )), { code: 'ENOENT' });
  });

const importBoundExternalHistory = async (context, label) => {
  const root = await makeRoot(context, `ka-gallery-bound-owner-${label}-`);
  const targetOutputPath = '输出/资产图/角色/CHAR-001-EP1_赵婉.png';
  await writePng(root, targetOutputPath);
  const service = createService(root);
  await service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: generationReceipt({
      id: imageId(`target-primary:${label}`),
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      outputPath: targetOutputPath,
      createdAt: '2026-08-30T00:00:00.000Z'
    })
  });

  const importId = sha256(Buffer.from(`bound-import:${label}`)).slice(0, 32);
  const stagedPath = `cache/import-staging/${importId}.png`;
  await writePng(root, stagedPath);
  const imported = await service.importExternalImage({
    projectId: PROJECT_ID,
    importId,
    sourceName: `${label}.png`,
    normalizedSourcePath: stagedPath,
    target: {
      assetKey: 'characters:CHAR-001-EP1',
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters'
    }
  });
  const externalOutputPath = `输出/资产图/外部资产/external-${importId}.png`;
  const externalOutput = join(root, ...externalOutputPath.split('/'));
  assert.deepEqual(await readFile(externalOutput), PNG);
  return { root, service, imported, externalOutput };
};

test('bound external history retains exact source ownership through rebuild and restart',
  async (t) => {
    for (const restart of [false, true]) {
      await t.test(restart ? 'restart' : 'first rebuild', async (context) => {
        const fixture = await importBoundExternalHistory(
          context,
          restart ? 'restart' : 'first-rebuild'
        );
        const service = restart ? createService(fixture.root) : fixture.service;
        await service.list({ projectId: PROJECT_ID, refresh: true });

        await service.deleteImages({
          projectId: PROJECT_ID,
          imageId: fixture.imported.imageId,
          scope: 'branch'
        });

        await assert.rejects(access(fixture.externalOutput), { code: 'ENOENT' });
      });
    }

    await t.test('same-byte external replacement remains public', async (context) => {
      const fixture = await importBoundExternalHistory(context, 'same-byte-replacement');
      const service = createService(fixture.root);
      await service.list({ projectId: PROJECT_ID, refresh: true });
      await rm(fixture.externalOutput);
      await writeFile(fixture.externalOutput, PNG);

      await service.deleteImages({
        projectId: PROJECT_ID,
        imageId: fixture.imported.imageId,
        scope: 'branch'
      });

      assert.deepEqual(await readFile(fixture.externalOutput), PNG);
    });
  });
