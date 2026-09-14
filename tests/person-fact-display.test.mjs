import test from 'node:test';
import assert from 'node:assert/strict';
import { roleIdentitySummary, relationshipsSummary, isDistinctiveAlias } from '../engine/scripts/lib/person-fact-display.mjs';
test('summaries preserve meaningful qualification without parenthetical reasoning or negative identities', () => {
  const facts = [
    { statement: '守城校尉', qualification: '自述曾任，如今已经离职' },
    { statement: '不是城主', qualification: '自称；否定城主身份' },
    { statement: '替城主办事', qualification: '自称；暂时' }
  ];
  const before = structuredClone(facts);
  assert.equal(roleIdentitySummary(facts), '曾为守城校尉；自称替城主办事');
  assert.deepEqual(facts, before, 'reader retains complete original qualifiers');
  assert.equal(relationshipsSummary([
    { targetName: '弟弟', relation: '兄长', qualification: '弟弟已失踪' },
    { targetName: '沈衡', relation: '兄长', qualification: '自述沈衡是自己的弟弟' },
    { targetName: '管家', relation: '初次见面的对象', qualification: '' }
  ]), '沈衡的哥哥');
  assert.equal(relationshipsSummary([{ targetName: '城主', relation: '儿子', qualification: '行人转述传闻，真假不知' }]), '据传城主的儿子');
});
test('deictic references and generic greetings are not aliases, while distinctive names remain', () => {
  for (const name of ['这孩子', '那个谁', '客官', '他', '少年']) assert.equal(isDistinctiveAlias(name), false);
  for (const name of ['无名客', '白夜', '十三']) assert.equal(isDistinctiveAlias(name), true);
});
test('existing fact phrasing does not turn denied or former identities into current facts', () => {
  const summary = (statement, qualification = '') => roleIdentitySummary([{ statement, qualification }]);
  assert.equal(summary('替城主办事，不是城主'), '替城主办事');
  assert.equal(summary('守城校尉（曾任）'), '曾为守城校尉');
  assert.equal(summary('守城校尉', '自称曾任，如今已离职'), '自称曾为守城校尉');
  assert.equal(summary('城主', '替城主办事，并非城主'), '');
  assert.equal(summary('城主', '否定该身份，原文明确并非城主'), '');
  assert.equal(summary('守城校尉', '未曾任职，原文否认该身份'), '');
  assert.equal(summary('城主', '并非真正的城主，只是替城主办事'), '');
  assert.equal(summary('守城校尉', '并非自称，确曾任职'), '曾为守城校尉');
  assert.equal(summary('非人类'), '非人类');
  assert.equal(summary('非遗传承人'), '非遗传承人');
  assert.equal(relationshipsSummary([{ targetName: '沈衡', relation: '兄长', qualification: '并非兄长，原文否认兄弟关系' }]), '');
});

test('recruitment explanation stays in evidence while the relationship shows the actual role', () => {
  const fact = { targetName: '苏清月', relation: '招募其为女仆店员的店长', qualification: '' };
  const before = structuredClone(fact);
  assert.equal(relationshipsSummary([fact]), '苏清月的店长');
  assert.deepEqual(fact, before);
  assert.equal(relationshipsSummary([{ ...fact, qualification: '自称曾任' }]), '自称曾为苏清月的店长');
  assert.equal(relationshipsSummary([{ ...fact, relation: '哥哥的同学' }]), '苏清月的哥哥的同学');
  assert.equal(relationshipsSummary([{ targetName:'林清雪', relation:'正式录用其为后勤园丁兼厨娘的雇主', qualification:'' }]), '林清雪的雇主');
});
