/**
 * 独立 provider 扩展的入口。
 *
 * 为什么是一个单独的包：宿主 `extensions.ts` 只按 `cortico.kind` 加载扩展，
 * `kind: 'world'` 的包不会被读它导出的 provider（`isWorldDefinition` 只校验
 * world 形状，不看别的 named export）。所以想让「WorkBuddy 原生」出现在模型
 * 选择器里，provider 必须是一个 `kind: 'provider'` 的独立包。
 *
 * 这条路不需要改宿主源码：
 *   launcher.ts -> loadExtensions -> registerProviderModules(extensions.providers)
 * 都是宿主既有逻辑。
 *
 * 复用声明依赖的主包公开导出，普通 node_modules 安装也只加载一份 runtime。
 */
export { WORKBUDDY_PROVIDER as default, WORKBUDDY_PROVIDER } from 'cortico-world-workbuddy-native/provider';
