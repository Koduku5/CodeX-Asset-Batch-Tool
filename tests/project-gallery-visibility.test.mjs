import assert from 'node:assert/strict';
import test from 'node:test';
import { projectGalleryStyles } from '../src/ui/services/project-gallery-visibility.mjs';

const empty = { galleryStyleId: 'empty', currentImageId: null, coverImageId: null,
  images: [], creationSource: { projectId: 'current' } };
const reused = { ...empty, galleryStyleId: 'reused', creationSource: { projectId: 'earlier-season' } };
const primary = { ...empty, galleryStyleId: 'primary', currentImageId: 'image-primary' };
const candidate = { ...empty, galleryStyleId: 'candidate', coverImageId: 'image-candidate' };
const history = { ...empty, galleryStyleId: 'history', images: [{ imageId: 'image-history' }] };

test('ordinary project gallery shows images without turning every formal asset into an empty card', () => {
  const catalog = [empty, reused, primary, candidate, history];
  assert.deepEqual(projectGalleryStyles(catalog, 'current', false), [primary, candidate, history]);
  assert.equal(catalog.length, 5, 'the complete asset catalog remains available to production and binding');
});

test('season gallery retains only reused empty styles while keeping image history accessible', () => {
  assert.deepEqual(projectGalleryStyles([empty, reused, primary, history], 'current', true), [reused, primary, history]);
  assert.deepEqual(projectGalleryStyles([{ ...empty, creationSource: undefined }], 'current', true), []);
});
