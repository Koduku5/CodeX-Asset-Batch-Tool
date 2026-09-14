import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const CANDIDATE_CATEGORIES = Object.freeze([
  'people', 'scenes', 'props', 'creatures', 'scene_props'
]);

export const SCREENPLAY_WORLD_PROMPT_FIXTURE = 'world test prompt\n';

export const installScreenplayAgentPromptFixtures = async (engineRoot) => {
  const analysisRoot = join(engineRoot, 'assets', '剧本资产分析');
  const candidateRoot = join(analysisRoot, '候选提取');
  await mkdir(candidateRoot, { recursive: true });
  await Promise.all(CANDIDATE_CATEGORIES.map((category) => (
    writeFile(join(candidateRoot, `${category}.md`), `${category} test prompt\n`, 'utf8')
  )));
  await writeFile(join(analysisRoot, '单集主会话.md'), 'episode parent test prompt\n', 'utf8');
  await writeFile(join(analysisRoot, '实体视觉归并.md'), 'entity visual merge test prompt\n', 'utf8');
  await writeFile(join(analysisRoot, '关联覆盖.md'), 'association coverage test prompt\n', 'utf8');
  await writeFile(join(analysisRoot, '剧情事件.md'), 'independent narrative test prompt\n', 'utf8');
  await writeFile(join(analysisRoot, '剧情重要性.md'), 'importance test prompt\n', 'utf8');
  await writeFile(join(analysisRoot, '世界观.md'), SCREENPLAY_WORLD_PROMPT_FIXTURE, 'utf8');
};
