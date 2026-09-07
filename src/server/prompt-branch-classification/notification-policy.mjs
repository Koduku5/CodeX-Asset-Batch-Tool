

export const SAFE_ITEM_TYPES = new Set(['agentMessage', 'reasoning']);

export const INPUT_SNAPSHOT_ITEM_TYPES = new Set(['userMessage', 'hookPrompt']);

export const TOOL_ITEM_TYPES = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'subAgentActivity',
  'webSearch',
  'imageView',
  'imageGeneration',
  'sleep'
]);

export const SAFE_DELTA_METHOD_TYPES = new Map([
  ['item/agentMessage/delta', 'agentMessage'],
  ['item/reasoning/summaryTextDelta', 'reasoning'],
  ['item/reasoning/summaryPartAdded', 'reasoning'],
  ['item/reasoning/textDelta', 'reasoning']
]);

export const TOOL_NOTIFICATION_PREFIXES = Object.freeze([
  'item/commandExecution/',
  'item/fileChange/',
  'item/mcpToolCall/'
]);
