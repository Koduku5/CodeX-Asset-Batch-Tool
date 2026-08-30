import { createHash } from 'node:crypto';
import { extname } from 'node:path';

import { PROJECT_STORAGE_LAYOUT_VERSION } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import {
  SCREENPLAY_PIPELINE_OWNER,
  SCREENPLAY_PIPELINE_PROTOCOL_VERSION,
  fail
} from './contracts.mjs';

const LABEL_NUMBER = '[0-9零〇一二两三四五六七八九十百]+';
const MARKDOWN_HEADING = '(?:#{1,6}[ \\t]+)?';
const LABEL_SUFFIX = '(?:$|[ \\t]+.*|[：:、.\\-—].*)';
const EPISODE_HEADING = new RegExp(
  `^${MARKDOWN_HEADING}第\\s*${LABEL_NUMBER}\\s*集${LABEL_SUFFIX}`,
  'u'
);
const SCENE_HEADING = new RegExp(
  `^${MARKDOWN_HEADING}(?:(?:第\\s*${LABEL_NUMBER}\\s*场|场景\\s*${LABEL_NUMBER})${LABEL_SUFFIX}|${LABEL_NUMBER}\\s*[-－]\\s*${LABEL_NUMBER}(?:$|[ \\t]+.*))`,
  'u'
);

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

const parseEpisodes = (normalizedText) => {
  const byteLength = Buffer.byteLength(normalizedText, 'utf8');
  const lines = normalizedLines(normalizedText);
  const episodeHeadings = lines.filter((line) => EPISODE_HEADING.test(line.text));
  return episodeHeadings.map((heading, episodeOffset) => {
    const endByte = episodeHeadings[episodeOffset + 1]?.startByte ?? byteLength;
    const scenes = lines
      .filter((line) => line.startByte >= heading.startByte && line.startByte < endByte)
      .filter((line) => SCENE_HEADING.test(line.text));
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

export const prepareScreenplaySource = ({ projectId, filename, buffer, createdAt }) => {
  if (!['.txt', '.md'].includes(extname(filename).toLocaleLowerCase('en-US'))) {
    fail('UNSUPPORTED_SCREENPLAY_TYPE', '当前视觉资产生产管线只接受 TXT 或 Markdown 剧本');
  }
  if (!(buffer instanceof Uint8Array)) fail('INVALID_UPLOAD_BODY', '剧本内容必须是字节数据');
  let decoded;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (error) {
    fail('SCREENPLAY_ENCODING_UNSUPPORTED', 'TXT 剧本必须使用 UTF-8 编码', error);
  }
  const normalizedText = decoded.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').normalize('NFC');
  const episodes = indexScenes(parseEpisodes(normalizedText));
  if (episodes.length === 0 || episodes.every((episode) => episode.scenes.length === 0)) {
    fail(
      'SCREENPLAY_BOUNDARIES_UNRECOGNIZED',
      '无法同时识别剧本的集边界和场景边界；不会创建可运行项目'
    );
  }
  const sourceManifest = Object.freeze([Object.freeze({
    name: filename,
    size: buffer.byteLength,
    sha256: createHash('sha256').update(buffer).digest('hex')
  })]);
  const sourceFingerprint = sourceFingerprintFor(sourceManifest);
  return Object.freeze({
    source: Object.freeze({ filename, buffer: Buffer.from(buffer) }),
    document: Object.freeze({
      protocolVersion: SCREENPLAY_PIPELINE_PROTOCOL_VERSION,
      layoutVersion: PROJECT_STORAGE_LAYOUT_VERSION,
      owner: SCREENPLAY_PIPELINE_OWNER,
      projectId,
      phase: 'ready',
      sourceFilename: filename,
      sourceManifest,
      sourceFingerprint,
      sourceFrozenAt: null,
      normalizedByteLength: Buffer.byteLength(normalizedText, 'utf8'),
      normalizedText,
      episodes: Object.freeze(episodes),
      createdAt,
      updatedAt: createdAt
    })
  });
};
