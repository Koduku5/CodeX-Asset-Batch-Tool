import assert from 'node:assert/strict';
import test from 'node:test';

import {
  analysisSdkSchema,
  candidateResultSchema,
  coreferenceDecisionSchema,
  semanticBridgeDecisionSchema
} from '../src/server/codex-agent/contracts.mjs';
import { runScreenplayAnalysisAction } from '../src/server/codex-agent/screenplay-analysis-action.mjs';
import {
  validateCandidateAnalysisSemantics,
  validateCoreferenceDecisionSemantics,
  validateSemanticBridgeDecisionSemantics
} from '../src/server/codex-agent/coreference-result-validation.mjs';
import { validateSchemaValue } from '../src/server/codex-agent/result-validation.mjs';

const candidateAnalysis = (episode) => ({
  source: `第${episode}集.txt`, episode, scriptAnalysis: [],
  candidates: { characters: [], creatures: [], extras: [], scenes: [], props: [] },
  exclusions: []
});

test('candidate SDK schema exposes only source facts and stays inside Structured Outputs limits', () => {
  const blockIds = Array.from(
    { length: 71 }, (_, index) => `EP0001-B${String(index + 1).padStart(5, '0')}`
  );
  const local = candidateResultSchema({ episode: 1, source: 'synthetic.txt', blockIds });
  const sdk = analysisSdkSchema(local);
  const localEvidence = local.properties.analysis.properties.candidates.properties.characters
    .items.properties.evidenceBlockIds;
  const sdkRecord = sdk.properties.analysis.properties.candidates.properties.characters.items;
  const sdkEvidence = sdkRecord.properties.evidenceBlockIds;
  const localNameEvidence = local.properties.analysis.properties.candidates.properties.characters
    .items.properties.nameClaims.items.properties.evidenceBlockIds;
  const sdkNameEvidence = sdkRecord.properties.nameClaims.items.properties.evidenceBlockIds;
  const resolveRef = (schema, nested) => {
    const match = /^#\/\$defs\/([^/]+)$/u.exec(nested?.$ref ?? '');
    assert.ok(match, 'expected a local $defs reference');
    return schema.$defs[match[1]];
  };

  assert.equal(localEvidence.uniqueItems, true);
  assert.deepEqual(localEvidence.items.enum, blockIds);
  assert.equal(Object.hasOwn(sdkEvidence, 'uniqueItems'), false);
  const sdkBlockDefinition = resolveRef(sdk, sdkEvidence.items);
  assert.deepEqual(sdkBlockDefinition, { type: 'string', enum: blockIds });
  assert.equal(Object.hasOwn(sdkRecord.properties, 'identityAnchors'), false);
  assert.equal(Object.hasOwn(sdkRecord.properties, 'proposedName'), false);
  assert.equal(Object.hasOwn(sdkRecord.properties, 'aliases'), false);
  assert.equal(Object.hasOwn(sdkRecord.properties, 'productionNotes'), false);
  assert.equal(Object.hasOwn(sdkRecord.properties, 'inferenceBasis'), false);
  assert.deepEqual(Object.keys(sdkRecord.properties).sort(), [
    'evidenceBlockIds', 'faction', 'firstRequiredOrder', 'nameClaims', 'scriptSetting',
    'visualEvidenceMode'
  ]);
  assert.deepEqual(localNameEvidence.items.enum, blockIds);
  assert.equal(sdkNameEvidence.items.$ref, sdkEvidence.items.$ref);
  let blockReferenceCount = 0;
  let inlineBlockEnumCount = 0;
  const inspectBlockConstraints = (nested, insideDefinitions = false) => {
    if (Array.isArray(nested)) return nested.forEach((item) => inspectBlockConstraints(item, insideDefinitions));
    if (!nested || typeof nested !== 'object') return;
    if (!insideDefinitions && nested.$ref === sdkEvidence.items.$ref) blockReferenceCount += 1;
    if (!insideDefinitions && Array.isArray(nested.enum)
      && nested.enum.every((item) => /^EP[0-9]{4}-B[0-9]{5}$/u.test(item))) {
      inlineBlockEnumCount += 1;
    }
    Object.entries(nested).forEach(([key, child]) => (
      inspectBlockConstraints(child, insideDefinitions || key === '$defs')
    ));
  };
  inspectBlockConstraints(sdk);
  assert.equal(blockReferenceCount, 11);
  assert.equal(inlineBlockEnumCount, 0);
  let enumCount = 0;
  const countEnums = (value) => {
    if (Array.isArray(value)) return value.forEach(countEnums);
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.enum)) enumCount += value.enum.length;
    Object.values(value).forEach(countEnums);
  };
  countEnums(sdk);
  assert.equal(enumCount <= 1000, true);
});

test('resolver SDK schema keeps candidate and evidence choices through reusable definitions', () => {
  const blockIds = ['EP0001-B00001', 'EP0018-B00001', 'EP0019-B00001'];
  const casePackage = {
    caseId: `CASE-${'a'.repeat(16)}`,
    candidates: ['旅人', '疤脸男人', '韩烈'].map((proposedName, index) => ({
      candidateId: `EP${String([1, 18, 19][index]).padStart(4, '0')}-CHAR-C0001`,
      proposedName,
      aliases: index === 2 ? ['疤脸男人'] : [],
      evidence: [{ blockId: blockIds[index] }]
    }))
  };
  const local = coreferenceDecisionSchema(casePackage);
  const sdk = analysisSdkSchema(local);
  const entity = sdk.properties.entities.items.properties;
  const visualForm = entity.visualForms.items.properties;
  const uncertain = sdk.properties.uncertainIdentityCandidates.items.properties;
  const candidateRef = entity.candidateIds.items.$ref;
  const evidenceRef = entity.supportingEvidenceIds.items.$ref;
  const definition = (reference) => sdk.$defs[reference.replace('#/$defs/', '')];

  assert.deepEqual(definition(candidateRef).enum, casePackage.candidates.map((item) => item.candidateId));
  assert.deepEqual(definition(evidenceRef).enum, blockIds);
  assert.equal(visualForm.candidateIds.items.$ref, candidateRef);
  assert.equal(visualForm.canonicalCandidateId.$ref, candidateRef);
  assert.equal(visualForm.supportingEvidenceIds.items.$ref, evidenceRef);
  assert.equal(uncertain.candidateId.$ref, candidateRef);
  assert.equal(uncertain.supportingEvidenceIds.items.$ref, evidenceRef);
  assert.equal(Object.hasOwn(entity.candidateIds, 'uniqueItems'), false);
});

test('maximum bounded resolver case stays within the combined enum budget', () => {
  const candidates = Array.from({ length: 40 }, (_, candidateIndex) => ({
    candidateId: `EP${String(candidateIndex + 1).padStart(4, '0')}-CHAR-C0001`,
    proposedName: `候选${candidateIndex + 1}`,
    aliases: Array.from({ length: 8 }, (_unused, aliasIndex) => (
      `候选${candidateIndex + 1}别名${aliasIndex + 1}`
    )),
    evidence: Array.from({ length: 12 }, (_unused, evidenceIndex) => ({
      blockId: `EP${String(candidateIndex + 1).padStart(4, '0')}-B${String(evidenceIndex + 1).padStart(5, '0')}`
    }))
  }));
  const sdk = analysisSdkSchema(coreferenceDecisionSchema({
    caseId: `CASE-${'d'.repeat(16)}`, candidates
  }));
  let enumCount = 0;
  const countEnums = (value) => {
    if (Array.isArray(value)) return value.forEach(countEnums);
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.enum)) enumCount += value.enum.length;
    Object.values(value).forEach(countEnums);
  };
  countEnums(sdk);
  assert.equal(enumCount <= 1000, true, `resolver enum budget was ${enumCount}`);
});

test('maximum semantic bridge package stays within the combined enum budget', () => {
  const bridgePackage = {
    bridgeId: `BRIDGE-${'9'.repeat(16)}`,
    maxGroupComponents: 12,
    components: Array.from({ length: 160 }, (_, componentIndex) => ({
      componentId: `COMP-${String(componentIndex).padStart(16, '0')}`,
      candidates: Array.from({ length: 3 }, (_, candidateIndex) => ({
        candidateId: `EP${String(componentIndex + 1).padStart(4, '0')}-CHAR-C${String(candidateIndex + 1).padStart(4, '0')}`,
        identityEvidence: [{
          refId: `EP${String(componentIndex + 1).padStart(4, '0')}-B${String(candidateIndex + 1).padStart(5, '0')}`
        }]
      }))
    })),
    identityFacts: []
  };
  const sdk = analysisSdkSchema(semanticBridgeDecisionSchema(bridgePackage));
  let enumCount = 0;
  const countEnums = (value) => {
    if (Array.isArray(value)) return value.forEach(countEnums);
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.enum)) enumCount += value.enum.length;
    Object.values(value).forEach(countEnums);
  };
  countEnums(sdk);
  assert.equal(enumCount <= 1000, true, `semantic bridge enum budget was ${enumCount}`);
});

test('semantic bridge schema and semantics only accept cross-episode component groups', () => {
  const bridgePackage = {
    schemaVersion: 2,
    bridgeId: `BRIDGE-${'a'.repeat(16)}`,
    bucket: 'subjects',
    maxGroupComponents: 12,
    components: [1, 2, 3].map((episode) => ({
      componentId: `COMP-${String(episode).repeat(16)}`,
      bucket: 'subjects', episodes: [episode],
      candidates: [{
        candidateId: `EP000${episode}-CHAR-C0001`, episode,
        nameClaims: [], identityEvidence: []
      }]
    })),
    identityFacts: []
  };
  const decision = {
    bridgeId: bridgePackage.bridgeId,
    bridgeGroups: [{ componentIds: [
      bridgePackage.components[0].componentId,
      bridgePackage.components[1].componentId
    ] }],
    aliasClaims: []
  };
  const schema = semanticBridgeDecisionSchema(bridgePackage);
  assert.doesNotThrow(() => validateSchemaValue(structuredClone(decision), schema));
  assert.deepEqual(
    validateSemanticBridgeDecisionSemantics(structuredClone(decision), bridgePackage),
    decision
  );
  const anchored = structuredClone(decision);
  anchored.bridgeGroups.push({ componentIds: [
    bridgePackage.components[1].componentId,
    bridgePackage.components[2].componentId
  ] });
  assert.deepEqual(
    validateSemanticBridgeDecisionSemantics(structuredClone(anchored), bridgePackage),
    anchored
  );
});

test('semantic bridge accepts one evidenced alias for two different candidate owners', () => {
  const factId = `FACT-${'f'.repeat(16)}`;
  const bridgePackage = {
    schemaVersion: 2,
    bridgeId: `BRIDGE-${'b'.repeat(16)}`,
    bucket: 'subjects',
    maxGroupComponents: 12,
    components: [
      { episode: 1, name: '沈砚' },
      { episode: 2, name: '顾长川' }
    ].map(({ episode, name }) => ({
      componentId: `COMP-${String(episode).repeat(16)}`,
      bucket: 'subjects', episodes: [episode],
      candidates: [{
        candidateId: `EP000${episode}-CHAR-C0001`, episode,
        proposedName: name,
        nameClaims: [{ text: name, role: 'primary', evidenceBlockIds: [] }],
        identityEvidence: []
      }]
    })),
    identityFacts: [{
      factId, episode: 2, item: '地下交易密名',
      content: '沈砚与顾长川都曾被称作鸦先生，但二人不是同一主体。'
    }]
  };
  const decision = {
    bridgeId: bridgePackage.bridgeId,
    bridgeGroups: [{ componentIds: bridgePackage.components.map(
      (component) => component.componentId
    ) }],
    aliasClaims: bridgePackage.components.map((component) => ({
      targetCandidateId: component.candidates[0].candidateId,
      alias: '鸦先生', claimType: 'attested',
      context: '该称呼在不同语境分别指向两人', evidenceRefs: [factId]
    }))
  };

  const schema = semanticBridgeDecisionSchema(bridgePackage);
  assert.doesNotThrow(() => validateSchemaValue(structuredClone(decision), schema));
  assert.deepEqual(
    validateSemanticBridgeDecisionSemantics(structuredClone(decision), bridgePackage),
    decision
  );
  const unsupported = structuredClone(decision);
  unsupported.aliasClaims[0].alias = '不存在的称呼';
  assert.throws(
    () => validateSemanticBridgeDecisionSemantics(unsupported, bridgePackage),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );
});

test('parallel analysis obeys its barrier and keeps writes in fixed script callbacks', async () => {
  const episodes = [1, 2, 3, 4, 5, 6];
  let active = 0;
  let maximumActive = 0;
  let bridgeThreadCalls = 0;
  const candidateCommits = [];
  const operations = [];
  const cases = [
    { caseId: `CASE-${'a'.repeat(16)}`, candidateCount: 2, category: 'characters' },
    { caseId: `CASE-${'b'.repeat(16)}`, candidateCount: 2, category: 'characters' }
  ];
  const casePackages = new Map(cases.map((item, index) => [item.caseId, {
    schemaVersion: 5,
    caseId: item.caseId,
    category: 'characters',
    candidates: [1, 2].map((offset) => ({
      candidateId: `EP000${index + 1}-CHAR-C000${offset}`,
      category: 'characters', episode: index + 1,
      proposedName: `人${offset}`, aliases: [], visualEvidenceMode: 'explicit', scriptSetting: '测试',
      evidenceBlockIds: [`EP000${index + 1}-B0000${offset}`],
      firstRequiredOrder: offset,
      evidence: [{ blockId: `EP000${index + 1}-B0000${offset}`, text: '测试证据' }]
    })),
    aliasClaims: [],
    retrievalEdges: []
  }]));
  const bridgePackage = {
    schemaVersion: 2,
    bridgeId: `BRIDGE-${'c'.repeat(16)}`,
    bucket: 'subjects',
    maxGroupComponents: 12,
    components: [1, 2].map((episode) => ({
      componentId: `COMP-${String(episode).repeat(16)}`,
      bucket: 'subjects', episodes: [episode],
      candidates: [{
        candidateId: `EP000${episode}-CHAR-C0001`, category: 'characters', episode,
        proposedName: `角色${episode}`, aliases: [], nameClaims: [], identityEvidence: []
      }]
    })),
    identityFacts: []
  };

  const readEpisodeInput = async (_root, episode) => ({
    raw: {
      source: `第${episode}集.txt`, episode, title: '', effectiveParagraphs: 1,
      paragraphs: ['正文'],
      blocks: [{ blockId: `EP${String(episode).padStart(4, '0')}-B00001`, paragraphIndex: 1, text: '正文' }]
    },
    blockIds: [`EP${String(episode).padStart(4, '0')}-B00001`]
  });
  const runThread = async ({
    outputSchema, prompt, strictCoreference, workingDirectory, strictSkillReadPath,
    strictSkillReferencePaths, strictSkillLabel, strictSkillErrorPrefix
  }) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setTimeout(resolve, 8));
    active -= 1;
    if (outputSchema.properties.action) {
      assert.match(prompt, /使用 \$ka-episode-asset-analysis/u);
      assert.doesNotMatch(prompt, /<Rule>|# 固定候选提取规范|name: ka-episode-asset-analysis/u);
      assert.doesNotMatch(prompt, /D:\\fixed-project/);
      assert.match(prompt, /<episode-json>/u);
      assert.doesNotMatch(prompt, /KA 剧本资产生产项目|流水线|image_gen|认证失败/u);
      assert.equal(strictCoreference, true);
      assert.equal(workingDirectory, 'D:\\runtime\\skills');
      assert.equal(
        strictSkillReadPath,
        'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\SKILL.md'
      );
      assert.deepEqual(strictSkillReferencePaths, [
        'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\references\\characters-extras.md',
        'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\references\\creatures.md',
        'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\references\\scenes.md',
        'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\references\\props.md'
      ]);
      const episode = outputSchema.properties.analysis.properties.episode.enum[0];
      return JSON.stringify({
        completed: true, action: 'extract-episode-candidates', summary: '完成',
        processedCount: 1, analysis: candidateAnalysis(episode)
      });
    }
    if (outputSchema.properties.bridgeId) {
      bridgeThreadCalls += 1;
      assert.match(prompt, /使用 \$ka-cross-episode-identity-recall/u);
      assert.doesNotMatch(prompt, /泛称相同|拿不准就不要召回|角色与道具不得互连/u);
      assert.equal(strictCoreference, true);
      assert.equal(workingDirectory, 'D:\\runtime\\skills');
      assert.equal(
        strictSkillReadPath,
        'D:\\runtime\\skills\\.agents\\skills\\ka-cross-episode-identity-recall\\SKILL.md'
      );
      assert.equal(strictSkillLabel, '跨集身份线索查找');
      assert.equal(strictSkillErrorPrefix, 'CROSS_EPISODE_IDENTITY_SKILL');
      assert.deepEqual(strictSkillReferencePaths, [
        'D:\\runtime\\skills\\.agents\\skills\\ka-cross-episode-identity-recall\\references\\characters-extras.md',
        'D:\\runtime\\skills\\.agents\\skills\\ka-cross-episode-identity-recall\\references\\alias-claims.md'
      ]);
      if (bridgeThreadCalls === 2) {
        assert.match(prompt, /bridgeId/u);
      }
      return JSON.stringify({
        bridgeId: bridgeThreadCalls === 1
          ? `BRIDGE-${'d'.repeat(16)}` : bridgePackage.bridgeId,
        bridgeGroups: [{
          componentIds: bridgePackage.components.map((component) => component.componentId)
        }],
        aliasClaims: []
      });
    }
    const caseId = outputSchema.properties.caseId.enum[0];
    assert.match(prompt, /使用 \$ka-asset-identity-visual-resolution/u);
    assert.doesNotMatch(prompt, /明确、正面的视觉差异证据|unspecified 候选不得单独/u);
    assert.doesNotMatch(prompt, /正式流水线动作|禁止执行命令|读写文件|正式 ID|无重复、无遗漏覆盖/);
    assert.equal(strictCoreference, true);
    assert.equal(workingDirectory, 'D:\\runtime\\skills');
    assert.equal(
      strictSkillReadPath,
      'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\SKILL.md'
    );
    assert.equal(strictSkillLabel, '主体身份与视觉形态分组');
    assert.equal(strictSkillErrorPrefix, 'IDENTITY_VISUAL_RESOLUTION_SKILL');
    assert.deepEqual(strictSkillReferencePaths, [
      'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\references\\characters-extras.md'
    ]);
    const candidates = casePackages.get(caseId).candidates;
    return JSON.stringify({
      caseId,
      entities: candidates.map((candidate) => ({
        candidateIds: [candidate.candidateId],
        canonicalCandidateId: candidate.candidateId,
        supportingEvidenceIds: [candidate.evidence[0].blockId],
        visualForms: [{
          candidateIds: [candidate.candidateId],
          canonicalCandidateId: candidate.candidateId,
          supportingEvidenceIds: [candidate.evidence[0].blockId]
        }]
      })),
      uncertainIdentityCandidates: []
    });
  };
  const result = await runScreenplayAnalysisAction({
    projectRoot: 'D:\\fixed-project',
    softwareSkills: {
      skillsRoot: 'D:\\runtime\\skills',
      episodeAssetSkillPath: 'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\SKILL.md',
      crossEpisodeIdentitySkillPath: 'D:\\runtime\\skills\\.agents\\skills\\ka-cross-episode-identity-recall\\SKILL.md',
      identityVisualResolutionSkillPath: 'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\SKILL.md',
      identityVisualResolutionReferencePaths: {
        characters: 'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\references\\characters-extras.md',
        extras: 'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\references\\characters-extras.md',
        creatures: 'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\references\\creatures.md',
        scenes: 'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\references\\scenes.md',
        props: 'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\references\\props.md'
      },
      crossEpisodeIdentityReferencePaths: {
        charactersExtras: 'D:\\runtime\\skills\\.agents\\skills\\ka-cross-episode-identity-recall\\references\\characters-extras.md',
        creatures: 'D:\\runtime\\skills\\.agents\\skills\\ka-cross-episode-identity-recall\\references\\creatures.md',
        props: 'D:\\runtime\\skills\\.agents\\skills\\ka-cross-episode-identity-recall\\references\\props.md',
        aliasClaims: 'D:\\runtime\\skills\\.agents\\skills\\ka-cross-episode-identity-recall\\references\\alias-claims.md'
      },
      episodeAssetReferencePaths: [
        'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\references\\characters-extras.md',
        'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\references\\creatures.md',
        'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\references\\scenes.md',
        'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\references\\props.md'
      ]
    },
    progress: { discoveredEpisodes: episodes, candidateCompletedEpisodes: [] },
    concurrency: 3,
    codex: {},
    runThread,
    inspectEpisodeCandidates: async () => ({ completedEpisodes: [] }),
    updateAnalysisProgress: async ({ event }) => { operations.push(`progress:${event}`); },
    commitEpisodeCandidates: async ({ episode }) => {
      candidateCommits.push(episode);
      operations.push(`candidate:${episode}`);
    },
    prepareSemanticBridges: async () => {
      assert.equal(candidateCommits.length, episodes.length, 'semantic bridge opened before barrier');
      operations.push('prepare-bridge');
      return {
        packages: [{
          bridgeId: bridgePackage.bridgeId, filename: `${bridgePackage.bridgeId}.json`,
          bucket: 'subjects', componentCount: 2, bridgeSha256: 'f'.repeat(64)
        }],
        completedBridgeIds: []
      };
    },
    commitSemanticBridgeDecision: async ({ bridgeId }) => operations.push(`bridge:${bridgeId}`),
    prepareCoreferenceCases: async () => {
      assert.equal(candidateCommits.length, episodes.length, 'barrier opened before all candidates committed');
      operations.push('prepare');
      return { candidateCount: episodes.length, cases, completedCaseIds: [] };
    },
    commitCoreferenceDecision: async ({ caseId }) => operations.push(`decision:${caseId}`),
    prepareResidualCases: async () => {
      assert.equal(operations.filter((item) => item.startsWith('decision:')).length, cases.length);
      operations.push('prepare-residual');
      return { round: 1, targetCount: 0, cases: [], completedCaseIds: [] };
    },
    commitResidualCoreferenceDecision: async () => {
      throw new Error('empty residual cases must not commit');
    },
    finalizeCoreference: async () => {
      assert.equal(operations.filter((item) => item.startsWith('decision:')).length, cases.length);
      operations.push('finalize');
      return {
        episodes: episodes.length, candidateCount: episodes.length, caseCount: cases.length,
        formalAssetCount: episodes.length, mergedCandidateCount: 0, pendingCount: 0
      };
    },
    signal: null,
    resetIdleTimer: () => {},
    emitProgress: () => {},
    readRules: async () => ({
      retrieval: { maxCaseCandidates: 40, maxPostingSize: 40 },
      semanticBridge: { maxComponentsPerPackage: 160, maxGroupComponents: 12 }
    }),
    readEpisodeInput,
    readBridge: async () => bridgePackage,
    readCase: async (_root, descriptor) => casePackages.get(descriptor.caseId),
    verifySkills: async () => {}
  });
  assert.equal(maximumActive, 3);
  assert.equal(bridgeThreadCalls, 2);
  assert.equal(operations.indexOf('prepare') > Math.max(...episodes.map((episode) => operations.indexOf(`candidate:${episode}`))), true);
  assert.equal(operations.indexOf(`bridge:${bridgePackage.bridgeId}`) < operations.indexOf('prepare'), true);
  assert.equal(operations.includes('progress:candidate-sync'), true);
  assert.equal(operations.includes('progress:coreference-preparing'), true);
  assert.equal(operations.includes('progress:coreference-resolving'), true);
  assert.equal(operations.includes('progress:residual-preparing'), true);
  assert.equal(operations.includes('progress:residual-resolving'), true);
  assert.equal(operations.at(-2), 'progress:finalizing');
  assert.equal(operations.at(-1), 'finalize');
  assert.equal(result.processedCount, episodes.length);
});

test('bounded residual stage reuses the identity and visual-form Skill for one RCASE turn', async () => {
  const caseId = `RCASE-${'e'.repeat(16)}`;
  const candidates = [1, 2].map((episode) => ({
    candidateId: `CAND-EP000${episode}-CHAR-001`,
    category: 'characters', episode, proposedName: episode === 1 ? '灰雀' : '沈砚',
    aliases: [], nameClaims: [{
      text: episode === 1 ? '灰雀' : '沈砚', role: 'primary',
      evidenceBlockIds: [`EP000${episode}-B00001`]
    }],
    visualEvidenceMode: 'unspecified',
    scriptSetting: '原文未提供当前候选可用于区分视觉形态的具体外观信息。',
    evidenceBlockIds: [`EP000${episode}-B00001`], firstRequiredOrder: 1,
    evidence: [{ blockId: `EP000${episode}-B00001`, text: '身份证据' }]
  }));
  const residualCase = {
    schemaVersion: 6, round: 1, firstRoundFingerprint: 'a'.repeat(64),
    caseId, category: 'characters', candidates, retrievalEdges: [], aliasClaims: []
  };
  const progressEvents = [];
  let threadCalls = 0;
  let residualCommits = 0;
  await runScreenplayAnalysisAction({
    projectRoot: 'D:\\fixed-project',
    softwareSkills: {
      skillsRoot: 'D:\\runtime\\skills',
      episodeAssetSkillPath: 'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\SKILL.md',
      identityVisualResolutionSkillPath: 'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\SKILL.md',
      identityVisualResolutionReferencePaths: {
        characters: 'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\references\\characters-extras.md'
      }
    },
    progress: { discoveredEpisodes: [1, 2], candidateCompletedEpisodes: [1, 2] },
    concurrency: 2,
    codex: {},
    runThread: async ({
      prompt, outputSchema, workingDirectory, strictSkillReadPath,
      strictSkillReferencePaths, strictSkillLabel, strictSkillErrorPrefix
    }) => {
      threadCalls += 1;
      assert.deepEqual(outputSchema.properties.caseId.enum, [caseId]);
      assert.match(prompt, /使用 \$ka-asset-identity-visual-resolution/u);
      assert.doesNotMatch(prompt, /脚本从临时实体索引生成|绝不是合并结论/u);
      assert.doesNotMatch(prompt, /residual-review|reviewLinks/u);
      assert.equal(workingDirectory, 'D:\\runtime\\skills');
      assert.equal(
        strictSkillReadPath,
        'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\SKILL.md'
      );
      assert.equal(strictSkillLabel, '主体身份与视觉形态分组');
      assert.equal(strictSkillErrorPrefix, 'IDENTITY_VISUAL_RESOLUTION_SKILL');
      assert.deepEqual(strictSkillReferencePaths, [
        'D:\\runtime\\skills\\.agents\\skills\\ka-asset-identity-visual-resolution\\references\\characters-extras.md'
      ]);
      return JSON.stringify({
        caseId,
        entities: [{
          candidateIds: candidates.map((candidate) => candidate.candidateId),
          canonicalCandidateId: candidates[1].candidateId,
          supportingEvidenceIds: candidates.map((candidate) => candidate.evidence[0].blockId),
          visualForms: [{
            candidateIds: candidates.map((candidate) => candidate.candidateId),
            canonicalCandidateId: candidates[1].candidateId,
            supportingEvidenceIds: candidates.map((candidate) => candidate.evidence[0].blockId)
          }]
        }],
        uncertainIdentityCandidates: []
      });
    },
    inspectEpisodeCandidates: async () => ({ completedEpisodes: [1, 2] }),
    updateAnalysisProgress: async ({ event }) => progressEvents.push(event),
    commitEpisodeCandidates: async () => {},
    prepareSemanticBridges: async () => {
      throw new Error('semantic bridge is disabled in this fixture');
    },
    commitSemanticBridgeDecision: async () => {},
    prepareCoreferenceCases: async () => ({
      candidateCount: 2, cases: [], completedCaseIds: []
    }),
    commitCoreferenceDecision: async () => {},
    prepareResidualCases: async () => ({
      round: 1, targetCount: 1,
      cases: [{
        caseId, filename: `${caseId}.json`, round: 1,
        candidateCount: 2, category: 'characters', caseSha256: 'b'.repeat(64)
      }],
      completedCaseIds: []
    }),
    commitResidualCoreferenceDecision: async ({ caseId: committedCaseId }) => {
      assert.equal(committedCaseId, caseId);
      residualCommits += 1;
    },
    finalizeCoreference: async () => ({
      episodes: 2, candidateCount: 2, caseCount: 1, entityCount: 1,
      visualFormCount: 1, formalAssetCount: 1, mergedCandidateCount: 1, pendingCount: 0
    }),
    signal: null,
    resetIdleTimer: () => {},
    emitProgress: () => {},
    readRules: async () => ({
      retrieval: { maxCaseCandidates: 40, maxPostingSize: 40 },
      semanticBridge: null, residualTargeting: {
        maxTargetsPerCandidate: 6,
        maxFeaturePostingSize: 80,
        minRetrievalScore: 48,
        minSharedNameBigrams: 2
      }
    }),
    readResidualCase: async () => residualCase,
    verifySkills: async () => {}
  });
  assert.equal(threadCalls, 1);
  assert.equal(residualCommits, 1);
  assert.deepEqual(progressEvents.slice(-4), [
    'residual-preparing', 'residual-resolving', 'residual-case-complete', 'finalizing'
  ]);
});

test('strict local schema validation enforces nonempty evidence arrays omitted by SDK bounds', () => {
  assert.throws(
    () => validateSchemaValue([], { type: 'array', minItems: 1, items: { type: 'string' } }),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );
});

test('cross-field candidate and resolver invariants fail before fixed script commits', () => {
  const record = (name) => ({
    nameClaims: [{
      text: name, role: 'primary', evidenceBlockIds: ['EP0001-B00001']
    }],
    visualEvidenceMode: 'explicit',
    scriptSetting: `${name}出现。`,
    evidenceBlockIds: ['EP0001-B00001'],
    firstRequiredOrder: 1,
    faction: '未明确｜未明确'
  });
  const analysis = candidateAnalysis(1);
  analysis.candidates.characters = [record('甲'), record('乙')];
  assert.throws(
    () => validateCandidateAnalysisSemantics(analysis),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const wrongRole = candidateAnalysis(1);
  wrongRole.candidates.characters = [record('沈砚')];
  wrongRole.candidates.characters[0].nameClaims[0].role = 'alias';
  assert.throws(
    () => validateCandidateAnalysisSemantics(wrongRole),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const duplicateName = candidateAnalysis(1);
  duplicateName.candidates.characters = [record('沈砚')];
  duplicateName.candidates.characters[0].nameClaims.push({
    text: '沈 砚', role: 'alias', evidenceBlockIds: ['EP0001-B00001']
  });
  assert.throws(
    () => validateCandidateAnalysisSemantics(duplicateName),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const invalidUnspecified = candidateAnalysis(1);
  invalidUnspecified.candidates.characters = [record('苏绮')];
  invalidUnspecified.candidates.characters[0].visualEvidenceMode = 'unspecified';
  assert.throws(
    () => validateCandidateAnalysisSemantics(invalidUnspecified),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const candidates = ['one', 'two', 'three'].map((candidateId, index) => ({
    candidateId,
    proposedName: `人${index + 1}`,
    aliases: [],
    visualEvidenceMode: 'explicit',
    evidenceBlockIds: [`block-${index + 1}`],
    evidence: [{ blockId: `block-${index + 1}` }]
  }));
  assert.throws(
    () => validateCoreferenceDecisionSemantics({
      entities: [{
        candidateIds: ['one', 'two'],
        canonicalCandidateId: 'three',
        supportingEvidenceIds: ['block-1'],
        visualForms: [{
          candidateIds: ['one', 'two'],
          canonicalCandidateId: 'one',
          supportingEvidenceIds: ['block-1']
        }]
      }],
      uncertainIdentityCandidates: [{ candidateId: 'three', supportingEvidenceIds: ['block-3'] }]
    }, { candidates }),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );
});

test('dual resolver decision exhaustively partitions identities and visual forms', () => {
  const candidates = [
    {
      candidateId: 'traveler', category: 'characters', proposedName: '旅人', aliases: [],
      visualEvidenceMode: 'explicit', evidenceBlockIds: ['block-1'],
      evidence: [{ blockId: 'block-1' }]
    },
    {
      candidateId: 'scarred', category: 'extras', proposedName: '疤脸男人', aliases: ['韩烈'],
      visualEvidenceMode: 'explicit', evidenceBlockIds: ['block-2'],
      evidence: [{ blockId: 'block-2' }]
    },
    {
      candidateId: 'hanlie', category: 'characters', proposedName: '韩烈', aliases: [],
      visualEvidenceMode: 'explicit', evidenceBlockIds: ['block-3'],
      evidence: [{ blockId: 'block-3' }]
    }
  ];
  const sameEntityTwoForms = {
    caseId: `CASE-${'e'.repeat(16)}`,
    entities: [{
      candidateIds: ['traveler', 'scarred', 'hanlie'],
      canonicalCandidateId: 'hanlie',
      supportingEvidenceIds: ['block-2', 'block-3'],
      visualForms: [
        {
          candidateIds: ['traveler', 'scarred'],
          canonicalCandidateId: 'scarred',
          supportingEvidenceIds: ['block-1', 'block-2']
        },
        {
          candidateIds: ['hanlie'],
          canonicalCandidateId: 'hanlie',
          supportingEvidenceIds: ['block-3']
        }
      ]
    }],
    uncertainIdentityCandidates: []
  };
  const casePackage = { caseId: sameEntityTwoForms.caseId, candidates };
  assert.deepEqual(
    validateCoreferenceDecisionSemantics(structuredClone(sameEntityTwoForms), casePackage),
    sameEntityTwoForms
  );

  const overlappingForms = structuredClone(sameEntityTwoForms);
  overlappingForms.entities[0].visualForms[1].candidateIds.push('scarred');
  assert.throws(
    () => validateCoreferenceDecisionSemantics(overlappingForms, casePackage),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const missingVisualCandidate = structuredClone(sameEntityTwoForms);
  missingVisualCandidate.entities[0].visualForms[0].candidateIds = ['traveler'];
  assert.throws(
    () => validateCoreferenceDecisionSemantics(missingVisualCandidate, casePackage),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const wrongFormEvidence = structuredClone(sameEntityTwoForms);
  wrongFormEvidence.entities[0].visualForms[0].supportingEvidenceIds = ['block-3'];
  assert.throws(
    () => validateCoreferenceDecisionSemantics(wrongFormEvidence, casePackage),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const omittedCandidate = structuredClone(sameEntityTwoForms);
  omittedCandidate.entities[0].candidateIds = ['traveler', 'scarred'];
  omittedCandidate.entities[0].visualForms = [omittedCandidate.entities[0].visualForms[0]];
  assert.throws(
    () => validateCoreferenceDecisionSemantics(omittedCandidate, casePackage),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const duplicatedUncertain = structuredClone(sameEntityTwoForms);
  duplicatedUncertain.uncertainIdentityCandidates = [{
    candidateId: 'hanlie', supportingEvidenceIds: ['block-3']
  }];
  assert.throws(
    () => validateCoreferenceDecisionSemantics(duplicatedUncertain, casePackage),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const allUncertain = {
    caseId: casePackage.caseId,
    entities: [],
    uncertainIdentityCandidates: candidates.map((candidate) => ({
      candidateId: candidate.candidateId,
      supportingEvidenceIds: [candidate.evidence[0].blockId]
    }))
  };
  assert.deepEqual(
    validateCoreferenceDecisionSemantics(structuredClone(allUncertain), casePackage),
    allUncertain
  );
  const wrongUncertainEvidence = structuredClone(allUncertain);
  wrongUncertainEvidence.uncertainIdentityCandidates[0].supportingEvidenceIds = ['block-2'];
  assert.throws(
    () => validateCoreferenceDecisionSemantics(wrongUncertainEvidence, casePackage),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );
});

test('resolver cannot create a visual form from unspecified candidates alone', () => {
  const candidates = [
    {
      candidateId: 'explicit', category: 'characters', proposedName: '苏绮', aliases: [],
      visualEvidenceMode: 'explicit', evidenceBlockIds: ['explicit-block'],
      evidence: [{ blockId: 'explicit-block' }]
    },
    {
      candidateId: 'unspecified', category: 'characters', proposedName: '苏绮', aliases: [],
      visualEvidenceMode: 'unspecified', evidenceBlockIds: ['unspecified-block'],
      evidence: [{ blockId: 'unspecified-block' }]
    }
  ];
  const casePackage = { caseId: `CASE-${'9'.repeat(16)}`, candidates };
  const split = {
    caseId: casePackage.caseId,
    entities: [{
      candidateIds: ['explicit', 'unspecified'],
      canonicalCandidateId: 'explicit',
      supportingEvidenceIds: ['explicit-block'],
      visualForms: [
        {
          candidateIds: ['explicit'], canonicalCandidateId: 'explicit',
          supportingEvidenceIds: ['explicit-block']
        },
        {
          candidateIds: ['unspecified'], canonicalCandidateId: 'unspecified',
          supportingEvidenceIds: ['unspecified-block']
        }
      ]
    }],
    uncertainIdentityCandidates: []
  };
  assert.throws(
    () => validateCoreferenceDecisionSemantics(split, casePackage),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const reuse = structuredClone(split);
  reuse.entities[0].visualForms = [{
    candidateIds: ['explicit', 'unspecified'],
    canonicalCandidateId: 'explicit',
    supportingEvidenceIds: ['explicit-block']
  }];
  assert.deepEqual(
    validateCoreferenceDecisionSemantics(structuredClone(reuse), casePackage),
    reuse
  );
});

test('dual resolver rejects fabricated choices, cross-category scene merges and empty evidence', () => {
  const candidates = [
    {
      candidateId: 'scene-one', category: 'scenes', proposedName: '大厅', aliases: [],
      visualEvidenceMode: 'explicit', evidenceBlockIds: ['scene-block'],
      evidence: [{ blockId: 'scene-block' }]
    },
    {
      candidateId: 'prop-one', category: 'props', proposedName: '大厅钥匙', aliases: [],
      visualEvidenceMode: 'explicit', evidenceBlockIds: ['prop-block'],
      evidence: [{ blockId: 'prop-block' }]
    }
  ];
  const casePackage = { caseId: `CASE-${'f'.repeat(16)}`, candidates };
  const merged = {
    caseId: casePackage.caseId,
    entities: [{
      candidateIds: ['scene-one', 'prop-one'],
      canonicalCandidateId: 'scene-one',
      supportingEvidenceIds: ['scene-block'],
      visualForms: [{
        candidateIds: ['scene-one', 'prop-one'],
        canonicalCandidateId: 'scene-one',
        supportingEvidenceIds: ['scene-block']
      }]
    }],
    uncertainIdentityCandidates: []
  };
  assert.throws(
    () => validateCoreferenceDecisionSemantics(merged, casePackage),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );

  const schema = coreferenceDecisionSchema(casePackage);
  const fabricated = structuredClone(merged);
  fabricated.entities[0].candidateIds = ['forged-candidate'];
  assert.throws(
    () => validateSchemaValue(fabricated, schema),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );
  const emptyEvidence = {
    caseId: casePackage.caseId,
    entities: [],
    uncertainIdentityCandidates: [
      { candidateId: 'scene-one', supportingEvidenceIds: [] },
      { candidateId: 'prop-one', supportingEvidenceIds: ['prop-block'] }
    ]
  };
  assert.throws(
    () => validateSchemaValue(emptyEvidence, schema),
    (error) => error?.code === 'INVALID_AGENT_RESULT'
  );
  assert.equal(JSON.stringify(schema).includes('entityId'), false);
  assert.equal(JSON.stringify(schema).includes('assetId'), false);
});

test('valid resolver checkpoints skip repeated Agent calls', async () => {
  const caseId = `CASE-${'c'.repeat(16)}`;
  let threadCalls = 0;
  let resolverCommits = 0;
  await runScreenplayAnalysisAction({
    projectRoot: 'D:\\fixed-project',
    softwareSkills: {
      skillsRoot: 'D:\\runtime\\skills',
      episodeAssetSkillPath: 'D:\\runtime\\skills\\.agents\\skills\\ka-episode-asset-analysis\\SKILL.md'
    },
    progress: { discoveredEpisodes: [1], candidateCompletedEpisodes: [1] },
    concurrency: 2,
    codex: {},
    runThread: async () => { threadCalls += 1; throw new Error('checkpoint should skip Agent'); },
    inspectEpisodeCandidates: async () => ({ completedEpisodes: [1] }),
    updateAnalysisProgress: async () => {},
    commitEpisodeCandidates: async () => {},
    prepareSemanticBridges: async () => ({ packages: [], completedBridgeIds: [] }),
    commitSemanticBridgeDecision: async () => {},
    prepareCoreferenceCases: async () => ({
      candidateCount: 2,
      cases: [{ caseId, filename: `${caseId}.json`, candidateCount: 2, category: 'characters' }],
      completedCaseIds: [caseId]
    }),
    commitCoreferenceDecision: async () => { resolverCommits += 1; },
    prepareResidualCases: async () => ({
      round: 1, targetCount: 0, cases: [], completedCaseIds: []
    }),
    commitResidualCoreferenceDecision: async () => {
      throw new Error('empty residual cases must not commit');
    },
    finalizeCoreference: async () => ({
      episodes: 1, candidateCount: 2, caseCount: 1, formalAssetCount: 1,
      mergedCandidateCount: 1, pendingCount: 0
    }),
    signal: null,
    resetIdleTimer: () => {},
    emitProgress: () => {},
    readRules: async () => ({ retrieval: { maxCaseCandidates: 40, maxPostingSize: 40 } }),
    verifySkills: async () => {}
  });
  assert.equal(threadCalls, 0);
  assert.equal(resolverCommits, 0);
});
