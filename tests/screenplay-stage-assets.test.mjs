import test from 'node:test';
import assert from 'node:assert/strict';
import { projectScreenplayStageAssets } from '../src/ui/features/workbench/screenplay-stage-assets.mjs';
test('stage list exposes episode 60 people while scene lane and common commit are at episode 43', () => {
  const scar={visualId:'scar',entityId:'scar-entity',assetName:'疤脸【军用大衣寸头形态】'};
  const status={assetDirectory:{committedEpisodes:43,visuals:[{visualId:'early'}]},categoryProgress:[
    {category:'people',completedEpisodes:60,directory:{visuals:[scar],entities:[{entityId:'scar-entity',name:'疤脸'}]}},
    {category:'scenes',completedEpisodes:43,directory:{visuals:[{visualId:'scene43'}],entities:[]}},
    {category:'props',completedEpisodes:43,directory:{visuals:[],entities:[]}},
    {category:'creatures',completedEpisodes:60,directory:{visuals:[],entities:[]}}
  ]};
  const before=structuredClone(status), projected=projectScreenplayStageAssets(status);
  assert.deepEqual(projected.visuals.map(v=>v.visualId),['scar','scene43']);
  assert.equal(projected.entities[0].name,'疤脸');
  assert.deepEqual(status,before);
  assert.deepEqual(projectScreenplayStageAssets({assetDirectory:{visuals:[scar]}}).visuals,[scar]);
});
