import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import {
  assertSafeOutputPath,
  readValidatedPngInfo,
} from "./pipeline_runtime.mjs";

const snapshotsMatch = (left, right) => (
  left?.sha256 === right?.sha256
  && left?.size === right?.size
  && left?.width === right?.width
  && left?.height === right?.height
);

export const stageImagegenOutput = async ({
  cacheRoot,
  claimRoot,
  generatedPath,
}) => {
  await assertSafeOutputPath(cacheRoot, claimRoot);
  await fs.mkdir(claimRoot, { recursive: true });
  await assertSafeOutputPath(cacheRoot, claimRoot);
  const stagedPath = path.join(claimRoot, "generated-output.png");
  await assertSafeOutputPath(claimRoot, stagedPath);
  try {
    await fs.copyFile(generatedPath, stagedPath, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  const [generated, staged] = await Promise.all([
    readValidatedPngInfo(generatedPath),
    readValidatedPngInfo(stagedPath),
  ]);
  if (!generated || !staged || !snapshotsMatch(generated, staged)) {
    const error = new Error("ImageGen 暂存输出与返回的完整 PNG 不一致");
    error.code = !generated || !staged
      ? "IMAGEGEN_OUTPUT_NOT_FLUSHED"
      : "IMAGEGEN_OUTPUT_CONFLICT";
    throw error;
  }
  return Object.freeze({ path: stagedPath, snapshot: Object.freeze(staged) });
};

export const installStagedImagegenOutput = async ({
  outputRoot,
  outputPath,
  stagedPath,
  expected,
  replaceInvalid = false,
}) => {
  const staged = await readValidatedPngInfo(stagedPath);
  if (!staged || !snapshotsMatch(staged, expected)) {
    throw new Error("ImageGen claim 暂存输出已变化");
  }
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  let copyCollision = false;
  try {
    await fs.copyFile(stagedPath, outputPath, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    copyCollision = true;
  }
  let installed = await readValidatedPngInfo(outputPath);
  if (!installed && copyCollision && replaceInvalid) {
    const before = await fs.lstat(outputPath);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error("最终输出冲突目标不是安全普通文件");
    }
    const becameValid = await readValidatedPngInfo(outputPath);
    const current = await fs.lstat(outputPath);
    if (becameValid
      || !current.isFile()
      || current.isSymbolicLink()
      || current.dev !== before.dev
      || current.ino !== before.ino
      || current.size !== before.size
      || current.mtimeMs !== before.mtimeMs) {
      throw new Error("无效最终输出在校验期间发生变化，禁止替换");
    }
    await fs.unlink(outputPath);
    await fs.copyFile(stagedPath, outputPath, fsConstants.COPYFILE_EXCL);
    installed = await readValidatedPngInfo(outputPath);
  }
  if (!installed || !snapshotsMatch(installed, staged)) {
    throw new Error("最终输出已存在但不属于当前 ImageGen claim");
  }
  return Object.freeze(installed);
};
