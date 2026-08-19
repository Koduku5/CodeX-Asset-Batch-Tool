import fs from "node:fs/promises";

export const readStableProjectRootIdentity = async (projectRoot) => {
  const [initial, canonical] = await Promise.all([
    fs.lstat(projectRoot, { bigint: true }),
    fs.realpath(projectRoot),
  ]);
  const verified = await fs.lstat(canonical, { bigint: true });
  if (
    !initial.isDirectory() || initial.isSymbolicLink()
    || !verified.isDirectory() || verified.isSymbolicLink()
    || initial.dev !== verified.dev || initial.ino !== verified.ino
    || initial.birthtimeNs <= 0n || verified.birthtimeNs <= 0n
    || initial.birthtimeNs !== verified.birthtimeNs
  ) {
    throw new Error("项目根身份不可稳定验证");
  }
  return `${initial.dev}:${initial.ino}:${initial.birthtimeNs}`;
};

export const assertStableProjectRootIdentity = async (projectRoot, expectedIdentity) => {
  if (typeof expectedIdentity !== "string" || !expectedIdentity) {
    throw new TypeError("expected project root identity is required");
  }
  if (await readStableProjectRootIdentity(projectRoot) !== expectedIdentity) {
    throw new Error("项目根身份已变化，禁止继续写入");
  }
};
