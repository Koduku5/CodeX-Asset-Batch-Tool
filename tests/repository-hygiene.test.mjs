import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const git = async (...args) => {
  const { stdout } = await execFileAsync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024
  });
  return stdout.trim();
};

test('repository attributes keep source text LF and assets binary', async () => {
  const attributes = await readFile(path.join(root, '.gitattributes'), 'utf8');
  assert.match(attributes, /^\* text=auto eol=lf$/mu);
  assert.match(attributes, /^\*\.bat text eol=crlf$/mu);
  assert.match(attributes, /^\*\.cmd text eol=crlf$/mu);
  assert.match(attributes, /^\*\.xlsx binary$/mu);
  assert.match(attributes, /^\*\.png binary$/mu);

  for (const relativePath of [
    'README.md',
    'src/server/gallery-service.mjs',
    'engine/scripts/pipeline/asset_visual_specs.py',
    'desktop/PromptStudio.Desktop/DesktopUpdateCoordinator.cs'
  ]) {
    assert.match(
      await git('check-attr', 'eol', '--', relativePath),
      /: eol: lf$/u,
      `${relativePath} must resolve to LF`
    );
  }

  const workbook = (await git('ls-files', '-z', '*.xlsx')).split('\0').filter(Boolean)[0];
  assert.ok(workbook, 'tracked workbook fixture missing');
  assert.match(await git('check-attr', 'text', '--', workbook), /: text: unset$/u);
});
