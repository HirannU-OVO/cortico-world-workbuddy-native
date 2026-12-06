// PLAN-v3 §1.2: a single source for the manifest and the two read-only tool definitions.
export const TOOL_DESCRIBE = [
  { name: 'workbuddy_status', description: '读取 WorkBuddy 当前端点、使用中的账号别名与额度状态。',
    parameters: { type: 'object', properties: {} }, tags: ['read'] },
  { name: 'workbuddy_doctor', description: '只读检查当前端点的挂载、系统加密、配置与后台任务状态；不联网、不修复。',
    parameters: { type: 'object', properties: {} }, tags: ['read'] },
];
