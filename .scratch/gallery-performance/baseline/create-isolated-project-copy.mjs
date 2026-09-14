import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

const [sourceArgument, targetArgument, targetProjectId, targetDisplayName] = process.argv.slice(2);
if (!sourceArgument || !targetArgument || !/^project-[a-f0-9]{12}$/u.test(targetProjectId ?? '') || !targetDisplayName) {
  throw new Error('usage: node create-isolated-project-copy.mjs <source> <target> <project-id> <display-name>');
}

const source = resolve(sourceArgument);
const target = resolve(targetArgument);
const sourceMetadataPath = join(source, '.ka', 'project.json');
const sourceMetadata = JSON.parse(await readFile(sourceMetadataPath, 'utf8'));
const sourceProjectId = sourceMetadata.projectId;
if (!sourceProjectId || source === target || !target.includes(`${join('workspace', 'projects')}`)) {
  throw new Error('refusing unsafe or non-project target');
}

await mkdir(resolve(target, '..'), { recursive: true });
await rm(target, { recursive: true, force: true });
await cp(source, target, { recursive: true, errorOnExist: true, force: false });

const textExtensions = new Set(['.json', '.md', '.txt', '.log', '.csv']);
const rewriteTree = async (directory) => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await rewriteTree(path);
    else if (entry.isFile() && textExtensions.has(extname(entry.name).toLowerCase())) {
      const current = await readFile(path, 'utf8');
      const next = current
        .replaceAll(source.replaceAll('\\', '\\\\'), target.replaceAll('\\', '\\\\'))
        .replaceAll(source, target)
        .replaceAll(sourceProjectId, targetProjectId);
      if (next !== current) await writeFile(path, next, 'utf8');
    }
  }
};
await rewriteTree(target);

const metadataPath = join(target, '.ka', 'project.json');
const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
metadata.projectId = targetProjectId;
metadata.displayName = targetDisplayName;
metadata.baselineSourceProjectId = sourceProjectId;
await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ source, target, sourceProjectId, targetProjectId, targetDisplayName }, null, 2));
