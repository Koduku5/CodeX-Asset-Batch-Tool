import { execFile } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releaseVersionScript = path.join(root, 'packaging', 'release-version.ps1');
const quotePowerShellLiteral = (value) => String(value).replaceAll("'", "''");

export const resolveReleaseVersion = ({ sourceRoot = root, requestedVersion = '' } = {}) => new Promise((resolve, reject) => {
  const command = [
    `. '${quotePowerShellLiteral(releaseVersionScript)}'`,
    `Resolve-ReleaseVersion -SourceRoot '${quotePowerShellLiteral(sourceRoot)}' -RequestedVersion '${quotePowerShellLiteral(requestedVersion)}'`,
  ].join('; ');
  execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    cwd: root, windowsHide: true, encoding: 'utf8',
  }, (error, stdout, stderr) => {
    if (error) {
      reject(new Error(`${stdout}\n${stderr}`.trim() || error.message));
      return;
    }
    resolve(stdout.trim());
  });
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = await resolveReleaseVersion();
  process.stdout.write(`VERSION_CONSISTENT=${version}\n`);
}
