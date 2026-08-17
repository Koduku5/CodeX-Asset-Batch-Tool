export const GALLERY_VERSION = 2;
export const GALLERY_TYPES = Object.freeze([
  'characters',
  'creatures',
  'extras',
  'scenes',
  'props'
]);

export const TYPE_DIRECTORIES = Object.freeze({
  characters: '角色',
  creatures: '生物',
  extras: '群演',
  scenes: '场景',
  props: '道具'
});

export const SHEET_TO_TYPE = Object.freeze(Object.fromEntries(
  Object.entries(TYPE_DIRECTORIES).map(([type, sheet]) => [sheet, type])
));

export const TYPE_ID_PATTERNS = Object.freeze({
  characters: /^CHAR-\d{3,}-EP[1-9]\d*$/u,
  creatures: /^CREATURE-\d{3,}-EP[1-9]\d*$/u,
  extras: /^CROWD-\d{3,}-EP[1-9]\d*$/u,
  scenes: /^SCENE-\d{3,}-EP[1-9]\d*$/u,
  props: /^PROP-\d{3,}-EP[1-9]\d*$/u
});

export const GALLERY_BACKENDS = Object.freeze(['builtin', 'api', 'imported', 'other']);
export const PROMPT_SOURCES = Object.freeze(['exact', 'reconstructed', 'unavailable']);
export const IMAGE_ID_PATTERN = /^img-[a-f0-9]{64}$/u;
export const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
export const MAX_GALLERY_IMAGE_BYTES = MAX_VALIDATED_PNG_BYTES;
export const MAX_GALLERY_JSON_BYTES = 16 * 1024 * 1024;
export const MAX_PROMPT_BYTES = 512 * 1024;
export const MAX_REVISION_INSTRUCTION_BYTES = 64 * 1024;
export const PROMPT_PREVIEW_LENGTH = 160;

export const GALLERY_RELATIVE_ROOT = Object.freeze(['.ka', 'state', 'gallery']);
export const RECEIPTS_RELATIVE_ROOT = Object.freeze(['.ka', 'state', 'gallery', 'receipts']);
export const BLOBS_RELATIVE_ROOT = Object.freeze(['.ka', 'state', 'gallery', 'blobs']);
export const IMAGE_OUTPUT_RELATIVE_ROOT = Object.freeze(['输出', '资产图']);
import { MAX_VALIDATED_PNG_BYTES } from '../../../engine/scripts/lib/pipeline-runtime/image-validation.mjs';
