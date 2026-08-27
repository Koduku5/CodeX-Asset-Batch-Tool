import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  readValidatedPngInfo,
  sha256,
} from "../engine/scripts/lib/pipeline_runtime.mjs";
import { makeGenerationGalleryReceipt } from "../engine/scripts/lib/image-job/gallery-receipt.mjs";
import { getImageRevisionPaths } from "../engine/scripts/lib/image-revision/paths.mjs";
import { recoverCompletedBuiltinProgressFromGallery } from "../engine/scripts/lib/image_queue_gallery_recovery.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const makeFinalRequest = (prompt) => ({
  version: 1,
  prompt,
  promptFingerprint: sha256(JSON.stringify({ version: 1, prompt })),
});

const makeItem = (prompt = "exact final builtin prompt") => ({
  key: "角色:CHAR-001-EP1",
  sheetName: "角色",
  assetId: "CHAR-001-EP1",
  assetName: "阿青",
  outputPath: "输出/资产图/角色/CHAR-001-EP1_阿青.png",
  inputFingerprint: "1".repeat(64),
  assetFingerprint: "2".repeat(64),
  assetInputFingerprint: "3".repeat(64),
  builtinRequest: makeFinalRequest(prompt),
});

const makeFixture = async (t) => {
  const skillRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ka-gallery-recovery-"));
  t.after(() => fs.rm(skillRoot, { recursive: true, force: true }));
  const paths = getImageRevisionPaths(skillRoot);
  const item = makeItem();
  const outputPath = path.join(skillRoot, ...item.outputPath.split("/"));
  await Promise.all([
    fs.mkdir(path.dirname(outputPath), { recursive: true }),
    fs.mkdir(paths.galleryReceiptRoot, { recursive: true }),
  ]);
  await fs.writeFile(outputPath, PNG);
  const outputSnapshot = await readValidatedPngInfo(outputPath);
  const receipt = makeGenerationGalleryReceipt({
    item,
    outputSnapshot,
    usedPrompt: item.builtinRequest.prompt,
    backend: "builtin",
    generationIdentity: "11111111-1111-4111-8111-111111111111",
  });
  await fs.writeFile(
    path.join(paths.galleryReceiptRoot, `${receipt.imageId}.json`),
    `${JSON.stringify(receipt, null, 2)}\n`,
    "utf8",
  );
  return { skillRoot, item, outputPath, receipt };
};

test("restores completed built-in progress only from exact gallery and PNG evidence", async (t) => {
  const fixture = await makeFixture(t);
  const prior = {
    attemptLedger: {
      api: {
        inputFingerprint: fixture.item.inputFingerprint,
        attempts: 0,
        lastError: "",
        updatedAt: "",
      },
    },
  };
  const recovered = await recoverCompletedBuiltinProgressFromGallery({
    skillRoot: fixture.skillRoot,
    items: [fixture.item],
    progressItems: { [fixture.item.key]: prior },
  });

  assert.deepEqual(recovered.recoveredKeys, [fixture.item.key]);
  assert.equal(recovered.items[fixture.item.key].status, "completed");
  assert.equal(recovered.items[fixture.item.key].backend, "builtin");
  assert.equal(
    recovered.items[fixture.item.key].assetInputFingerprint,
    fixture.item.assetInputFingerprint,
  );
  assert.equal(
    recovered.items[fixture.item.key].builtinPromptFingerprint,
    fixture.item.builtinRequest.promptFingerprint,
  );
  assert.equal(recovered.items[fixture.item.key].file.sha256, fixture.receipt.file.sha256);
  assert.equal(recovered.items[fixture.item.key].attemptLedger.builtin.attempts, 1);
  assert.deepEqual(recovered.items[fixture.item.key].attemptLedger.api, prior.attemptLedger.api);
});

test("does not restore when the final prompt or current PNG differs from the receipt", async (t) => {
  const fixture = await makeFixture(t);
  const changedPromptItem = makeItem("a newly classified prompt");
  const promptMismatch = await recoverCompletedBuiltinProgressFromGallery({
    skillRoot: fixture.skillRoot,
    items: [changedPromptItem],
    progressItems: { [changedPromptItem.key]: { attemptLedger: {} } },
  });
  assert.deepEqual(promptMismatch.recoveredKeys, []);
  assert.equal(promptMismatch.items[changedPromptItem.key].status, undefined);

  await fs.writeFile(fixture.outputPath, "not a PNG", "utf8");
  const fileMismatch = await recoverCompletedBuiltinProgressFromGallery({
    skillRoot: fixture.skillRoot,
    items: [fixture.item],
    progressItems: { [fixture.item.key]: { attemptLedger: {} } },
  });
  assert.deepEqual(fileMismatch.recoveredKeys, []);
  assert.equal(fileMismatch.items[fixture.item.key].status, undefined);
});

test("ignores an invalid immutable receipt without failing queue reconstruction", async (t) => {
  const fixture = await makeFixture(t);
  const paths = getImageRevisionPaths(fixture.skillRoot);
  await fs.writeFile(
    path.join(paths.galleryReceiptRoot, `img-${"f".repeat(64)}.json`),
    "{invalid",
    "utf8",
  );
  const recovered = await recoverCompletedBuiltinProgressFromGallery({
    skillRoot: fixture.skillRoot,
    items: [fixture.item],
    progressItems: { [fixture.item.key]: { attemptLedger: {} } },
  });
  assert.equal(recovered.skippedInvalidReceipts, 1);
  assert.deepEqual(recovered.recoveredKeys, [fixture.item.key]);
});

test("a receipt in the project gallery trash never restores incremental completion", async (t) => {
  const fixture = await makeFixture(t);
  const paths = getImageRevisionPaths(fixture.skillRoot);
  await fs.writeFile(path.join(paths.galleryRoot, "trash-state.v1.json"), `${JSON.stringify({
    version: 1,
    updatedAt: "2026-08-25T00:00:00.000Z",
    entries: [{
      deletionId: `gallery-delete-${"a".repeat(32)}`,
      scope: "branch",
      imageIds: [fixture.receipt.imageId],
      assetKey: fixture.receipt.asset.key,
      assetId: fixture.receipt.asset.id,
      assetName: fixture.receipt.asset.name,
      assetType: fixture.receipt.asset.type,
      previousCurrentImageId: fixture.receipt.imageId,
      deletedAt: "2026-08-25T00:00:00.000Z",
      purgeAt: "2026-09-01T00:00:00.000Z",
    }],
  }, null, 2)}\n`, "utf8");

  const recovered = await recoverCompletedBuiltinProgressFromGallery({
    skillRoot: fixture.skillRoot,
    items: [fixture.item],
    progressItems: {
      [fixture.item.key]: {
        status: "completed",
        backend: "builtin",
        outputPath: fixture.item.outputPath,
        inputFingerprint: fixture.item.inputFingerprint,
        assetFingerprint: fixture.item.assetFingerprint,
        builtinPromptFingerprint: fixture.item.builtinRequest.promptFingerprint,
        attemptLedger: {},
      },
    },
  });

  assert.deepEqual(recovered.recoveredKeys, []);
  assert.deepEqual(recovered.invalidatedKeys, [fixture.item.key]);
  assert.equal(recovered.items[fixture.item.key].status, undefined);
});
