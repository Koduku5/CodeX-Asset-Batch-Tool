import React from 'react';
import { ScreenplayReviewWorkspace } from '../../src/ui/features/workbench/screenplay-review-workspace';

const candidates = [
  { candidateId: 'c1', proposedName: '林舟', category: 'characters', episodeIndex: 1, scriptSetting: '黑色立领常服，左眉有一道旧伤。', occurrenceFacts: [{ text: '林舟摘下帽子，左眉旧伤露了出来。' }] },
  { candidateId: 'c2', proposedName: '戴帽男子', category: 'characters', episodeIndex: 2, scriptSetting: '与林舟相似的面孔，帽檐遮住左眉。', occurrenceFacts: [{ text: '戴帽男子从后门离开，身份尚未揭示。' }] },
  { candidateId: 'c3', proposedName: '林舟（礼服）', category: 'characters', episodeIndex: 3, scriptSetting: '白色礼服，银灰领带；保留左眉旧伤。', occurrenceFacts: [{ text: '他换上礼服走进宴会厅。' }] },
];
const initial = candidates.map((c, i) => ({ draftAssetId: `draft-${i}`, assetName: c.proposedName, category: c.category,
  candidateIds: [c.candidateId], identity: { identityCandidateId: i === 2 ? 'c1' : c.candidateId, decision: i === 1 ? 'pending' : 'new' } }));
export function ReviewDemo() {
  const [assets, setAssets] = React.useState<any[]>(structuredClone(initial));
  const [pending, setPending] = React.useState(['c1', 'c2']);
  const [history, setHistory] = React.useState<any[]>([]);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [mergeName, setMergeName] = React.useState('');
  const [approved, setApproved] = React.useState(false);
  const candidateCache = React.useRef(new Map(candidates.map((c) => [c.candidateId, c])));
  const command = async (cmd: any) => {
    setHistory((h) => [...h, { assets: structuredClone(assets), pending: [...pending] }]);
    const target = assets.find((a) => a.draftAssetId === cmd.draftAssetId);
    let next = structuredClone(assets);
    if (cmd.type === 'delete') next = next.filter((a) => a.draftAssetId !== cmd.draftAssetId);
    if (cmd.type === 'rename') next.find((a) => a.draftAssetId === cmd.draftAssetId).assetName = cmd.assetName;
    if (cmd.type === 'change_category') next.find((a) => a.draftAssetId === cmd.draftAssetId).category = cmd.category;
    if (cmd.type === 'set_identity') next.find((a) => a.draftAssetId === cmd.draftAssetId).identity = cmd.identity;
    if (cmd.type === 'confirm' && target) setPending((p) => p.filter((id) => !target.candidateIds.includes(id)));
    if (cmd.type === 'merge') {
      const merge = next.filter((a) => cmd.draftAssetIds.includes(a.draftAssetId));
      next = next.filter((a) => !cmd.draftAssetIds.includes(a.draftAssetId));
      next.push({ ...merge[0], assetName: cmd.assetName, candidateIds: merge.flatMap((a) => a.candidateIds) });
      setSelected([]);
    }
    if (cmd.type === 'split') {
      next = next.filter((a) => a.draftAssetId !== cmd.draftAssetId);
      next.push(...cmd.assets.map((a: any, i: number) => ({ ...a, draftAssetId: `${cmd.draftAssetId}-split-${i}` })));
    }
    setAssets(next);
    const remaining = new Set(next.flatMap((a) => a.candidateIds));
    setPending((p) => p.filter((id) => remaining.has(id)));
  };
  const mergeSelection = assets.filter((a) => selected.includes(a.draftAssetId));
  const controller = { review: { draft: { assets, parentReference: history.length ? { demo: true } : null } },
    reviewBusy: false, deliveryBusy: false, mergeName, setMergeName, selectedAssetIds: selected,
    setSelectedAssetIds: setSelected, mergeSelection, mergeAllowed: mergeSelection.length > 1 && Boolean(mergeName.trim()) && new Set(mergeSelection.map((a) => a.category)).size === 1,
    visibleAssets: assets, cases: pending.map((id) => ({ candidateIds: [id], conflictTypes: ['identity'] })),
    candidateCache, submitReviewCommand: command, undo: async () => { const last = history.at(-1); if (last) { setAssets(last.assets); setPending(last.pending); setHistory(history.slice(0, -1)); } },
    approveReview: async () => setApproved(true), reviewApproved: approved, stageComplete: () => approved,
  };
  return <ScreenplayReviewWorkspace controller={controller as Parameters<typeof ScreenplayReviewWorkspace>[0]['controller']} />;
}
