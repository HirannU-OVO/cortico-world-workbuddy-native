# cortico-world-workbuddy-native（`0.1.0`）

## ⚠️ 风险提示与免责声明

> [!CAUTION]
> **⚠️ 重要风险警示：本扩展包含 WorkBuddy 非官方接口方案，使用存在账号受限、停用甚至永久封禁风险**
>
> 请在配置与使用前**务必仔细评估**：本扩展对接的是 WorkBuddy 客户端的**非官方接口**，并非腾讯官方开发者 API。自动化调用这类消费级接口存在明确的合规与风控风险，**可能导致您的 WorkBuddy 账号出现功能受限、额度被清零、服务中断，甚至被停用或永久封禁**。使用官方 WorkBuddy 客户端始终是最安全的选择。
>
> **结合本扩展使用场景的主要风险点：**
> - **服务条款与反自动化风控风险**：非官方消费级接口不享有官方 API 的合规保障，上游随时可能触发验证拦截、限流保护、访问令牌失效或权限降级。
> - **高频调用与多号调度会提高风控概率**：同一网络出口下绑定多账号频繁轮询（故障转移 / 轮询 / 余量优先）、短时间高频刷新额度、连续长多轮工具调用，均可能触发异常流量判定，进而影响单号或同池关联账号。
> - **无稳定性与长期可用 SLA**：非官方接口协议、额度策略与可用模型范围随时可能调整或停止服务，不保证持续可用。
>
> **建议做法**：若你无法承担任何账号受限、停用或封禁风险，请改用官方渠道。**切勿绑定日常主力、工作或存有重要资产的账号**，仅使用可随时舍弃的测试账号并控制调用频率；一切使用后果与风险均由使用者自行承担。
>
> **仅限个人学习与研究**：本项目仅用于个人技术研究与学习，仅驱动使用者**本人名下**的 WorkBuddy 账号在本机调用，严禁用于商业用途、账号共享、批量刷号或超出个人合理使用范围的场景。
>
> **无官方关联声明**：本项目与腾讯、WorkBuddy、DeepSeek 及上游参考项目均无关联，未获任何上述主体授权或认可；文中提及的产品名称与商标权利归各自权利人所有。

> **最省心装法（官方市场推荐只装 1 个包）**：
> - 直接在 Coopanion 扩展市场安装 **`cortico-provider-workbuddy-native`**，它会自动拉取同版本主包依赖，重启后在「设置 → 供应商 → WorkBuddy 原生」里即可使用完整对话与全套 5 标签管理台；
> - 若你先装了 **`cortico-world-workbuddy-native`**（或想补充侧栏 World 入口与只读状态工具），打开管理台「概览」页会自动提示并支持 **一键补装 / 同步配套扩展**，无需回市场二次搜索；无需修改任何 Coopanion / Cortico 宿主源码。
>
> **🤖 用 AI 助手一键帮你装？** 直接把 [`docs/AI-INSTALL.md`](docs/AI-INSTALL.md) 喂给你的 AI 编程助手（Antigravity / Claude Code / Codex / Cursor 等），让它按规范自动完成检查、构建、部署与自检。

面向 [Coopanion](https://github.com/Pal-AI-Lab/Coopanion) / Cortico 桌面宠物框架的 WorkBuddy 原生多账号与对话扩展：在 Core 进程内通过 Windows DPAPI 加密存储多账号凭证，直接对接 WorkBuddy 原生对话 / SSE / 工具 / 推理协议，并提供账号池优先级调度、多模型防失联自动降级、离线扫码登录、本机加密缓存导入与每日自动化任务控制台。

---

## 架构与分工

```text
+-------------------------------------------------------------------+
|                  Coopanion 设置窗口 / WebUI (CSP)                  |
|  World 管理台 (world:workbuddy-native)  <==>  Provider 设置页      |
|  概览(含配套扩展一键补装) · 账号池 · 模型与降级 · 签到任务 · 日志诊断  |
+-----------------------------+-------------------------------------+
                              | 同源 HTTP / ProviderHub CAS / WebUI RPC
+-----------------------------v-------------------------------------+
|                Core 进程 (同进程加载共享 runtimeFor)                 |
|  cortico-provider-workbuddy-native (必填供应商入口，带完整管理台)   |
|  cortico-world-workbuddy-native    (核心实现 + 可选 World 入口/工具) |
|  - DPAPI CurrentUser 密文库 + Desktop WBEV1 AES-256-GCM 解密导入   |
|  - 72h 过期/重置优先账号池 + 限免额度隔离冷却 + 多模型优先级自动降级   |
|  - 5 项热生效后台任务 (只读刷新/签到/ACP 活跃打卡/里程碑/补偿礼包)     |
+-----------------------------+-------------------------------------+
                              | HTTPS (Chat / Billing / OAuth / Busy)
                              v
                  WorkBuddy 云端服务 (CN / Global)
```

---

## 安装指南

### 前置条件

1. **操作系统**：Windows（用于 `Crypt32` DPAPI CurrentUser 加密存储凭据）；
2. **Coopanion 宿主**：支持 Cortico World API 6 与独立 `kind: provider` 扩展；
3. **Node.js**：仅从源码自行构建或运行测试时需要 `>= 22`；从官方扩展市场直接安装无需额外配置；
4. **账号来源（二选一）**：
   - 本机已安装并登录过 WorkBuddy 桌面客户端（或 DSH Vault），可直接一键扫描导入；
   - 或安装后直接在面板内使用 **离线二维码 / 浏览器授权** 登录。

### 方式一：从官方扩展市场一键安装（推荐普通用户）

1. 在 Coopanion 扩展市场搜索安装 **`cortico-provider-workbuddy-native`**（主推，它会自动拉取同版本主包与所需依赖）；
2. 重启 Coopanion，在「设置 → 供应商 → WorkBuddy 原生 → 账号池」即可打开完整 5 标签管理台；
3. （可选）如果还想要侧栏独立「World · WorkBuddy 原生」入口及给桌宠用的只读状态工具 `workbuddy_status` / `workbuddy_doctor`，直接在概览页点 **「一键补装配套 World 扩展」** 并重启即可；
4. （如果你先装了 `cortico-world-workbuddy-native`）重启后打开左侧 **「World · WorkBuddy 原生」→「概览」**，按顶部提示卡点 **「一键补装配套 Provider 扩展」** 并重启即可，无需再手动回市场寻找。

### 方式二：从源码构建并打包离线安装

1. **克隆仓库并构建、校验、打包**：

   ```bash
   git clone https://github.com/HirannU-OVO/cortico-world-workbuddy-native.git
   cd cortico-world-workbuddy-native
   npm ci
   npm run build
   npm run check:pii
   npm test
   npm run release:local
   ```

   执行完成后会在根目录生成同版本的两个安装包：
   - `cortico-world-workbuddy-native-<version>.tgz`
   - `cortico-provider-workbuddy-native-<version>.tgz`

2. **将两个包放进 Coopanion 扩展目录（或使用宿主「从本地包安装」）**：

   目标路径为（`<COOPANION_DIR>` 为你的 Coopanion 根目录）：

   ```text
   <COOPANION_DIR>/data/extensions/local/cortico-world-workbuddy-native/
   <COOPANION_DIR>/data/extensions/local/cortico-provider-workbuddy-native/
   ```

   > **重要依赖提示**：手动拷贝目录时，必须保证主包的 `dependencies`（`koffi`）已安装，且 `cortico-provider-workbuddy-native` 能通过 Node ESM 正常解析 `import ... from 'cortico-world-workbuddy-native/provider'`；两包版本号必须完全一致。

3. **彻底重启 Coopanion**：关闭所有残留 `Coopanion.exe` 进程后再重新拉起，确保 Core 进程重新加载新扩展。

### 方式三：交由 AI 助手全自动安装

把仓库中的 [`docs/AI-INSTALL.md`](docs/AI-INSTALL.md) 路径或链接发给你的 AI 助手，告诉它你的 Coopanion 安装目录，即可让 AI 按红线规范完成构建、安装、只读自检与配置写入。

---

## 首次配置与使用教程

打开 Coopanion 设置窗口 → 进入 **「World · WorkBuddy 原生」**（或 **「设置 → 供应商 → WorkBuddy 原生 → 账号池」**）管理台，按顶部 5 个标签页顺序操作：

### 第一步：在「概览」检查配套扩展与创建端点
- 若界面提示缺少配套包或双包版本不一致，先点提示卡上的 **「一键补装 / 同步配套扩展」** 并重启 Coopanion；
- 若尚未存在 `workbuddy-native` 端点，点击 **「一键创建 WorkBuddy 端点」**（不会抢占当前主供应商）。

### 第二步：在「账号池」添加本人账号并编池
支持三种接入方式：
1. **一键全部导入并加入池（最省事）**：自动扫描本机 WorkBuddy 桌面客户端加密缓存（`WBEV1`）及本机 DSH Vault，一次导入多个 CN / Global 账号；
2. **原生网页登录**：本地生成离线 SVG 二维码与授权链接，用手机或系统浏览器扫码登录；
3. **JSON 转移（导入 / 导出）**：用于跨设备迁移同地域账号。

账号导入后勾选池成员并可调整优先级（`上移 / 下移`），**选号模式**推荐 **`auto`**（优先消耗 72h 内即将过期或重置积分，多号限流/配额不足时自动轮换）。

### 第三步：在「模型与请求」选择主模型与防失联备选链
1. 选择当前操作账号，点击 **「刷新本账号目录」** 与 **「刷新模型拥挤度」**；
2. 列表明确区分 **`限时免费`**、**`免费`** 与 **折后倍率** 徽章；
3. 在主力模型行点击 **「设为当前模型」**（已激活的模型按钮会高亮禁用显示 **「当前使用中」**）；
4. 在下方的 **「模型优先级与自动降级（防失联）」** 卡片添加备选模型顺序（例如：`#1` 限时免费模型 `hy4flash-free` → `#2` `deepseek-v4.1-flash` → `#3` `glm-5.3-flash`）：
   - 当限免模型触发每日额度上限时，系统**仅隔离冷却该账号的该限免模型**（不误封同账号下的付费模型），在尚未输出正文前自动切到 `#2` / `#3` 模型续聊，防止桌宠断联；
5. 按需开启 **「启用图片输入（多模态）」**，最后点击 **「保存账号和模型」**。

### 第四步：在「签到与任务」按需开启后台任务
- 全部自动写入型后台任务（**自动每日签到 / 自动成长活跃打卡 / 自动领取成长里程碑 / 自动扫领补偿与礼包**）**默认全部关闭**；
- 仅在明确知悉前述风险后按需开启（热生效），或点击 4 项批量按钮手动执行一次。

### 第五步：回到「概览」测试并热切换主供应商
- 先点宿主连通性测试确认正常返回；
- 返回管理台「概览」点击 **「一键切换桌宠到 WorkBuddy」**（需确认）即可正式启用。

---

## World 只读工具

| 工具名 | 参数 | 说明 |
| --- | --- | --- |
| `workbuddy_status` | `{}` | 返回当前端点配置、可用性、账号池、积分汇总与任务状态快照。 |
| `workbuddy_doctor` | `{}` | 执行只读健康诊断（DPAPI 加密后端、Desktop 解密能力、部署激活、账号就绪度等）。 |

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

- **只装了 World 包后供应商列表里找不到 WorkBuddy 原生**：这是正常的宿主加载边界所致，进入管理台「概览」点击顶部提示卡中的 **「一键补装配套 Provider 扩展」**，装完重启 Coopanion 即可。
- **无法运行测试或提示缺少 `CORTICO_COMPANION_ROOT`**：在源码目录运行 `npm test` 时，脚本会自动从相邻 `Coopanion` 目录定位 Cortico 框架；若安装在自定义路径，请设置环境变量 `CORTICO_COMPANION_ROOT`（以及可选的 `CORTICO_TEST_NODE`）。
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
| [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy) | 协议、请求头、设备指纹、DSML 恢复、风险提示与隐私脱敏规则参考（详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)） | MIT |
| `dsh-workbuddy-connect` | WorkBuddy HTTP/错误码与多账号交互行为参考 | MIT |
| `workbuddy2api` | DSML 解析与协议行为参考 | MIT |
| `koffi` | Node.js 原生 FFI 绑定，用于调用 Windows Crypt32 DPAPI | MIT |

本项目以 [MIT License](LICENSE) 开源发布。
