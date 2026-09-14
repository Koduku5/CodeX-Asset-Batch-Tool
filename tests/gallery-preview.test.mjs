import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';

import { installGalleryBlob } from '../src/server/gallery/blob-store.mjs';
import { inspectPng } from '../src/server/gallery/png.mjs';
import {
  GALLERY_PREVIEW_MAX_EDGE,
  GALLERY_PREVIEW_SPEC,
  generatePreviewWithPillow,
  inspectLosslessWebP,
  previewCachePathForTest,
  readOrCreateGalleryPreview,
  withPreviewGenerationPermitForTest
} from '../src/server/gallery/preview-store.mjs';

const pythonRuntime = () => {
  const configured = String(process.env.KA_PYTHON_RUNTIME ?? '').trim();
  if (configured) {
    assert.equal(isAbsolute(configured), true);
    return configured;
  }
  return process.platform === 'win32' ? 'python.exe' : 'python3';
};
const python = async (program, input = undefined) => new Promise((resolve, reject) => {
  const child = spawn(
    pythonRuntime(),
    ['-I', '-c', "import site, sys; site.addsitedir(site.getusersitepackages()); exec(compile(sys.argv[1], '<gallery-preview-test>', 'exec'))", program],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  const stdout = [];
  const stderr = [];
  let stdoutLength = 0;
  child.stdout.on('data', (chunk) => {
    stdoutLength += chunk.length;
    if (stdoutLength > 32 * 1024 * 1024) {
      child.kill();
      reject(new Error('Python test output exceeded limit'));
      return;
    }
    stdout.push(chunk);
  });
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  child.once('error', reject);
  child.once('close', (code) => {
    if (code !== 0) {
      reject(new Error(Buffer.concat(stderr).toString('utf8') || `Python exited ${code}`));
      return;
    }
    resolve({ stdout: Buffer.concat(stdout).toString('utf8') });
  });
  child.stdin.end(input);
});

const FIXTURE_PROGRAM = String.raw`
import base64, hashlib, io, json
from PIL import Image, ImageCms, ImageDraw
def png(image, **options):
    output = io.BytesIO(); image.save(output, format="PNG", **options); return base64.b64encode(output.getvalue()).decode()
detail = Image.new("RGBA", (96, 64), (0, 0, 0, 0))
draw = ImageDraw.Draw(detail)
draw.line((1, 1, 94, 1), fill=(10, 20, 30, 255), width=1)
draw.text((5, 12), "Aa 123", fill=(220, 30, 40, 255))
draw.rectangle((8, 35, 70, 55), fill=(20, 120, 240, 96))
rotated = Image.new("RGB", (40, 20), (250, 20, 30))
ImageDraw.Draw(rotated).rectangle((0, 0, 9, 19), fill=(0, 30, 240))
exif = Image.Exif(); exif[274] = 6
profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
colour = Image.new("RGB", (24, 16), (27, 101, 219))
wide = Image.new("RGB", (4000, 10), (12, 34, 56))
tall = Image.new("RGB", (10, 4000), (65, 43, 21))
print(json.dumps({
  "detail": png(detail),
  "rotated": png(rotated, exif=exif),
  "colour": png(colour, icc_profile=profile),
  "iccSha256": hashlib.sha256(profile).hexdigest(),
  "wide": png(wide),
  "tall": png(tall)
}))
`;

const COMPARE_PROGRAM = String.raw`
import base64, hashlib, io, json, sys
from PIL import Image, ImageChops, ImageOps
payload = json.loads(sys.stdin.read())
source = Image.open(io.BytesIO(base64.b64decode(payload["source"])))
preview = Image.open(io.BytesIO(base64.b64decode(payload["preview"])))
source.load(); preview.load()
oriented = ImageOps.exif_transpose(source)
if max(oriented.size) > 1600:
    oriented.thumbnail((1600, 1600), Image.Resampling.LANCZOS, reducing_gap=3.0)
expected = oriented.convert(preview.mode)
diff = ImageChops.difference(expected, preview)
alpha = preview.getchannel("A").getextrema() if "A" in preview.getbands() else None
icc = preview.info.get("icc_profile")
print(json.dumps({
  "format": preview.format,
  "size": preview.size,
  "mode": preview.mode,
  "difference": diff.getbbox(),
  "alpha": alpha,
  "iccSha256": hashlib.sha256(icc).hexdigest() if icc else None
}))
`;

const loadFixtures = async () => JSON.parse((await python(FIXTURE_PROGRAM)).stdout);
const inspectWithPillow = async (source, preview) => JSON.parse((await python(
  COMPARE_PROGRAM,
  JSON.stringify({ source: source.toString('base64'), preview: preview.toString('base64') })
)).stdout);

const installSource = async (root, bytes, label) => {
  const sourcePath = `输出/资产图/返修/preview/${label}.png`;
  const target = join(root, ...sourcePath.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  const source = { path: sourcePath, ...inspectPng(bytes) };
  await installGalleryBlob(root, sourcePath, source);
  return source;
};

test('Pillow preview is static lossless WebP and preserves detail, alpha, orientation, ICC, and extreme aspect ratios', async () => {
  const fixtures = await loadFixtures();
  const cases = [
    ['detail', [96, 64]],
    ['rotated', [20, 40]],
    ['colour', [24, 16]],
    ['wide', [1600, 4]],
    ['tall', [4, 1600]]
  ];
  for (const [name, expectedSize] of cases) {
    const source = Buffer.from(fixtures[name], 'base64');
    const preview = await generatePreviewWithPillow(source);
    const snapshot = inspectLosslessWebP(preview);
    assert.deepEqual([snapshot.width, snapshot.height], expectedSize, name);
    assert.ok(Math.max(snapshot.width, snapshot.height) <= GALLERY_PREVIEW_MAX_EDGE);
    const decoded = await inspectWithPillow(source, preview);
    assert.equal(decoded.format, 'WEBP', name);
    assert.deepEqual(decoded.size, expectedSize, name);
    assert.equal(decoded.difference, null, `${name} pixels must survive lossless encoding`);
    if (name === 'detail') assert.deepEqual(decoded.alpha, [0, 255]);
    if (name === 'colour') {
      assert.equal(decoded.iccSha256, fixtures.iccSha256);
      assert.equal(snapshot.iccSha256, fixtures.iccSha256);
    }
  }
});

test('content-addressed preview cache single-flights and atomically publishes validated files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-preview-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixtures = await loadFixtures();
  const sourceBytes = Buffer.from(fixtures.detail, 'base64');
  const source = await installSource(root, sourceBytes, 'detail');
  const previewBytes = await generatePreviewWithPillow(sourceBytes);
  let generations = 0;
  const generate = async () => {
    generations += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return previewBytes;
  };
  const [first, second] = await Promise.all([
    readOrCreateGalleryPreview(root, source, { generate }),
    readOrCreateGalleryPreview(root, source, { generate })
  ]);
  assert.equal(generations, 1);
  assert.deepEqual(first.bytes, previewBytes);
  assert.deepEqual(second.bytes, previewBytes);
  const relativePath = previewCachePathForTest(source.sha256);
  assert.match(relativePath, new RegExp(`${GALLERY_PREVIEW_SPEC}.*${source.sha256}`, 'u'));
  const cachePath = join(root, ...relativePath.split('/'));
  assert.deepEqual(await readFile(cachePath), previewBytes);

  await writeFile(`${cachePath}.json`, '{"corrupt":true}\n');
  await assert.rejects(
    readOrCreateGalleryPreview(root, source, { generate: async () => { throw new Error('renderer failed'); } }),
    (error) => error.code === 'GALLERY_PREVIEW_FAILED' && error.status === 503
  );
  assert.deepEqual(await readFile(cachePath), previewBytes, 'failed regeneration must retain the prior derivative');

  await assert.rejects(
    readOrCreateGalleryPreview(root, source, {
      generate: async () => previewBytes,
      publicationFault: async (phase) => {
        if (phase === 'after_preview_publish') throw new Error('injected publication interruption');
      }
    }),
    /injected publication interruption/u
  );
  assert.deepEqual(await readFile(cachePath), previewBytes, 'interrupted atomic publication must restore the prior derivative');

  const diskFull = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  await assert.rejects(
    readOrCreateGalleryPreview(root, source, { generate: async () => { throw diskFull; } }),
    (error) => error === diskFull
  );
  assert.deepEqual(await readFile(cachePath), previewBytes, 'disk exhaustion must not delete cached or business files');
});

test('preview permits cap ordinary work at two and huge-image work at one', async () => {
  let ordinaryActive = 0;
  let ordinaryMaximum = 0;
  const ordinarySource = { width: 2000, height: 1000 };
  const ordinary = () => withPreviewGenerationPermitForTest(ordinarySource, async () => {
    ordinaryActive += 1;
    ordinaryMaximum = Math.max(ordinaryMaximum, ordinaryActive);
    await new Promise((resolve) => setTimeout(resolve, 25));
    ordinaryActive -= 1;
  });
  await Promise.all([ordinary(), ordinary(), ordinary(), ordinary()]);
  assert.equal(ordinaryMaximum, 2);

  let hugeActive = 0;
  let hugeMaximum = 0;
  const hugeSource = { width: 8000, height: 6000 };
  const huge = () => withPreviewGenerationPermitForTest(hugeSource, async () => {
    hugeActive += 1;
    hugeMaximum = Math.max(hugeMaximum, hugeActive);
    await new Promise((resolve) => setTimeout(resolve, 25));
    hugeActive -= 1;
  });
  await Promise.all([huge(), huge(), huge()]);
  assert.equal(hugeMaximum, 1);
});

test('preview cache identity changes with source content and includes the processing specification', () => {
  const first = createHash('sha256').update('first').digest('hex');
  const second = createHash('sha256').update('second').digest('hex');
  assert.notEqual(previewCachePathForTest(first), previewCachePathForTest(second));
  assert.match(previewCachePathForTest(first), new RegExp(GALLERY_PREVIEW_SPEC, 'u'));
});
