import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { parseStructuredSceneHeading } from './screenplay-structure-cues.mjs';

import { PROJECT_STORAGE_LAYOUT_VERSION } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import {
  SCREENPLAY_PIPELINE_OWNER,
  SCREENPLAY_PIPELINE_PROTOCOL_VERSION,
  fail
} from './contracts.mjs';

const LABEL_NUMBER = '[0-9０-９零〇一二两三四五六七八九十百]+';
const MARKDOWN_HEADING = '(?:#{1,6}[ \\t]+)?';
const LABEL_SUFFIX = '(?:$|[ \\t：:、.\\-—（(].*)';
const EPISODE_HEADING = new RegExp(
  `^${MARKDOWN_HEADING}第\\s*${LABEL_NUMBER}\\s*集(.*)$`,
  'u'
);
const EPISODE_END = new RegExp(
  `^${MARKDOWN_HEADING}第\\s*${LABEL_NUMBER}\\s*集\\s*[（(]?\\s*(?:完|结束|终)\\s*[）)]?\\s*[。.!！]?$`,
  'u'
);
const SCENE_CARD_NUMBER = new RegExp(`^${MARKDOWN_HEADING}${LABEL_NUMBER}\\s*[：:]$`, 'u');
const SCENE_CARD_HEADING = new RegExp(`^${MARKDOWN_HEADING}场景\\s*[：:]\\s*\\S.*$`, 'u');
const SCENE_HEADING = new RegExp(
  `^${MARKDOWN_HEADING}(?:(?:第\\s*${LABEL_NUMBER}\\s*场|场景\\s*${LABEL_NUMBER})${LABEL_SUFFIX}|${LABEL_NUMBER}\\s*[-－—]\\s*${LABEL_NUMBER}(?:$|[ \\t：:、.]+.*|(?=(?:日|夜|昼|晚|早|晨|内|外|黄昏|清晨|傍晚)(?:[/／·、 \\t]|景|$)).*))`,
  'u'
);

export const MAX_NORMALIZED_SCREENPLAY_BYTES = 5 * 1024 * 1024;

const naturalFilenameParts = (filename) => filename
  .toLocaleLowerCase('en-US')
  .split(/([0-9]+)/gu)
  .filter(Boolean)
  .map((part) => (/^[0-9]+$/u.test(part) ? BigInt(part) : part));

const compareCodePoints = (left, right) => left < right ? -1 : left > right ? 1 : 0;

const compareNaturalFilenames = (left, right) => {
  const leftParts = naturalFilenameParts(left.filename);
  const rightParts = naturalFilenameParts(right.filename);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    if (leftParts[index] === undefined) return -1;
    if (rightParts[index] === undefined) return 1;
    if (typeof leftParts[index] === typeof rightParts[index]) {
      const comparison = typeof leftParts[index] === 'bigint'
        ? leftParts[index] < rightParts[index] ? -1 : leftParts[index] > rightParts[index] ? 1 : 0
        : compareCodePoints(leftParts[index], rightParts[index]);
      if (comparison !== 0) return comparison;
      continue;
    }
    return typeof leftParts[index] === 'bigint' ? -1 : 1;
  }
  return compareCodePoints(left.filename, right.filename);
};

const normalizedLines = (text) => {
  const lines = [];
  let startByte = 0;
  for (const raw of text.split('\n')) {
    const lineBytes = Buffer.byteLength(raw, 'utf8');
    lines.push(Object.freeze({ raw, text: raw.trim(), startByte, endByte: startByte + lineBytes }));
    startByte += lineBytes + 1;
  }
  return lines;
};

const sceneHeadings = (lines, sourceBytes) => {
  const headings = [];
  let previous = null;
  for (const line of lines) {
    if (!line.text) continue;
    if (SCENE_CARD_HEADING.test(line.text)) {
      // A separate scene number belongs to the following card, including any
      // blank lines. Slice the original text so labels and UTF-8 spans agree.
      const startByte = previous && SCENE_CARD_NUMBER.test(previous.text)
        ? previous.startByte : line.startByte;
      headings.push({
        ...line,
        startByte,
        text: sourceBytes.subarray(startByte, line.endByte).toString('utf8').trim()
      });
    } else if (SCENE_HEADING.test(line.text) || /^[【\[].+[】\]]$/u.test(line.text) && parseStructuredSceneHeading(line.text)) {
      headings.push(line);
    }
    previous = line;
  }
  return headings;
};

const parseEpisodes = (normalizedText) => {
  const sourceBytes = Buffer.from(normalizedText, 'utf8');
  const byteLength = sourceBytes.byteLength;
  const lines = normalizedLines(normalizedText);
  const episodeHeadings = lines.filter((line, index) => {
    const match = EPISODE_HEADING.exec(line.text);
    if (!match || EPISODE_END.test(line.text)) return false;
    if (new RegExp(`^${LABEL_SUFFIX}$`, 'u').test(match[1])) return true;
    // Compact titles need structural support; an ordinary sentence mentioning
    // "第1集的录像" must stay in the current scene.
    const next = lines.slice(index + 1).find(value => value.text);
    return !/[，,。；;：:]/u.test(match[1]) && Boolean(next && (SCENE_HEADING.test(next.text)
      || SCENE_CARD_HEADING.test(next.text) || SCENE_CARD_NUMBER.test(next.text)
      || /^[【\[].+[】\]]$/u.test(next.text) && parseStructuredSceneHeading(next.text)));
  });
  return episodeHeadings.map((heading, episodeOffset) => {
    const endByte = episodeHeadings[episodeOffset + 1]?.startByte ?? byteLength;
    const scenes = sceneHeadings(lines.filter(
      (line) => line.startByte >= heading.startByte && line.startByte < endByte
    ), sourceBytes);
    // A scene number is an evidence locator, not a mandatory authoring field.
    // Preserve unlabelled prose as a range; never invent a location or rewrite it.
    const bodyBeforeFirstScene = lines.some(line => line.startByte > heading.startByte
      && line.startByte < (scenes[0]?.startByte ?? endByte) && line.text && !EPISODE_END.test(line.text));
    if (!scenes.length || bodyBeforeFirstScene) scenes.unshift(heading);
    return Object.freeze({
      episodeIndex: episodeOffset + 1,
      originalLabel: heading.text,
      labelSpan: Object.freeze({ startByte: heading.startByte, endByte: heading.endByte }),
      sourceSpan: Object.freeze({ startByte: heading.startByte, endByte }),
      scenes
    });
  });
};

const indexScenes = (episodes) => {
  let sceneIndex = 0;
  return episodes.map((episode) => Object.freeze({
    episodeIndex: episode.episodeIndex,
    originalLabel: episode.originalLabel,
    labelSpan: episode.labelSpan,
    sourceSpan: episode.sourceSpan,
    scenes: Object.freeze(episode.scenes.map((heading, sceneOffset) => {
      sceneIndex += 1;
      const endByte = episode.scenes[sceneOffset + 1]?.startByte ?? episode.sourceSpan.endByte;
      return Object.freeze({
        sceneIndex,
        episodeIndex: episode.episodeIndex,
        originalLabel: heading.text,
        labelSpan: Object.freeze({ startByte: heading.startByte, endByte: heading.endByte }),
        sourceSpan: Object.freeze({ startByte: heading.startByte, endByte })
      });
    }))
  }));
};

export const sourceFingerprintFor = (sourceManifest) => createHash('sha256')
  .update('ka-screenplay-source-v1\0', 'utf8')
  .update(JSON.stringify(sourceManifest), 'utf8')
  .digest('hex');

const normalizeSourceText = (text) => text
  .replace(/^\uFEFF/u, '')
  .replace(/\r\n?/gu, '\n')
  .normalize('NFC');

const prepareSource = async ({ filename, buffer }, extractDocxText) => {
  if (!(buffer instanceof Uint8Array)) fail('INVALID_UPLOAD_BODY', '剧本内容必须是字节数据');
  const extension = extname(filename).toLocaleLowerCase('en-US');
  if (extension === '.docx') {
    let extracted;
    try {
      extracted = await extractDocxText({ filename, buffer: Buffer.from(buffer) });
    } catch (error) {
      if (['SCREENPLAY_BODY_TOO_LARGE', 'SCREENPLAY_DOCX_INVALID'].includes(error?.code)) throw error;
      fail('SCREENPLAY_DOCX_INVALID', `无法提取 Word 剧本正文：${filename}`, error);
    }
    if (typeof extracted !== 'string') {
      fail('SCREENPLAY_DOCX_INVALID', `Word 剧本正文提取结果无效：${filename}`);
    }
    return Object.freeze({
      filename,
      buffer: Buffer.from(buffer),
      normalizedText: normalizeSourceText(extracted)
    });
  }
  if (!['.txt', '.md'].includes(extension)) {
    fail('UNSUPPORTED_SCREENPLAY_TYPE', '当前视觉资产生产管线只接受 TXT、Markdown 或 DOCX 剧本');
  }
  let decoded;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (error) {
    fail('SCREENPLAY_ENCODING_UNSUPPORTED', 'TXT 剧本必须使用 UTF-8 编码', error);
  }
  return Object.freeze({
    filename,
    buffer: Buffer.from(buffer),
    normalizedText: normalizeSourceText(decoded)
  });
};

export const prepareScreenplaySource = async ({
  projectId,
  filename,
  buffer,
  sources = null,
  extractDocxText,
  createdAt
}) => {
  const requestedSources = sources ?? [{ filename, buffer }];
  if (!Array.isArray(requestedSources) || requestedSources.length === 0) {
    fail('INVALID_UPLOAD_BODY', '至少需要一个剧本来源');
  }
  if (typeof extractDocxText !== 'function') {
    throw new TypeError('extractDocxText must be a function');
  }
  const orderedSources = [...requestedSources].sort(compareNaturalFilenames);
  if (new Set(orderedSources.map((source) => source.filename)).size !== orderedSources.length) {
    fail('DUPLICATE_SCREENPLAY_FILENAME', '剧本来源文件名不能重复');
  }
  const preparedSources = [];
  for (const source of orderedSources) {
    preparedSources.push(await prepareSource(source, extractDocxText));
  }
  const normalizedText = preparedSources.map((source) => source.normalizedText).join('\n');
  const normalizedByteLength = Buffer.byteLength(normalizedText, 'utf8');
  if (normalizedByteLength > MAX_NORMALIZED_SCREENPLAY_BYTES) {
    fail(
      'SCREENPLAY_BODY_TOO_LARGE',
      `规范化剧本正文总量不能超过 ${MAX_NORMALIZED_SCREENPLAY_BYTES} 字节`
    );
  }
  const episodes = indexScenes(parseEpisodes(normalizedText));
  if (episodes.length === 0 || episodes.every((episode) => episode.scenes.length === 0)) {
    fail(
      'SCREENPLAY_BOUNDARIES_UNRECOGNIZED',
      '无法识别剧本的集边界；请至少保留“第1集”这样的集标题，场次标题可以省略'
    );
  }
  const sourceManifest = Object.freeze(preparedSources.map((source) => Object.freeze({
    name: source.filename,
    size: source.buffer.byteLength,
    sha256: createHash('sha256').update(source.buffer).digest('hex')
  })));
  const sourceFingerprint = sourceFingerprintFor(sourceManifest);
  return Object.freeze({
    sources: Object.freeze(preparedSources.map((source) => Object.freeze({
      filename: source.filename,
      buffer: source.buffer
    }))),
    document: Object.freeze({
      protocolVersion: SCREENPLAY_PIPELINE_PROTOCOL_VERSION,
      layoutVersion: PROJECT_STORAGE_LAYOUT_VERSION,
      owner: SCREENPLAY_PIPELINE_OWNER,
      projectId,
      phase: 'ready',
      sourceFilename: preparedSources[0].filename,
      sourceManifest,
      sourceFingerprint,
      sourceFrozenAt: null,
      normalizedByteLength,
      normalizedText,
      episodes: Object.freeze(episodes),
      createdAt,
      updatedAt: createdAt
    })
  });
};
