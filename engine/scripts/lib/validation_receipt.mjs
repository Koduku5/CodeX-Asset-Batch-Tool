import fs from "node:fs/promises";
import path from "node:path";

import {
  canonicalSha256,
  hasExactKeys,
  isObject,
  parseJsonText,
  readStableFileSnapshot,
} from "./pipeline_runtime.mjs";
import { resolveScreenplayCacheRoot } from "./screenplay-storage-layout.mjs";

export const VALIDATION_RECEIPT_VERSION = 1;
export const VALIDATOR_PROTOCOL_VERSION = 6;

const RECEIPT_FIELDS = Object.freeze([
  "version",
  "validatorProtocolVersion",
  "snapshotFingerprint",
  "files",
  "validatedAt",
]);
const FILE_FIELDS = Object.freeze(["path", "sha256"]);
const SHA256_RE = /^[a-f0-9]{64}$/u;

const asRootRelativePath = (root, target) => {
  const relative = path.relative(root, target).split(path.sep).join("/");
  if (
    !relative ||
    relative.startsWith("../") ||
    relative === ".." ||
    path.posix.isAbsolute(relative)
  ) {
    throw new Error(`资产校验输入越出项目根：${target}`);
  }
  return relative;
};

const readExpectedValidationPaths = async (skillRoot, cacheRoot) => {
  const manifestPath = path.join(
    skillRoot,
    "scripts",
    "lib",
    "asset_validation_inputs.json",
  );
  const manifest = parseJsonText(
    await fs.readFile(manifestPath, "utf8"),
    "资产校验输入清单",
  );
  if (
    !hasExactKeys(manifest, ["version", "fixedScreenplayRelativePaths"]) ||
    manifest.version !== 2 ||
    !Array.isArray(manifest.fixedScreenplayRelativePaths) ||
    manifest.fixedScreenplayRelativePaths.length === 0
  ) {
    throw new Error("资产校验输入清单结构或版本无效");
  }

  const expected = new Set();
  for (const relative of manifest.fixedScreenplayRelativePaths) {
    if (
      typeof relative !== "string" ||
      !relative ||
      relative.includes("\\") ||
      path.posix.normalize(relative) !== relative ||
      relative.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      throw new Error(`资产校验输入清单路径不安全：${relative}`);
    }
    expected.add(asRootRelativePath(skillRoot, path.join(cacheRoot, ...relative.split("/"))));
  }

  const progressPath = path.join(cacheRoot, "阅读进度.json");
  const progress = parseJsonText(await fs.readFile(progressPath, "utf8"), "阅读进度");
  const episodes = progress?.discoveredEpisodes;
  if (
    !isObject(progress) ||
    !Array.isArray(episodes) ||
    episodes.some((episode) => !Number.isInteger(episode) || episode < 1)
  ) {
    throw new Error("阅读进度.discoveredEpisodes 无效，不能确认校验回执");
  }
  for (const episode of episodes) {
    const filename = `第${String(episode).padStart(3, "0")}集.json`;
    expected.add(asRootRelativePath(skillRoot, path.join(cacheRoot, "单集原文", filename)));
    expected.add(asRootRelativePath(skillRoot, path.join(cacheRoot, "单集分析", filename)));
  }

  const screenplayRoot = path.join(skillRoot, "剧本");
  const screenplayEntries = await fs.readdir(screenplayRoot, { withFileTypes: true });
  for (const entry of screenplayEntries) {
    if (
      entry.isFile() &&
      !entry.name.startsWith("~$") &&
      [".docx", ".txt"].includes(path.extname(entry.name).toLowerCase())
    ) {
      expected.add(asRootRelativePath(skillRoot, path.join(screenplayRoot, entry.name)));
    }
  }
  return expected;
};

const validateReceiptShape = (receipt) => {
  if (
    !hasExactKeys(receipt, RECEIPT_FIELDS) ||
    receipt.version !== VALIDATION_RECEIPT_VERSION ||
    receipt.validatorProtocolVersion !== VALIDATOR_PROTOCOL_VERSION ||
    !SHA256_RE.test(receipt.snapshotFingerprint) ||
    !Number.isFinite(Date.parse(receipt.validatedAt)) ||
    !Array.isArray(receipt.files) ||
    receipt.files.length === 0
  ) {
    throw new Error("资产校验回执结构、版本或协议无效，请重新运行正式校验");
  }
  const paths = new Set();
  for (const file of receipt.files) {
    if (
      !hasExactKeys(file, FILE_FIELDS) ||
      typeof file.path !== "string" ||
      !file.path ||
      file.path.includes("\\") ||
      path.posix.normalize(file.path) !== file.path ||
      file.path.split("/").some((part) => !part || part === "." || part === "..") ||
      (file.sha256 !== "missing" && !SHA256_RE.test(file.sha256)) ||
      paths.has(file.path)
    ) {
      throw new Error("资产校验回执文件清单无效，请重新运行正式校验");
    }
    paths.add(file.path);
  }
  if (canonicalSha256({ files: receipt.files }) !== receipt.snapshotFingerprint) {
    throw new Error("资产校验回执指纹无效，请重新运行正式校验");
  }
  return paths;
};

export const requireCurrentValidationReceipt = async (skillRoot) => {
  const root = await fs.realpath(path.resolve(skillRoot));
  const cacheRoot = await resolveScreenplayCacheRoot(root);
  const receiptPath = path.join(cacheRoot, ".validation_receipt.json");
  let receipt;
  try {
    receipt = parseJsonText(await fs.readFile(receiptPath, "utf8"), "资产校验回执");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error("缺少正式资产校验回执，请先运行资产校验");
    }
    throw error;
  }
  const receiptPaths = validateReceiptShape(receipt);
  const expectedPaths = await readExpectedValidationPaths(root, cacheRoot);
  if (
    receiptPaths.size !== expectedPaths.size ||
    [...expectedPaths].some((relative) => !receiptPaths.has(relative))
  ) {
    throw new Error("资产校验输入集合已变化，请重新运行正式校验");
  }
  for (const file of receipt.files) {
    const absolute = path.resolve(root, ...file.path.split("/"));
    if (asRootRelativePath(root, absolute) !== file.path) {
      throw new Error(`资产校验回执路径不安全：${file.path}`);
    }
    const snapshot = await readStableFileSnapshot(absolute);
    const currentSha256 = snapshot.exists ? snapshot.sha256 : "missing";
    if (currentSha256 !== file.sha256) {
      throw new Error(`资产校验输入已变化，请重新运行正式校验：${file.path}`);
    }
  }
  return Object.freeze({
    version: receipt.version,
    validatorProtocolVersion: receipt.validatorProtocolVersion,
    snapshotFingerprint: receipt.snapshotFingerprint,
    validatedAt: receipt.validatedAt,
  });
};

export const queueValidationReceiptMatches = (queue, receipt) => {
  const binding = queue?.validationReceipt;
  return (
    hasExactKeys(binding, [
      "version",
      "validatorProtocolVersion",
      "snapshotFingerprint",
      "validatedAt",
    ]) &&
    binding.version === receipt.version &&
    binding.validatorProtocolVersion === receipt.validatorProtocolVersion &&
    binding.snapshotFingerprint === receipt.snapshotFingerprint &&
    binding.validatedAt === receipt.validatedAt
  );
};
