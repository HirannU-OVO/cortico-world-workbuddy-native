# AI 助手安装与配置指南（`cortico-world-workbuddy-native`）

> 本文档面向协助用户完成部署的 **AI 编程助手 / Agent**（如 Claude Code、Antigravity、Codex、Cursor 等）。请严格按照下列边界、步骤与接口契约执行，禁止擅自跳过确认或修改宿主源码。

---

## 0. 硬性安全与红线约束

1. **禁止修改宿主源码**：严禁修改 Coopanion 的 `resources/app`、`build/cortico` 或渲染进程安全策略（CSP / `sandbox`）。本扩展以标准 World API 6 + Provider API 6 双包运行。
2. **严禁泄露任何凭据与个人隐私**：
   - 不得读取、打印、写入仓库或总结输出任何 `accessToken`、`refreshToken`、`uin`、真实手机号、完整邮箱、DPAPI 密文或 `.enc` 原始内容；
   - 不得将用户的本机绝对路径写死到仓库代码中；
   - 运行只读检查或诊断时，若需传递 Cookie 文件或临时配置，禁止将真实凭据留盘在仓库内。
3. **默认开关与确认边界**：
   - **禁止擅自切换用户的 `activeProvider`**；仅在用户明确授权后再调用激活接口或引导用户在界面点击「一键切换桌宠到 WorkBuddy」；
   - **禁止擅自开启自动写入型后台任务**（`autoCheckin`、`growthActivity`、`growthRedeem`、`autoBenefits`）；必须默认保持 `false`，除非用户明确要求开启；
   - **使用非官方客户端存在账号封禁与额度清零风险**，首次帮用户接通前必须向用户转述 [README.md](../README.md) 中的「风险提示与免责声明」。

---

## 1. 环境前置检查

开始部署前，先向用户或本机环境确认以下 4 项（不要在未确认路径的情况下瞎猜目录）：

1. **系统平台**：当前依赖 Windows `Crypt32` DPAPI CurrentUser 保护凭据（Linux/macOS 仅在自定义同进程宿主安全存储下可用）。
2. **Coopanion 根目录（记作 `<COOPANION_DIR>`）**：定位包含宿主可执行文件及 `data/extensions/`、`data/home/` 的目录。
3. **Node.js `>= 22`** 与本仓库源码路径（记作 `<REPO_DIR>`）。
4. **本地 WebUI 端口（记作 `<PORT>`）**：Coopanion 启动后监听的本地 HTTP 端口（以用户当前实例日志或启动输出为准）。

---

## 2. 安装策略（市场单包 / 源码双包）

本插件包含两个精确同版本的 npm 包：
- 供应商入口包（**市场单包推荐**）：`cortico-provider-workbuddy-native`（依赖了主包，装它一个即可完整跑通对话、供应商设置页 5 标签控制台、DPAPI 存储与多模型降级）
- 世界与核心包（World）：`cortico-world-workbuddy-native`（包含后端核心实现、DPAPI 仓库及可选的侧栏 `World · WorkBuddy 原生` 入口与两个只读工具 `workbuddy_status`/`workbuddy_doctor`）

> 若用户从扩展市场只安装了其中一包（尤其是先装 `cortico-world-workbuddy-native` 导致模型选择器尚未出现供应商），也可直接在管理台「概览」的「配套扩展状态」卡片一键调用宿主 `POST /api/extensions/install` 补装配套包，或由 AI 先检查 `GET http://127.0.0.1:<PORT>/api/extensions` 确认双包状态。

### 方案 A：离线打 `.tgz` 并安装（最稳妥、无路径依赖问题）

在 `<REPO_DIR>` 下顺序执行：

```bash
npm ci
npm run build
npm run check:pii
npm test
npm run release:local
```

产物位于 `<REPO_DIR>` 根目录：
- `cortico-world-workbuddy-native-<version>.tgz`
- `cortico-provider-workbuddy-native-<version>.tgz`

引导或调用宿主扩展安装流程同时安装这两个 `.tgz`（或在扩展目录使用同一 `<version>` 解压安装，并保证 `koffi` 依赖及 `cortico-provider-workbuddy-native -> cortico-world-workbuddy-native/provider` 的 Node 模块解析畅通）。

### 方案 B：本地扩展目录直连（源码开发联调）

目标扩展目录为：
- `<COOPANION_DIR>/data/extensions/local/cortico-world-workbuddy-native`
- `<COOPANION_DIR>/data/extensions/local/cortico-provider-workbuddy-native`

注意事项：
1. 若使用目录联接（Windows `mklink /J` 或安装拷贝），必须先在 `<REPO_DIR>` 执行完 `npm ci && npm run build`，保证 `dist/main/*`、`dist/webui.{js,css}`、`provider-package/dist/webui.{js,css}` 与 `describe.json` 处于最新状态；
2. 保证 `cortico-provider-workbuddy-native` 启动时能够通过 Node ESM 解析到 `cortico-world-workbuddy-native/provider`（例如在主包/上层 `node_modules` 存在指向 `cortico-world-workbuddy-native` 的包链接）；
3. 严禁修改完代码却只重启宿主不跑 `npm run build`：`scripts/check-pii.mjs` 会校验 `src/` 与 `dist/` SHA-256 三份一致性。

---

## 3. 重启 Coopanion 与 Windows 前台桌面注意事项

1. 安装或更新扩展后，必须**先彻底结束所有 `Coopanion.exe` 进程（含主进程、Core 子进程与桌宠渲染进程）**，再重新启动宿主；不要在已有实例残留时强行重复启动。
2. **重要（Agent 终端隔离提示）**：部分 Agent 的命令行工具运行在非交互隐藏桌面（如 Windows 沙箱桌面）或带有 `ELECTRON_RUN_AS_NODE=1` / `NODE_OPTIONS` 环境变量下；若直接从终端启动 GUI 应用，可能出现「进程在任务管理器里活着，但用户桌面看不到系统托盘和桌宠窗口」的情况。
   - 如遇到此类隔离环境，**请清除 `ELECTRON_RUN_AS_NODE` / `NODE_OPTIONS` 并通过标准交互桌面（`WinSta0\Default`）或请用户直接双击启动快捷方式拉起 Coopanion**。
3. 启动完成后执行只读核验（将 `<PORT>` 替换为实际端口）：
   - 请求 `GET http://127.0.0.1:<PORT>/assets/extensions/cortico-world-workbuddy-native/<version>/webui.js`，确认返回 HTTP `200`；
   - 请求 `GET http://127.0.0.1:<PORT>/api/providers`，确认服务已就绪。

---

## 4. 初始化端点、账号导入与模型优先级链配置

> 以下均使用宿主公开 HTTP API 与 World 面板 RPC（同源 `http://127.0.0.1:<PORT>`）。切勿绕过接口直接手改锁文件或伪造密钥。

### 4.1 查询运行快照与健康诊断

- **快照 RPC**：
  ```http
  POST http://127.0.0.1:<PORT>/api/webui/providers/world%3Aworkbuddy-native/panels/status/snapshot
  Content-Type: application/json

  { "args": [] }
  ```
  检查关键返回字段：
  - `native.encryptionAvailable === true`
  - `accounts`: 本地已有账号状态（不会返回明文 Token）
  - `cooldowns`: 当前冷却项

- **只读健康诊断 RPC**：
  ```http
  POST http://127.0.0.1:<PORT>/api/webui/providers/world%3Aworkbuddy-native/panels/status/doctor
  Content-Type: application/json

  { "args": [] }
  ```

### 4.2 添加账号（仅限用户本人账号）

- **扫描并一键导入本机 WorkBuddy Desktop / DSH Vault 登录态**：
  1. 先扫候选：`POST .../panels/status/import-desktop.scan` with `{ "args": [] }`
  2. 用户确认后批量导入：`POST .../panels/status/import-desktop.all` with `{ "args": [] }`
- **或引导用户在 WebUI 进行**：
  - 打开管理台「账号池」→ 使用「原生网页登录」（离线 SVG 二维码）或「JSON 导入 / 导出」。

### 4.3 刷新目录与保存模型 / 防失联优先级链

1. **刷新目录 RPC**（注意 `args` 必须传入字符串形式的 `accountId`）：
   ```http
   POST http://127.0.0.1:<PORT>/api/webui/providers/world%3Aworkbuddy-native/panels/status/models.refresh
   Content-Type: application/json

   { "args": ["<accountId>"] }
   ```
   若用户无明确指定具体型号，建议优先查看 CN 目录中标记为 `isTimedFree: true` / `isFree: true` 的轻量模型作为主模型，并挑选 1–2 个响应快、低消耗的非限免模型作为备选降级链。

2. **创建或更新 `workbuddy-native` 端点**：
   - 若 `GET /api/providers/workbuddy-native` 返回 `404`，先由用户确认创建端点；
   - 已存在端点时，读取 `GET /api/providers/workbuddy-native` 拿到 `entry` 与 `revision`，修改后通过 `POST /api/providers/workbuddy-native/save` 提交（必须携带 `expectedRevision` 防止并发覆盖）：

   ```json
   {
     "name": "workbuddy-native",
     "expectedRevision": "<revision>",
     "entry": {
       "kind": "workbuddy-native",
       "baseUrl": "https://copilot.tencent.com/v2",
       "multimodal": true,
       "spec": {
         "model": "<primary-model-id>",
         "thinking": false
       },
       "options": {
         "region": "cn",
         "wire": { "profile": "balanced" },
         "fallbackModels": ["<fallback-model-1>", "<fallback-model-2>"],
         "pool": {
           "mode": "auto",
           "memberAccountIds": ["<accountId-1>"],
           "manualAccountId": "<accountId-1>",
           "priority": { "<accountId-1>": 0 }
         },
         "jobs": {
           "readOnly": false,
           "autoCheckin": false,
           "growthActivity": false,
           "growthRedeem": false,
           "autoBenefits": false
         }
       }
     }
   }
   ```

   > **Schema 注意事项**：`options.fallbackModels`（字符串数组，最多 16 个、去重且不含主模型）不要写进宿主 `WORKBUDDY_PROVIDER.config()` 的 `ConfigProperty` schema，因为宿主将 `type: 'array'` 严格约束为二元数值坐标 `[number, number]`；该字段由插件的 `normalizeEntry` / `validateEntry` 与面板 `snapshot` 校验透传。

---

## 5. 安装后验收清单

配置保存后，务必逐项检查并向用户如实汇报结果（禁止编造未运行的检查结果）：

1. **只读部署与同进程验收**：
   ```bash
   node scripts/acceptance.mjs --console-url http://127.0.0.1:<PORT>
   ```
   （注意：在用户未显式激活 `workbuddy-native` 为主供应商之前，该脚本会正常提示部署尚未采用目标端点；在用户确认激活后执行应通过。）
2. **连通性探针**（用户授权后执行）：
   ```http
   POST http://127.0.0.1:<PORT>/api/providers/workbuddy-native/test
   Content-Type: application/json

   {}
   ```
   确认返回 HTTP `200` 且 `ok: true`。
3. **仅当用户明确要求切换供应商时**，才激活端点（或请用户在管理台「概览」点击「一键切换桌宠到 WorkBuddy」）：
   ```http
   POST http://127.0.0.1:<PORT>/api/providers/workbuddy-native/activate
   Content-Type: application/json

   {}
   ```
4. 若你顺带修改过仓库内任何文件，提交前必跑：
   ```bash
   npm run build && npm run check:pii && npm test
   ```
