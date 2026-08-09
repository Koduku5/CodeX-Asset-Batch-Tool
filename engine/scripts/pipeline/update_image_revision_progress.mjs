import path from "node:path";

import { cleanText } from "../lib/pipeline_runtime.mjs";
import { IMAGE_ID_PATTERN } from "../lib/image-revision/constants.mjs";
import { finalizeImageRevisionJob } from "../lib/image-revision/finalization-runtime.mjs";
import { getImageRevisionPaths } from "../lib/image-revision/paths.mjs";

const [skillRootArg, imageId, status] = process.argv.slice(2);
if (
  process.argv.slice(2).length !== 3 ||
  !cleanText(skillRootArg) ||
  !IMAGE_ID_PATTERN.test(imageId) ||
  !["completed", "failed"].includes(status)
) {
  throw new Error(
    "用法：node update_image_revision_progress.mjs <项目根> <imageId> <completed|failed>",
  );
}

const maybeFault = (point) => {
  if (
    process.env.NODE_ENV === "test" &&
    cleanText(process.env.KA_IMAGE_REVISION_TEST_FAULT) === point
  ) {
    process.exit(86);
  }
};

const state = await finalizeImageRevisionJob({
  paths: getImageRevisionPaths(path.resolve(skillRootArg)),
  imageId,
  status,
  maybeFault,
});
console.log(JSON.stringify({ imageId, ...state }, null, 2));

