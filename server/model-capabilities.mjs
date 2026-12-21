import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';

// ChatECNU 的 OpenAI 兼容接口默认不开启思考，需要显式发送 thinking 字段。
// 官方文档：https://developer.ecnu.edu.cn/vitepress/llm/model.html
const ecnuThinkingLevelMaps = {
  'ecnu-max': { minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
  'ecnu-plus': { minimal: null, low: 'low', medium: null, high: 'high', xhigh: 'xhigh', max: null },
};

function isEcnuModel(model) {
  return Boolean(model)
    && model.provider === 'custom'
    && Object.hasOwn(ecnuThinkingLevelMaps, model.id)
    && typeof model.baseUrl === 'string'
    && model.baseUrl.includes('chat.ecnu.edu.cn');
}

// 用户只在 models.json 里保存了模型地址和名称；思考能力与图片输入按官方文档补齐，
// 不改写用户配置，保证状态查询、模型列表和实际请求看到的是同一份能力。
export function applyModelCapabilities(model) {
  if (!isEcnuModel(model)) return model;
  return {
    ...model,
    reasoning: true,
    input: [...new Set([...(model.input || []), 'text', 'image'])],
    thinkingLevelMap: { ...(model.thinkingLevelMap || {}), ...ecnuThinkingLevelMaps[model.id] },
    compat: {
      ...model.compat,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      thinkingFormat: 'deepseek',
      requiresReasoningContentOnAssistantMessages: true,
    },
  };
}

export function supportedThinkingLevels(model) {
  return getSupportedThinkingLevels(model);
}

export function modelDescriptor(model) {
  const input = Array.isArray(model.input) ? model.input : [];
  return {
    id: model.id,
    name: model.name || model.id,
    isDefault: false,
    thinkingLevels: supportedThinkingLevels(model),
    input: input.includes('image') ? ['text', 'image'] : ['text'],
  };
}
