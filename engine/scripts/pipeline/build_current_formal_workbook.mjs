import path from 'node:path';

import { buildCurrentFormalWorkbook } from '../lib/workbook/current-formal-workbook.mjs';

const args = process.argv.slice(2);
if (args.length !== 1 || !String(args[0] ?? '').trim()) {
  throw new Error('用法：node build_current_formal_workbook.mjs <project-root>');
}

const result = await buildCurrentFormalWorkbook({ projectRoot: path.resolve(args[0]) });
console.log(`saved ${result.workbookPath}`);
console.log(`formal-assets ${result.formalAssetsSha256}`);
console.log(`workbook ${result.workbookSha256}`);
