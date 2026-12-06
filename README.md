# cortico-world-workbuddy-native（`0.1.0-dev7`）

> **配套套件说明**：`cortico-world-workbuddy-native`（主包，World API 6）与 `cortico-provider-workbuddy-native`（薄 Provider 入口包，精确锁定同版本主包）必须同步安装并启用；两包均无需修改 Coopanion / Cortico 宿主源码。

面向 [Coopanion](https://github.com/Pal-AI-Lab/Coopanion) / Cortico 桌面宠物框架的 WorkBuddy 原生多账号与对话扩展：在 Core 进程内通过 Windows DPAPI 加密存储多账号凭证，直接对接 WorkBuddy 原生对话/SSE/工具/推理协议，并提供账号池优先级调度、跨模型自动降级、离线扫码登录、本机加密缓存导入与每日自动化任务控制台。

---

## ⚠️ 风险提示与免责声明

> **WorkBuddy 已开始限制非官方客户端请求。上游随时可能收紧校验或更改接口，不保证本项目长期可用；使用官方 WorkBuddy 客户端始终是最安全的选择。**

- **仅限个人学习与研究**：本项目仅用于个人技术研究与学习，仅驱动使用者**本人名下**的 WorkBuddy 账号在本机调用，严禁用于商业用途、账号共享、批量刷号或超出个人合理使用范围的场景。
- **账号封禁与服务风险由使用者自行承担**：本扩展接入的是 WorkBuddy 客户端非官方公开接口，能够正常调用、正常计费不代表获得官方授权。使用者须自行遵守 WorkBuddy 服务条款；因使用或滥用本项目产生的任何后果（包括但不限于功能受限、额度被清零、服务中断及**账号封禁**等），均由使用者自行承担，作者不对任何直接或间接损失负责。
- **无官方关联声明**：本项目与腾讯、WorkBuddy、DeepSeek 及上游参考项目均无关联，未获任何上述主体授权或认可；文中提及的产品名称与商标权利归各自权利人所有。
- 本节风险与免责说明参考上游项目 [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy) 的相关声明编写。

---

## 架构与分工

```text
+-------------------------------------------------------------------+
|                  Coopanion 设置窗口 / WebUI (CSP)                  |
|  World 管理台 (world:workbuddy-native)  <==>  Provider 设置页      |
|  概览 · 账号池(QR/导入/转移) · 模型与请求 · 签到与任务 · 日志诊断     |
+-----------------------------+-------------------------------------+
                              | 同源 HTTP / ProviderHub CAS / WebUI RPC
+-----------------------------v-------------------------------------+
|                Core 进程 (统一加载 World + Provider)               |
|  WorkBuddyWorld  <--- 物理共享 runtimeFor(stateDir) ---> Provider  |
|  - DPAPI CurrentUser 密文库 + Desktop WBEV1 AES-256-GCM 解密导入   |
|  - 72h 过期/重置优先账号池 + 限免额度隔离冷却 + 多模型优先级自动降级   |
|  - 5 项热生效后台任务 (只读刷新/签到/ACP 活跃打卡/里程碑/补偿礼包)     |
+-----------------------------+-------------------------------------+
                              | HTTPS (Chat / Billing / OAuth / Busy)
                              v
                  WorkBuddy 云端服务 (CN / Global)
```

---

## 安装与快速上手

### 1. 构建与打包（可选，源码目录执行）

```bash
npm ci
npm run build
npm run check:pii
npm test
```

如需生成离线安装 `.tgz` 包，可运行 `npm run release:local`，产物为同版本的 `cortico-world-workbuddy-native-<version>.tgz` 与 `cortico-provider-workbuddy-native-<version>.tgz`。

### 2. 安装两个扩展

将同版本主包与 Provider 包放入 Coopanion 本地扩展目录（或通过宿主扩展管理器从 `.tgz` 安装）并重启宿主：

```text
%COOPANION_DIR%/data/extensions/local/cortico-world-workbuddy-native/
%COOPANION_DIR%/data/extensions/local/cortico-provider-workbuddy-native/
```

### 3. 初始化端点与激活

1. 打开 **WorkBuddy 原生** 管理台（概览页），若尚未创建端点，点击 **「一键创建 WorkBuddy 端点」**；
2. 前往 **「账号池」**，通过 **「原生网页登录」**（本地生成离线 SVG 二维码与系统浏览器链接）、**「一键全部导入并加入池」**（支持本机 WorkBuddy Desktop 加密缓存与 DSH Vault）或 **「JSON 导入 / 导出」** 添加个人账号；
3. 前往 **「模型与请求」** 刷新目录与拥挤度，点击目标模型的 **「设为当前模型」**，并在 **「模型优先级与自动降级（防失联）」** 中添加备选模型顺序后保存；
4. 回到 **「概览」** 点击 **「一键切换桌宠到 WorkBuddy」** 热切换当前主供应商。

---

## 工具与面板接口

### World 暴露工具（只读）

| 工具名 | 参数 | 说明 |
| --- | --- | --- |
| `workbuddy_status` | `{}` | 返回当前端点配置、可用性、账号池、额度与任务状态快照。 |
| `workbuddy_doctor` | `{}` | 执行只读健康诊断（加密后端、Desktop 解密、部署激活、账号就绪度等）。 |

### 面板主要能力

- **账号管理**：`login`（离线 SVG QR + 浏览器授权）、`cancel-login`、`import-desktop.scan`、`import-desktop`、`import-desktop.all`、`desktop.sync`、`transfer.export` / `transfer.preview` / `transfer.import`、`account.probe`、`account.rename`、`account.delete`、`cooldown.clear`。
- **目录与容灾**：`models.refresh`（区分 `限时免费` / `免费` / 折后倍率与限免时段）、`busy.refresh`（模型拥挤度）、`credits.refresh`（72h 到期/重置统计）、`prices.refresh`、`queue.refresh`；支持按主模型与备选模型优先级链在限免额度耗尽、限流、繁忙、排队或超时时自动顺延切换。
- **每日任务与福利**：`jobs.configure`（5 项热生效开关，默认全部关闭）、`activities.refresh`、`daily.checkinAll`、`daily.growthActivityAll`、`daily.claimAll`、`daily.benefitsAll`、`benefits.claim`。

---

## 配置参数速查表

| 面板显示名 | 配置 id | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| 选号模式 | `options.pool.mode` | `string` | `auto` | `auto` 优先消耗 72h 内即将过期/重置积分并按优先级选号；`manual` 仅用指定账号。 |
| 手动模式使用的账号 | `options.pool.manualAccountId` | `string` | `""` | 仅在 `manual` 模式下生效，必须为已勾选的池成员。 |
| 模型 ID | `spec.model` | `string` | `""` | 主模型（`#1`）ID，可在目录中点击「设为当前模型」切换（当前项显示「当前使用中」）。 |
| 备选模型优先级列表 | `options.fallbackModels` | `string[]` | `[]` | 按 `#2`、`#3`… 顺序排列的备选模型 ID（最多 16 个）；主模型失败且尚未输出正文时自动降级。 |
| 启用推理 | `spec.thinking` | `boolean` | `false` | 为支持推理的模型开启思考内容输出。 |
| 推理强度（可选） | `spec.reasoningEffort` | `string` | `""` | 可填 `low`、`medium`、`high`、`xhigh`、`max`，需模型支持。 |
| 启用图片输入（多模态） | `multimodal` | `boolean` | `false` | 开启后允许向 `inputImages=true` 的模型发送图片附件。 |
| 传输预设（Wire Profile） | `options.wire.profile` | `string` | `balanced` | 控制客户端请求头与节拍，支持 `balanced` 与 `conservative`。 |
| 随机性（0–2，可选） | `spec.temperature` | `number` | — | 采样温度，范围 `0` 到 `2`。 |
| 最大输出 tokens（可选） | `spec.maxTokens` | `integer` | — | 单次回复最大输出长度，必须小于上下文窗口。 |
| 上下文窗口 tokens（可选） | `spec.contextWindow` | `integer` | — | 模型上下文窗口上限，必须大于最大输出。 |
| 账号地域 | `options.region` | `string` | `cn` | 账号与端点地域，支持 `cn`（中国大陆）与 `global`（国际）。 |
| Billing HTTPS 地址（可选） | `options.billingBaseUrl` | `string` | — | 自定义计费与活动服务 HTTPS 地址，留空使用默认服务。 |
| 请求超时（毫秒，可选） | `options.requestTimeoutMs` | `integer` | — | 范围 `1000`–`600000` 毫秒，留空使用默认值。 |
| 只读后台刷新 | `options.jobs.readOnly` | `boolean` | `false` | 每 5 分钟自动刷新积分、活动状态与价格倍率。 |
| 自动每日签到 | `options.jobs.autoCheckin` | `boolean` | `false` | 为池内 CN 个人账号自动执行每日签到（热生效）。 |
| 自动成长活跃打卡 | `options.jobs.growthActivity` | `boolean` | `false` | 每日自动触发一次轻量 ACP 活跃打卡（热生效）。 |
| 自动领取成长里程碑 | `options.jobs.growthRedeem` | `boolean` | `false` | 自动领取已达成 `available` 状态的 7d/14d/28d 奖励（热生效）。 |
| 自动扫领补偿与礼包 | `options.jobs.autoBenefits` | `boolean` | `false` | 自动扫领 CN 个人账号可领取的补偿与礼包（热生效）。 |

---

## 常见排障 (FAQ)

- **无法运行测试或提示缺少 `CORTICO_COMPANION_ROOT`**：在源码目录运行 `npm test` 时，脚本会自动定位相邻 `Coopanion` 目录中的 Cortico 框架；若安装在自定义路径，请设置环境变量 `CORTICO_COMPANION_ROOT`（以及可选的 `CORTICO_TEST_NODE`）。
- **Desktop 本地加密缓存解密提示失败**：请确认本机已安装并登录过 WorkBuddy 桌面端，且当前 Windows 用户权限正常；若无法定位可执行文件，可通过环境变量 `WORKBUDDY_APP_EXECUTABLE` 指定路径，或在「日志与诊断」运行只读诊断查看详情。
- **保存配置时提示冲突（HTTP 409）**：说明端点配置在另一处被保存更新过；点击底部 **「读取最新版本并重新确认候选」** 即可保留当前表单修改并同步最新 `revision` 后再次保存。

---

## 隐私与安全脱敏承诺

- **零明文落盘与无遥测**：所有账号令牌经 Windows DPAPI（CurrentUser）加密后保存在宿主状态目录，不在仓库目录写入明文凭据，不向任何第三方统计服务上报数据。
- **开源脱敏校验**：发布前通过 `npm run check:pii` 校验（并支持 `git log --format=%B | node scripts/check-pii.mjs --stdin` 检查提交说明），拦截 JWT、真实 Token、手机号（含掩码）、非占位邮箱、本机绝对路径与越权调用。

---

## 依赖与参考

| 上游项目 / 规范 | 用途 | 许可 |
| --- | --- | --- |
| [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy) | 协议、请求头、设备指纹、DSML 恢复与隐私脱敏规则参考（详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)） | MIT |
| `dsh-workbuddy-connect` | WorkBuddy HTTP/错误码与多账号交互行为参考 | MIT |
| `workbuddy2api` | DSML 解析与协议行为参考 | MIT |
| `koffi` | Node.js 原生 FFI 绑定，用于调用 Windows Crypt32 DPAPI | MIT |

本项目以 [MIT License](LICENSE) 开源发布。
