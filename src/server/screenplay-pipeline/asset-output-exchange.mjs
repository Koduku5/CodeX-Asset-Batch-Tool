import { isDeepStrictEqual } from 'node:util';

const nullable = schema => ({ anyOf: [{ type: 'null' }, schema] });
const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const defaultScope = occurrenceFacts => ({ basis: 'observation', appliesTo: structuredClone(occurrenceFacts), temporaryStates: [] });
const emptyDetails = occurrenceFacts => ({ scriptSetting: '', visualDescription: '', scriptSettingEvidence: [], evidence: [],
  visualScope: defaultScope(occurrenceFacts) });
const textFrom = value => Array.isArray(value) ? value.map(quote => quote.text).join('\n') : value;

// Explicit wire shorthand, never a semantic fallback for missing fields.
// The model must choose null to assert the documented template. All non-default
// facts, scopes, exceptions, aliases and revisions remain expressible in full.
export function assetOutputExchangeSchema(schema) {
  const result = structuredClone(schema);
  const entity = result.properties.entities.items;
  const visual = entity.properties.visualForms.items;
  const fields = visual.properties;
  const textOrQuotes = { anyOf: [fields.visualDescription, { ...fields.evidence, minItems: 1 }] };
  const { aliases, revision, visualForms, ...identityFields } = entity.properties;
  entity.properties = {
    ...identityFields,
    visualForms: { ...visualForms, items: object({
      proposedName: nullable(fields.proposedName), existingVisualId: fields.existingVisualId, occurrenceFacts: fields.occurrenceFacts,
      details: nullable(object({ visualDescription: textOrQuotes, scriptSetting: nullable({ anyOf: [fields.scriptSetting, { ...fields.evidence, minItems: 1 }] }),
        evidence: fields.evidence, scriptSettingEvidence: nullable(fields.scriptSettingEvidence), visualScope: nullable(fields.visualScope) }))
    }) },
    details: nullable(object({ aliases, revision }))
  };
  entity.required = Object.keys(entity.properties);
  return result;
}

export function restoreAssetOutput(output) {
  return { ...output, entities: output.entities.map(entity => {
    const { details, visualForms, ...rest } = entity;
    return { ...rest, ...(details === null ? { aliases: [], revision: null } : details), visualForms: visualForms.map(form => {
      const { details: visualDetails, ...visual } = form;
      const description = visualDetails === null ? '' : textFrom(visualDetails.visualDescription);
      return { ...visual, proposedName: visual.proposedName === null ? entity.name : visual.proposedName,
        ...(visualDetails === null ? emptyDetails(visual.occurrenceFacts) : {
          visualDescription: description,
          scriptSetting: visualDetails.scriptSetting === null ? description : textFrom(visualDetails.scriptSetting),
          evidence: visualDetails.evidence,
          scriptSettingEvidence: visualDetails.scriptSettingEvidence === null ? structuredClone(visualDetails.evidence) : visualDetails.scriptSettingEvidence,
          visualScope: visualDetails.visualScope === null ? defaultScope(visual.occurrenceFacts) : visualDetails.visualScope
        }) };
    }) };
  }) };
}

// Used by lossless fixed-answer benchmarks and fixtures, not by model selection.
export function projectAssetOutput(output) {
  return { ...output, entities: output.entities.map(entity => {
    const { aliases, revision, visualForms, ...rest } = entity;
    return { ...rest, details: aliases.length === 0 && revision === null ? null : { aliases, revision }, visualForms: visualForms.map(form => {
      const { scriptSetting, visualDescription, scriptSettingEvidence, evidence, visualScope, ...visual } = form;
      const details = { scriptSetting, visualDescription, scriptSettingEvidence, evidence, visualScope };
      const quoteText = quotes => quotes.every(q => typeof q?.text === 'string') ? quotes.map(q => q.text).join('\n') : null;
      return { ...visual, proposedName: form.proposedName === entity.name ? null : form.proposedName,
        details: isDeepStrictEqual(details, emptyDetails(form.occurrenceFacts)) ? null : {
          visualDescription: evidence.length && quoteText(evidence) === visualDescription ? structuredClone(evidence) : visualDescription,
          scriptSetting: scriptSetting === visualDescription ? null
            : scriptSettingEvidence.length && quoteText(scriptSettingEvidence) === scriptSetting ? structuredClone(scriptSettingEvidence) : scriptSetting,
          evidence, scriptSettingEvidence: isDeepStrictEqual(scriptSettingEvidence, evidence) ? null : scriptSettingEvidence,
          visualScope: isDeepStrictEqual(visualScope, defaultScope(form.occurrenceFacts)) ? null : visualScope
        } };
    }) };
  }) };
}

export const ASSET_OUTPUT_RULES = '\n本分类资产答卷采用显式简写协议，仍须提全每个制作对象、视觉、出场及证据。实体 details=null 仅表示 aliases=[]、revision=null，实体 evidence 仍独立填写。人物与群演的 category、subjectKind、identityFacts、relationships 仍独立完整填写，身份限定、关系方向、目标引用不能省略或用空模板替代。visualForms.proposedName=null 明确表示与该实体 name 相同。造型 details=null 仅在无本集外观/设定原文、两类视觉证据均为空、且全部 occurrenceFacts 都以 observation 适用、无 temporaryStates 时使用；宿主展开为空描述/设定/证据及 observation 范围。否则 details 必须给对象：visualDescription 与 scriptSetting 可写原文字符串，也可写原文引用数组（沿用 quotePool 的位置索引，宿主按顺序以换行连接逐字原文）；scriptSetting=null 明确表示与 visualDescription 完全相同，scriptSettingEvidence=null 表示与本造型 evidence 完全相同，visualScope=null 表示 observation 应用于本造型全部 occurrenceFacts、temporaryStates=[]。以上 null 均为明确的重复值/空结构简写，不表示不确定；不能为用简写而删去外观、缩短出场或省略回忆/变化/晚补/不确定范围与临时状态。其他情况写全原值，可用 scope 数组。仅传输简写，正式字段和身份校验不变。';
