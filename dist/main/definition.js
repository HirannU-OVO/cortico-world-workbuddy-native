import { WorkBuddyWorld, TOOL_DESCRIBE } from './world.js';

// PLAN-v3 §0.2/1.2: independent identity; no wb_chat tool or environment prompt.
export const WORKBUDDY = {
  id: 'workbuddy-native', label: 'WorkBuddy 原生',
  defaults: () => ({ enabled: false, endpoint: 'workbuddy-native' }),
  describe: { tools: TOOL_DESCRIBE, events: [] },
  create: (ctx) => new WorkBuddyWorld(ctx),
};
export default WORKBUDDY;
