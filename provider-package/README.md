# WorkBuddy 原生 Provider（`cortico-provider-workbuddy-native`）

> **⚠️ 这个包不能单独用：必须和主包 `cortico-world-workbuddy-native` 一起装，版本一致。**
>
> Coopanion 只加载扩展目录 `package.json` 里**直接声明**的包，装这一个不会自动启用主包（下载进 `node_modules` 也没用）。
>
> - 市场：对 `cortico-world-workbuddy-native` 和本包各点一次「安装」，同一版本。
> - 命令行（`extensions/` 目录下）：`pnpm add cortico-world-workbuddy-native@0.1.0-dev10 cortico-provider-workbuddy-native@0.1.0-dev10`
> - 只装本包 = 模型选择器里没有 WorkBuddy 供应商，也没有世界面板与工具。
> - 装完重启 Coopanion；无需修改任何宿主源码。

这是 `kind: provider` 的薄入口，实现通过主包的公开 `/provider` 导出共享，不复制后端。配置与验收说明见主包 README。

只安装或加载扩展不会切换主供应商，由操作者在宿主供应商设置中保存、显式激活。
