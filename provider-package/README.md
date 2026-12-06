# WorkBuddy 原生 Provider

这是 `kind: provider` 的薄入口。必须与精确同版本的
`cortico-world-workbuddy-native` 一起安装；实现通过主包的公开 `/provider`
导出共享，不依赖源码目录相邻，也不复制后端。配置与验收说明见主包 README。

只安装或加载扩展不会切换主供应商。由操作者在宿主供应商设置中保存、显式激活。
