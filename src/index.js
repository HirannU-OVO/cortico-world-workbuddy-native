// PLAN-v3 §1.1: one ESM graph shares runtimeFor between the two explicit exports.
export { WORKBUDDY as default, WORKBUDDY } from './definition.js';
export { WORKBUDDY_PROVIDER } from './provider.js';
export { configureNativeHost } from './native-host.js';
