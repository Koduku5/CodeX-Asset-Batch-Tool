import Ajv2020 from 'ajv/dist/2020.js';
import { pageSchema } from './contracts.mjs';
import { referenceAnalysisOutputSchema } from './reference-analysis.mjs';

export const placeholderSlot = (index) => `slot_${index + 1}`;

const contract = (schema, restore) => {
  const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
  return {
    schema,
    restore(value) {
      if (!validate(value)) {
        const error = new Error('Agent 输出不符合当前固定字段合同');
        error.code = 'INVALID_CLASSIFICATION_RESULT';
        throw error;
      }
      return restore(value);
    }
  };
};

export const classificationModelOutput = (input) => {
  const item = structuredClone(input);
  const assignment = pageSchema([item]).properties.assignments.items;
  const plan = item.placeholderPlan ?? [];
  const properties = Object.fromEntries(plan.map((_, index) => [
    placeholderSlot(index), { type: 'string', minLength: 1, maxLength: 32767 }
  ]));
  return contract({
    type: 'object', additionalProperties: false,
    required: ['selectedConditionModuleIds', 'placeholderValues'],
    properties: {
      selectedConditionModuleIds: assignment.properties.selectedConditionModuleIds,
      placeholderValues: {
        type: 'object', additionalProperties: false,
        required: Object.keys(properties), properties
      }
    }
  }, (value) => ({
    completed: true,
    action: 'classify-prompt-branches',
    summary: '已完成提示词分支判断与填装',
    assignments: [{
      key: item.key,
      selectedConditionModuleIds: value.selectedConditionModuleIds,
      placeholderValues: plan.map(({ field, occurrence, marker }, index) => ({
        field, occurrence, marker, value: value.placeholderValues[placeholderSlot(index)]
      }))
    }]
  }));
};

export const referenceModelOutput = () => contract({
  type: 'object', additionalProperties: false, required: ['observations'],
  properties: { observations: referenceAnalysisOutputSchema.properties.observations }
}, (value) => ({
  completed: true, action: 'analyze-prompt-references',
  summary: '已完成参考图视觉分析', observations: value.observations
}));
