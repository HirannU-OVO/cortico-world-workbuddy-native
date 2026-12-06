# 不改宿主的两包安装与验收

当前主操作说明见项目根目录 [README.md](../README.md)。本文档补充两包部署形态与不改宿主原则。

## 安装形状

- `cortico-world-workbuddy-native`：`kind=world` / `api=6`，包含唯一后端、Windows DPAPI 加密库、Desktop `WBEV1` 解密器、共享 `runtimeFor` 与 World 管理台 UI。
- `cortico-provider-workbuddy-native`：`kind=provider` / `api=6`，只从主包公开导出 `cortico-world-workbuddy-native/provider` 重导出，依赖精确锁定同版本主包，自身仅包含薄入口、共享 WebUI 资源与许可证。
- 两包由宿主已有扩展加载器加载，不向宿主或框架源码写入任何补丁。
- 运行 `npm run release:local` 会在本地生成同版本的两个 `.tgz` 包，经隔离安装验证后再提供给操作者安装。

## 边界原则

- 严禁修改宿主 `resources/app` 或 `build/cortico` 源码，严禁关闭 renderer sandbox。
- Core 子进程使用 Windows DPAPI CurrentUser 保护本地凭据；若系统加密不可用，仅保留只读诊断并拒绝写入凭据。
- World 面板与 Provider 面板加载完全相同的 `dist/webui.js` 与 `dist/webui.css`，均遵循严格 CSP（无内联脚本、无 `eval`、无远程脚本/图片请求）。

## 人工验收与回滚

1. 安装同版本两包并重启宿主后，打开 World 管理台与 Provider 设置页检查面板渲染与控制台无报错。
2. 在「概览」页可一键创建端点、查看池积分/72h 预警，并显式确认后热切换当前主供应商。
3. 可使用 `npm run test:acceptance -- --console-url http://127.0.0.1:<port>` 执行只读部署与共享进程验收。
4. 若需要回滚，通过宿主扩展管理器恢复先前的扩展版本与主供应商配置即可，不会自动删除本地已加密的账号数据。
