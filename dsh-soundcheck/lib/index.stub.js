export const name = 'dsh-soundcheck'

export function apply(ctx) {
  ctx.tools.register({
    name: 'audio_ping',
    description: 'soundcheck 最小探针：确认插件能被 DSH 加载。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    async execute() { return { text: 'pong' } },
  })
  ctx.tools.register({
    name: 'audio_provision',
    description: '占位：真正实现见 index.real.js',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    async execute() { return { text: 'stub' } },
  })
  ctx.tools.register({
    name: 'audio_analyze',
    description: '占位：真正实现见 index.real.js',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    async execute() { return { text: 'stub' } },
  })
  ctx.tools.register({
    name: 'audio_section',
    description: '占位：真正实现见 index.real.js',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    async execute() { return { text: 'stub' } },
  })
  ctx.tools.register({
    name: 'audio_bands',
    description: '占位：真正实现见 index.real.js',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    async execute() { return { text: 'stub' } },
  })
}
