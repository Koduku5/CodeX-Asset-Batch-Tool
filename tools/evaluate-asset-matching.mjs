import { readFile } from 'node:fs/promises';
import { evaluateAssetMatching } from '../src/server/screenplay-pipeline/asset-matching-evaluation.mjs';

if (process.argv.length !== 3) throw new Error('用法：node tools/evaluate-asset-matching.mjs <人工标注用例.json>');
const cases = JSON.parse(await readFile(process.argv[2], 'utf8'));
const result = evaluateAssetMatching(cases);
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
if (!result.thresholdsMet) process.exitCode = 1;
