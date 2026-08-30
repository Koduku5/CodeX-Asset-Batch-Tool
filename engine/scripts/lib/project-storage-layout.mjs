import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const specPath = join(dirname(fileURLToPath(import.meta.url)), 'project_storage_layout.json');
const spec = JSON.parse(readFileSync(specPath, 'utf8'));

const segments = (value, label) => {
  if (!Array.isArray(value) || !value.length
    || value.some((segment) => typeof segment !== 'string' || !segment
      || segment === '.' || segment === '..' || /[/\\]/u.test(segment))) {
    throw new Error(`invalid project storage path: ${label}`);
  }
  return Object.freeze([...value]);
};

const ownerSegments = Object.freeze(Object.fromEntries(
  Object.entries(spec.owners).map(([key, value]) => [key, segments(value, `owners.${key}`)])
));
const legacyOwnerSegments = Object.freeze(Object.fromEntries(
  Object.entries(spec.legacyOwners)
    .map(([key, value]) => [key, segments(value, `legacyOwners.${key}`)])
));
const projectPathSegments = Object.freeze(Object.fromEntries(
  Object.entries(spec.projectPaths)
    .map(([key, value]) => [key, segments(value, `projectPaths.${key}`)])
));
const legacyProjectPathSegments = Object.freeze(Object.fromEntries(
  Object.entries(spec.legacyProjectPaths)
    .map(([key, value]) => [key, segments(value, `legacyProjectPaths.${key}`)])
));
const screenplaySegments = Object.freeze(Object.fromEntries(
  Object.entries(spec.screenplayPaths)
    .map(([key, value]) => [key, segments(value, `screenplayPaths.${key}`)])
));
const legacyScreenplaySegments = Object.freeze(Object.fromEntries(
  Object.entries(spec.legacyScreenplayPaths)
    .map(([key, value]) => [key, segments(value, `legacyScreenplayPaths.${key}`)])
));

export const PROJECT_STORAGE_LAYOUT_VERSION = Number(spec.version);
export const PROJECT_STORAGE_LAYOUT_MARKER_OWNER = spec.markerOwner;
export const PROJECT_STORAGE_LAYOUT_MARKER_SEGMENTS = segments(spec.marker, 'marker');
export const REQUIRED_SCREENPLAY_DIRECTORIES = Object.freeze(
  spec.requiredScreenplayDirectories.map((value, index) => (
    segments(value, `requiredScreenplayDirectories[${index}]`)
  ))
);
export const FORMAL_ASSET_CATALOG_SEGMENTS = screenplaySegments.formalAssetCatalog;

export const projectOwnerPath = (projectRoot, owner) => {
  const configured = ownerSegments[owner];
  if (!configured) throw new TypeError(`unknown project storage owner: ${owner}`);
  return join(resolve(projectRoot), ...configured);
};

export const legacyProjectOwnerPath = (projectRoot, owner) => {
  const configured = legacyOwnerSegments[owner];
  if (!configured) throw new TypeError(`unknown legacy project storage owner: ${owner}`);
  return join(resolve(projectRoot), ...configured);
};

export const projectStoragePaths = (projectRoot) => resolvedPaths(
  resolve(projectRoot), projectPathSegments
);

export const legacyProjectStoragePaths = (projectRoot) => resolvedPaths(
  resolve(projectRoot), legacyProjectPathSegments
);

const markerPathForScreenplayRoot = (screenplayRoot) => {
  const root = resolve(screenplayRoot);
  const cacheRoot = basename(root) === 'screenplay' ? dirname(root) : root;
  return join(cacheRoot, '.layout.json');
};

export const projectStorageLayoutVersionForScreenplayRoot = (screenplayRoot) => {
  const markerPath = markerPathForScreenplayRoot(screenplayRoot);
  if (!existsSync(markerPath)) return null;
  const info = lstatSync(markerPath);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 64 * 1024) {
    throw new Error('project storage layout marker is unsafe');
  }
  let marker;
  try { marker = JSON.parse(readFileSync(markerPath, 'utf8')); } catch {
    throw new Error('project storage layout marker is invalid');
  }
  if (!marker || Object.keys(marker).sort().join('\0') !== 'owner\0version'
    || marker.owner !== PROJECT_STORAGE_LAYOUT_MARKER_OWNER
    || marker.version !== PROJECT_STORAGE_LAYOUT_VERSION) {
    throw new Error('unsupported project storage layout marker');
  }
  return marker.version;
};

const resolvedPaths = (root, configured) => Object.freeze(Object.fromEntries(
  Object.entries(configured).map(([key, value]) => [key, join(root, ...value)])
));

export const screenplayStoragePaths = (screenplayRoot) => resolvedPaths(
  resolve(screenplayRoot),
  projectStorageLayoutVersionForScreenplayRoot(screenplayRoot) === PROJECT_STORAGE_LAYOUT_VERSION
    ? screenplaySegments
    : legacyScreenplaySegments
);

export const currentScreenplayStoragePaths = (screenplayRoot) => resolvedPaths(
  resolve(screenplayRoot), screenplaySegments
);

export const legacyScreenplayStoragePaths = (screenplayRoot) => resolvedPaths(
  resolve(screenplayRoot), legacyScreenplaySegments
);

export const screenplayStorageSegments = (key) => {
  const configured = screenplaySegments[key];
  if (!configured) throw new TypeError(`unknown screenplay storage path: ${key}`);
  return configured;
};

export const legacyScreenplayStorageSegments = (key) => {
  const configured = legacyScreenplaySegments[key];
  if (!configured) throw new TypeError(`unknown legacy screenplay storage path: ${key}`);
  return configured;
};
