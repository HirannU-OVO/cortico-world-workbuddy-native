# 更新日志 (Changelog)

All notable changes to this project will be documented in this file.

## `0.1.0-dev10`

### 文档
- README 开头与包简介写明**两个包都要装**（`cortico-world-workbuddy-native` + `cortico-provider-workbuddy-native`，版本一致），给出市场按钮与命令行两种装法；说明只装一个会缺什么、装完需重启、不需要改宿主源码。

## Unreleased (`0.1.0-dev8`)

### 新增
- 支持不改宿主源码的 World API 6 + Provider 双包接入与 Core 进程内 Windows DPAPI CurrentUser 凭据存储。
- 新增 5 标签页一体化管理台（概览、账号池、模型与请求、签到与任务、日志与诊断），支持本地离线 SVG 二维码扫码登录、Desktop 加密缓存/DSH Vault 一键导入与 JSON 转移。
- 新增限时免费/免费/倍率徽章区分、当前选中模型「当前使用中」禁用高亮状态，以及多模型优先级链（`options.fallbackModels`）与限免额度隔离冷却防失联自动降级。
- 支持 5 项热生效后台任务（只读刷新、每日签到、ACP 活跃打卡、成长里程碑领取、补偿与礼包扫领），默认关闭。
- 新增面向开源建仓的风险提示与免责声明，完善安装配置指南与 AI 助手安装指南（`docs/AI-INSTALL.md`），并加固脱敏扫描规则。

### 优化
- 统一将账号池汇总积分、72 小时到期预警积分、单账号积分及领取奖励积分展示收敛至最多保留小数点后两位，避免浮点长小数影响可读性。
