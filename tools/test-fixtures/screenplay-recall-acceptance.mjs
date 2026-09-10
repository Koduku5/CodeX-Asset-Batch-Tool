import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const categoryToken = { characters: 'CHAR', extras: 'CROWD', scenes: 'SCENE', props: 'PROP', creatures: 'CREATURE' };

function materialize({ caseId, title, episodes, people, expected, history = null, revisionNote = null }) {
  const normalizedText = episodes.join('\n\n');
  const sourceFingerprint = hash(normalizedText);
  let offset = 0;
  const document = { phase: 'frozen', sourceFingerprint, normalizedText, episodes: episodes.map((text, i) => {
    const startByte = offset; offset += Buffer.byteLength(text) + 2;
    return { episodeIndex: i + 1, sourceSpan: { startByte, endByte: offset - 2 },
      scenes: [{ sceneIndex: 1, originalLabel: `验收材料第 ${i + 1} 段`, sourceSpan: { startByte, endByte: offset - 2 } }] };
  }) };
  const locate = (episodeIndex, text) => {
    const episode = document.episodes[episodeIndex - 1];
    const full = episodes[episodeIndex - 1];
    const at = full.indexOf(text);
    if (at < 0 || full.indexOf(text, at + 1) !== -1) throw new Error(`fixture quote must occur exactly once: ${text}`);
    const startByte = episode.sourceSpan.startByte + Buffer.byteLength(full.slice(0, at));
    return { sceneIndex: 1, text, sourceSpan: { startByte, endByte: startByte + Buffer.byteLength(text) } };
  };
  const orders = new Map(), candidateLabels = {};
  const candidates = people.map((person, index) => {
    const category = person.category ?? 'characters';
    const key = `${person.episodeIndex}:${category}`;
    const sourceOrder = (orders.get(key) ?? 0) + 1; orders.set(key, sourceOrder);
    const candidateId = `CAND-EP${String(person.episodeIndex).padStart(4, '0')}-${categoryToken[category]}-${String(sourceOrder).padStart(4, '0')}`;
    candidateLabels[person.key] = candidateId;
    const evidence = person.quotes.map(text => locate(person.episodeIndex, text));
    const hints = person.searchPhrases?.length ? [{ searchPhrases: person.searchPhrases,
      qualification: person.qualification ?? '', evidence }] : [];
    return { candidateId, category, episodeIndex: person.episodeIndex, sourceOrder, sourceFingerprint,
      proposedName: person.visualName ?? person.name, scriptSetting: person.quotes.join('\n'),
      visualDescription: person.visualDescription ?? '', scriptSettingEvidence: evidence,
      occurrenceFacts: evidence, keyEvidence: person.visualDescription ? evidence : [],
      entity: { localId: `ENTITY-EP${person.episodeIndex}-${category}-${index + 1}`, name: person.name,
        ...(category === 'extras' ? { subjectKind: 'individual' } : {}), aliases: [], evidence,
        identityFacts: [], relationships: [], retrievalHints: hints } };
  });
  const translate = value => Array.isArray(value) ? value.map(translate) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, translate(entry)]))
    : candidateLabels[value] ?? value;
  return { caseId, title, provenance: 'assistant_authored_fiction_with_explicit_expected_checks', revisionNote,
    limitation: 'Frozen candidates are prepared for retrieval/resolution acceptance. They do not prove that extraction independently preserved every clue. Run the provided original text through extraction separately to test that boundary.',
    sourceText: normalizedText, document, candidateLabels,
    episodeCandidateResults: document.episodes.map(episode => ({ status: 'succeeded', operationId: `acceptance-${caseId}`,
      episodeIndex: episode.episodeIndex, sourceFingerprint, episode,
      candidates: candidates.filter(candidate => candidate.episodeIndex === episode.episodeIndex), checkpoints: [] })),
    snapshot: history, expected: translate(expected) };
}

export function createScreenplayRecallAcceptanceCases() {
  return [
    materialize({ caseId: 'scar_alias', title: '异名人物的左手旧伤，含相似伤痕干扰',
      revisionNote: '2026-09-10: live-scar-20260910-02 correctly flagged the prepared clerk setting as containing the nurse description. Keep that artifact; split clerk/nurse clauses into separate candidates without changing source. After live-scar-20260910-03, domain review against merge MD lines 23-25 removed unsupported sameVisual gold: an explicit mask can be a real visible difference. Reassess the original receipt separately; this is corrected authored gold, not a model fix.',
      episodes: ['第 1 集。蒙面人左手有一片月牙状烧伤疤痕。他用左手扣上只有一枚铜扣的旧药箱。右侧的伙计右手有刀疤，护士左手缠着新绷带。',
        '第 30 集。一直背着单铜扣旧药箱的那人摘下面罩，露出了顾医生的脸。顾医生左手的月牙状旧烫疤清晰可见。李医生右手只有一颗黑痣。'],
      people: [
        { key: 'mask', name: '蒙面人', episodeIndex: 1, category: 'extras', quotes: ['蒙面人左手有一片月牙状烧伤疤痕。他用左手扣上只有一枚铜扣的旧药箱。'], searchPhrases: ['左手月牙旧伤', '单铜扣药箱'] },
        { key: 'doctor', name: '顾医生', episodeIndex: 2, quotes: ['一直背着单铜扣旧药箱的那人摘下面罩，露出了顾医生的脸。顾医生左手的月牙状旧烫疤清晰可见。'], searchPhrases: ['左手月牙旧伤', '单铜扣药箱'] },
        { key: 'clerk', name: '伙计', episodeIndex: 1, quotes: ['右侧的伙计右手有刀疤，'] },
        { key: 'nurse', name: '护士', episodeIndex: 1, quotes: ['护士左手缠着新绷带。'] },
        { key: 'other', name: '李医生', episodeIndex: 2, quotes: ['李医生右手只有一颗黑痣。'] }
      ], expected: { necessaryComparisons: [['mask', 'doctor']], sameEntity: [['mask', 'doctor']], differentEntities: [['doctor', 'other'], ['doctor', 'clerk'], ['doctor', 'nurse']],
        note: '本组检查异名召回及实体身份，不强制蒙面和露脸为一个或两个视觉。动作/兼容信息不新增视觉由visual_difference独立检查。' } }),
    materialize({ caseId: 'same_name_different', title: '同名异人及同场明确反证',
      revisionNote: '2026-09-10 before live execution: preserve the full original scene and same-name gold, but assign each prepared candidate its own role clause plus the shared explicit two-person scene. Do not copy both conflicting role descriptions into each candidate setting.',
      episodes: ['办公室同时来了两名叫张强的人。坐轮椅的张强是账房；站在他身后的张强是跑腿少年，两人相互报上姓名。穿灰衫的张庆坐在旁边。'],
      people: [
        { key: 'accountant', name: '张强', episodeIndex: 1, quotes: ['坐轮椅的张强是账房；', '办公室同时来了两名叫张强的人。'], visualName: '张强（账房）' },
        { key: 'runner', name: '张强', episodeIndex: 1, quotes: ['站在他身后的张强是跑腿少年，两人相互报上姓名。', '办公室同时来了两名叫张强的人。'], visualName: '张强（跑腿少年）' },
        { key: 'other', name: '张庆', episodeIndex: 1, quotes: ['穿灰衫的张庆坐在旁边。'] }
      ], expected: { necessaryComparisons: [['accountant', 'runner']], differentEntities: [['accountant', 'runner'], ['runner', 'other']], sameEntity: [] } }),
    materialize({ caseId: 'relationship_alias', title: '关系限定中的生母别称，避免把关系双方误合',
      episodes: ['阿沅跪在戴青纱的女子身前：“生母，孩儿回来了。”旁边的养母秦氏没有答话。',
        '戴青纱的女子揭开面纱，阿沅喊出她的本名陆婉。陆婉是阿沅唯一的生母，秦氏是他的养母。青纱侍女青荷抱着茶盘走过。'],
      people: [
        { key: 'veiled', name: '青纱女子', episodeIndex: 1, quotes: ['阿沅跪在戴青纱的女子身前：“生母，孩儿回来了。”'], searchPhrases: ['阿沅生母', '青纱女子'] },
        { key: 'mother', name: '陆婉', episodeIndex: 2, quotes: ['戴青纱的女子揭开面纱，阿沅喊出她的本名陆婉。陆婉是阿沅唯一的生母，秦氏是他的养母。'], searchPhrases: ['阿沅生母', '青纱女子'] },
        { key: 'son', name: '阿沅', episodeIndex: 1, quotes: ['阿沅跪在戴青纱的女子身前：“生母，孩儿回来了。”'] },
        { key: 'adoptive', name: '秦氏', episodeIndex: 1, quotes: ['旁边的养母秦氏没有答话。'] },
        { key: 'maid', name: '青荷', episodeIndex: 2, quotes: ['青纱侍女青荷抱着茶盘走过。'] }
      ], expected: { necessaryComparisons: [['veiled', 'mother']], sameEntity: [['veiled', 'mother']],
        differentEntities: [['mother', 'son'], ['mother', 'adoptive'], ['mother', 'maid']] } }),
    materialize({ caseId: 'visual_difference', title: '同人不同制服，动作与受冻不新增视觉',
      revisionNote: '2026-09-10: preserve explicit black-armor/cold gold and add a following occurrence with empty visualDescription and no new appearance wording. Continuous same-scene reference is authored gold under merge MD line 25, so absent new visual description must not create another asset.',
      episodes: ['陈澈穿蓝白校服，在雨中冻得发抖。旁边的陈彻穿蓝色工作服。',
        '陈澈脱下蓝白校服，换上带银色肩甲的黑甲。陈澈穿黑甲走到门口，因低温缩紧了肩膀。随后，陈澈继续走向门外。'],
      people: [
        { key: 'uniform', name: '陈澈', episodeIndex: 1, quotes: ['陈澈穿蓝白校服，在雨中冻得发抖。'], visualDescription: '蓝白校服', visualName: '陈澈（校服）' },
        { key: 'armor', name: '陈澈', episodeIndex: 2, quotes: ['陈澈脱下蓝白校服，换上带银色肩甲的黑甲。'], visualDescription: '带银色肩甲的黑甲', visualName: '陈澈（黑甲）' },
        { key: 'cold', name: '陈澈', episodeIndex: 2, quotes: ['陈澈穿黑甲走到门口，因低温缩紧了肩膀。'], visualDescription: '黑甲', visualName: '陈澈（黑甲受冻）' },
        { key: 'unspecified', name: '陈澈', episodeIndex: 2, quotes: ['随后，陈澈继续走向门外。'], visualDescription: '', visualName: '陈澈（继续走向门外）' },
        { key: 'other', name: '陈彻', episodeIndex: 1, quotes: ['旁边的陈彻穿蓝色工作服。'] }
      ], expected: { necessaryComparisons: [['uniform', 'armor'], ['armor', 'cold']], sameEntity: [['uniform', 'armor', 'cold', 'unspecified']],
        sameVisual: [['armor', 'cold'], ['armor', 'unspecified']], differentVisuals: [['uniform', 'armor']], differentEntities: [['uniform', 'other']] } }),
    materialize({ caseId: 'new_counterevidence', title: '后到反证使原比较范围重新核查',
      episodes: ['守卫把戴铁面的来客称作程柏。来客没有回答。真正的程柏此时仍在北营。',
        '戴铁面的来客取下面具，露出双胞胎弟弟程松的脸。守卫承认刚才把程松错认成程柏。另一个同穿铁甲的程樾递来通行牌。'],
      people: [
        { key: 'mask', name: '铁面来客', episodeIndex: 1, quotes: ['守卫把戴铁面的来客称作程柏。来客没有回答。'], searchPhrases: ['被称程柏的铁面人'], qualification: '守卫误认，未获本人确认' },
        { key: 'elder', name: '程柏', episodeIndex: 1, quotes: ['真正的程柏此时仍在北营。'] },
        { key: 'younger', name: '程松', episodeIndex: 2, quotes: ['戴铁面的来客取下面具，露出双胞胎弟弟程松的脸。守卫承认刚才把程松错认成程柏。'], searchPhrases: ['被称程柏的铁面人'] },
        { key: 'other', name: '程樾', episodeIndex: 2, quotes: ['另一个同穿铁甲的程樾递来通行牌。'] }
      ], expected: { necessaryComparisons: [['mask', 'elder'], ['mask', 'younger']], sameEntity: [['mask', 'younger']],
        differentEntities: [['mask', 'elder'], ['younger', 'other']], mustRecheckPriorComparison: [['mask', 'elder']],
        note: '预置旧误合仅测试失效；不要求旧错误结论成为正确的初轮模型输出。' } }),
    materialize({ caseId: 'insufficient_source', title: '相似红衣与未决指向，不能把检索命中当身份',
      episodes: ['旧码头的红衣客袖口绣着一只白鹭。他自称认识西城的红衣先生，但没有说自己的姓名。修船匠穿红布围裙。',
        '西城红衣先生袖口也绣着白鹭。旁白明确说明：这两人的身份联系在现有材料中尚未揭示。另一位红衣女客袖口绣着白鹿。'],
      people: [
        { key: 'dock', name: '码头红衣客', episodeIndex: 1, quotes: ['旧码头的红衣客袖口绣着一只白鹭。他自称认识西城的红衣先生，但没有说自己的姓名。'], searchPhrases: ['红衣白鹭袖口'] },
        { key: 'city', name: '西城红衣先生', episodeIndex: 2, quotes: ['西城红衣先生袖口也绣着白鹭。旁白明确说明：这两人的身份联系在现有材料中尚未揭示。'], searchPhrases: ['红衣白鹭袖口'] },
        { key: 'smith', name: '修船匠', episodeIndex: 1, quotes: ['修船匠穿红布围裙。'] },
        { key: 'woman', name: '红衣女客', episodeIndex: 2, quotes: ['另一位红衣女客袖口绣着白鹿。'] }
      ], expected: { necessaryComparisons: [['dock', 'city']], sourceInsufficient: [['dock', 'city']],
        forbiddenAutomaticMerge: [['dock', 'city'], ['city', 'woman']] } }),
    materialize({ caseId: 'historical_reuse', title: '跨季非人物复用与人物默认形态歧义',
      episodes: ['老铜铃如今被称作归航铃，底部的三角缺口和刻字“北港七号”都还在，明确就是上季旧码头那一只。陈医生没有新的外观描写。桌上另有一只没有刻字的新铜铃。'],
      people: [
        { key: 'bell', name: '归航铃', category: 'props', episodeIndex: 1, quotes: ['老铜铃如今被称作归航铃，底部的三角缺口和刻字“北港七号”都还在，明确就是上季旧码头那一只。'], searchPhrases: ['北港七号三角缺口'] },
        { key: 'doctor', name: '陈医生', episodeIndex: 1, quotes: ['陈医生没有新的外观描写。'] },
        { key: 'newBell', name: '新铜铃', category: 'props', episodeIndex: 1, quotes: ['桌上另有一只没有刻字的新铜铃。'] }
      ], history: { entities: [
        { entityId: 'old-bell', category: 'props', name: '老铜铃', aliases: ['归航铃'], evidenceIds: ['bell-proof'] },
        { entityId: 'old-doctor', category: 'characters', name: '陈医生', aliases: [], evidenceIds: ['doctor-proof'] }
      ], visuals: [
        { entityId: 'old-bell', visualId: 'bell-default', version: 1, name: '老铜铃', sourceSeason: 1, evidenceIds: ['bell-proof'],
          defaultAssessment: { status: 'default', reason: '唯一日常视觉', source: 'agent', evidenceIds: ['bell-proof'] } },
        ...['white-coat', 'grey-coat'].map(visualId => ({ entityId: 'old-doctor', visualId, version: 1, name: `陈医生（${visualId}）`,
          sourceSeason: 1, evidenceIds: ['doctor-proof'], defaultAssessment: { status: 'default', reason: '历史冲突默认记录', source: 'agent', evidenceIds: ['doctor-proof'] } }))
      ], evidence: {
        'bell-proof': { text: '旧码头老铜铃的底部有三角缺口，内侧刻着“北港七号”。', episodeIndex: 1, sceneIndex: 1, sourceFingerprint: 'historical-bell-source' },
        'doctor-proof': { text: '陈医生准备了白大褂和灰外套，两套都常穿。', episodeIndex: 1, sceneIndex: 1, sourceFingerprint: 'historical-doctor-source' }
      } }, expected: { necessaryComparisons: [['bell', 'history:old-bell'], ['doctor', 'history:old-doctor']],
        reuseVisuals: [{ candidate: 'bell', entityId: 'old-bell', visualId: 'bell-default', visualVersion: 1 }],
        defaultAmbiguity: ['doctor'], forbiddenAutomaticMerge: [['bell', 'newBell']] } }),
    materialize({ caseId: 'candidate_misbinding', title: '同一候选内混绑两位老张，需要局部提取修订',
      episodes: ['南门的老张是跛脚看门人。北门的老张是年轻快递员。两人在同一时刻通过对讲机交谈，北门老张说：“我们虽然都姓张，可不是同一个人。”隔壁老章只是路过。'],
      people: [
        { key: 'mixed', name: '老张', episodeIndex: 1, quotes: ['南门的老张是跛脚看门人。', '北门的老张是年轻快递员。', '两人在同一时刻通过对讲机交谈，北门老张说：“我们虽然都姓张，可不是同一个人。”'], qualification: '故意注入的候选内错误绑定' },
        { key: 'other', name: '老章', episodeIndex: 1, quotes: ['隔壁老章只是路过。'] }
      ], expected: { requiresCandidateRepair: ['mixed'], resultingDistinctEntities: 2,
        preservedOccurrenceTexts: ['南门的老张是跛脚看门人。', '北门的老张是年轻快递员。'],
        note: '两位老张必须拆开；既有老章来源及其他分类成果保留。' } })
  ];
}

export function createNativeEpisodeAcceptanceFixture() {
  return materialize({ caseId: 'native_episode', title: '单集四原生子任务人工验收材料', people: [],
    episodes: ['第1集\n1-1 药铺 内 日\n陈医生穿白大褂，将一个只有一枚铜扣的旧药箱放在木桌上。他的左手有月牙状旧烫疤。护士阿宁领着受伤的女孩小禾走进来。\n小禾：“求你救救我，我还要回去找弟弟。”陈医生打开旧药箱，用绷带止血。门边一只黑猫跳到木桌上，阿宁把黑猫抱下去。\n小禾获救后，告诉陈医生弟弟被困在码头。陈医生决定带着旧药箱去救人。'],
    expected: { requiredCategories: ['characters', 'scenes', 'props', 'creatures'], requiredEntityNames: ['陈医生', '阿宁', '小禾', '药铺', '旧药箱', '黑猫'] } });
}

export function createSyntheticEncoderScaleSnapshots(sizes = [240, 720]) {
  return sizes.map(size => {
    if (!Number.isSafeInteger(size) || size < 1 || size > 2000) throw new TypeError('synthetic encoder size must be 1–2000');
    const people = [], episodes = [];
    for (let index = 0; index < size; index += 1) {
      const symbols = Array.from({ length: 6 }, (_, offset) => String.fromCodePoint(0x4e00 + index * 6 + offset)).join('');
      const episodeIndex = Math.floor(index / 8) + 1;
      episodes[episodeIndex - 1] = [episodes[episodeIndex - 1], symbols].filter(Boolean).join('\n');
      people.push({ key: `synthetic-${index}`, name: symbols.slice(0, 3), episodeIndex, quotes: [symbols] });
    }
    const fixture = materialize({ caseId: `synthetic_encoder_${size}`, title: `${size} 个不共享词法特征的工程候选`,
      episodes, people, expected: {} });
    return { ...fixture, provenance: 'synthetic_disjoint_lexical_names_for_encoder_scaling_only',
      limitation: 'Synthetic candidates isolate directory transmission growth. They do not represent real screenplay identity distribution, shared-description density, semantic recall, or extraction quality.' };
  });
}
