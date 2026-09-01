import {
  readJsonFile,
  writeJsonAtomic,
} from "./pipeline_runtime.mjs";
import { screenplayStoragePaths } from "./project-storage-layout.mjs";

const LANES = new Set(["generation", "gallery-revision", "gallery-derivation", "directory-redraw"]);
const BACKENDS = new Set(["builtin", "api"]);
const ATTEMPTED_IMAGE_STATUSES = new Set([
  "generating", "completed", "failed", "cancelled", "quarantined", "isolated", "integrity_blocked",
]);
const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export const imageGenerationProgressShowsStarted = (progress) => plainObject(progress?.items)
  && Object.values(progress.items).some((state) => plainObject(state) && (
    state.transition === "claim_pending"
    || ATTEMPTED_IMAGE_STATUSES.has(state.status)
    || (Number.isSafeInteger(state.attempts) && state.attempts > 0)
    || (plainObject(state.attemptLedger) && Object.values(state.attemptLedger).some((entry) => (
      plainObject(entry) && Number.isSafeInteger(entry.attempts) && entry.attempts > 0
    )))
  ));

export const validateImageGenerationStarted = (value) => {
  if (!plainObject(value)
    || Object.keys(value).sort().join("\0") !== [
      "backend", "kind", "lane", "startedAt", "version",
    ].join("\0")
    || value.version !== 1
    || value.kind !== "image-generation-started"
    || !Number.isFinite(Date.parse(value.startedAt ?? ""))
    || !LANES.has(value.lane)
    || !BACKENDS.has(value.backend)) {
    throw new Error("出图启动记录无效");
  }
  return Object.freeze({ ...value });
};

export const recordImageGenerationStarted = async ({
  cacheDir,
  lane,
  backend,
  now = () => new Date(),
}) => {
  const target = screenplayStoragePaths(cacheDir).imageGenerationStarted;
  const existing = await readJsonFile(target, { fallback: null, label: "出图启动记录" });
  if (existing !== null) return validateImageGenerationStarted(existing);
  const timestamp = now();
  if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) {
    throw new TypeError("now must return a valid Date");
  }
  const marker = validateImageGenerationStarted({
    version: 1,
    kind: "image-generation-started",
    startedAt: timestamp.toISOString(),
    lane,
    backend,
  });
  await writeJsonAtomic(target, marker);
  return marker;
};
