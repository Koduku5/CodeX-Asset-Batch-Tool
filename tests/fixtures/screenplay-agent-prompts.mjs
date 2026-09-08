import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const CANDIDATE_CATEGORIES = Object.freeze([
  'characters', 'extras', 'scenes', 'props', 'creatures'
]);

export const SCREENPLAY_WORLD_PROMPT_FIXTURE = 'world test prompt\n';

export const installScreenplayAgentPromptFixtures = async (engineRoot) => {
  const analysisRoot = join(engineRoot, 'assets', '剧本资产分析');
  const candidateRoot = join(analysisRoot, '候选提取');
  await mkdir(candidateRoot, { recursive: true });
  await Promise.all(CANDIDATE_CATEGORIES.map((category) => (
    writeFile(join(candidateRoot, `${category}.md`), `${category} test prompt\n`, 'utf8')
  )));
  await writeFile(join(analysisRoot, '归并.md'), 'merge test prompt\n', 'utf8');
  await writeFile(join(analysisRoot, '实体视觉归并.md'), 'entity visual merge test prompt\n', 'utf8');
  await writeFile(join(analysisRoot, '剧情事件.md'), 'independent narrative test prompt\n', 'utf8');
  await writeFile(join(analysisRoot, '世界观.md'), SCREENPLAY_WORLD_PROMPT_FIXTURE, 'utf8');
};
