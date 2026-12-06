# 更新日志 (Changelog)

All notable changes to this project will be documented in this file.

## 0.1.0

### 新增
- 支持不改宿主源码的 Cortico World API 6 + Provider API 6 原生接入，在 Core 进程内通过 Windows DPAPI CurrentUser 加密存储多账号凭证。
- 支持从官方扩展市场只安装 `cortico-provider-workbuddy-native` 单包即获得完整供应商与控制台管理能力；若仅先安装任一侧扩展，管理台「概览」支持检测缺失/版本不一致并提供**一键补装或同步配套扩展**。
- 提供 5 标签页一体化管理台（概览、账号池、模型与请求、签到与任务、日志与诊断），支持本地离线 SVG 二维码扫码登录、WorkBuddy Desktop 加密缓存（WBEV1）与 DSH Vault 一键导入、JSON 转移导入导出。
- 区分显示限时免费 / 免费 / 折后倍率徽章，当前选中模型高亮禁用显示「当前使用中」，并支持多模型优先级队列（`options.fallbackModels`）与限免每日额度隔离冷却防失联自动降级。
- 支持 5 项热生效后台任务开关（只读刷新、每日签到、ACP 活跃打卡、成长里程碑领取、补偿与礼包扫领），默认关闭。
- 提供详细风险提示与免责声明，并内置 `npm run check:pii` 脱敏扫描与 AI 助手安装指南（`docs/AI-INSTALL.md`）。

### 优化
- 统一将账号池汇总积分、72 小时到期预警积分、单账号积分及领取奖励积分展示收敛至最多保留小数点后两位。
