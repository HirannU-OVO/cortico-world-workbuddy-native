# 端点配置、面板与激活边界

当前实现无需修改任何 Coopanion / Cortico 宿主源码，端点配置与激活边界遵循宿主原生契约。

1. **单一权威配置**：已保存的 Provider entry 是唯一配置来源，包括 `spec`、`multimodal`、`options.pool`、`options.fallbackModels`、`options.wire`、`options.region`、`options.billingBaseUrl`、`options.requestTimeoutMs` 与 `options.jobs`，由宿主 ProviderHub 统一校验并维护 `revision`。
2. **自定义数组选项校验**：由于 Cortico `config-schema` 将 `type: 'array'` 保留给二元数值坐标（`[number, number]`），`options.fallbackModels` 与 `options.pool`、`options.wire` 同样由本扩展的 `normalizeEntry` / `validateEntry` 与面板 `snapshot` 校验和透传。
3. **只读工具与快照隔离**：World 后端的 `workbuddy_status`、`workbuddy_doctor` 与只读工具只读取已保存配置与内存缓存；快照查询不扫描本地目录、不写盘、不发起上游网络请求或启动定时器。
4. **双页面写入路径**：
   - World 面板通过同源鉴权 `POST /api/providers/:name/save` 与 `expectedRevision` 保存配置（遵循乐观并发控制）；
   - Provider 设置页通过宿主 `ctx.invoke` 预览与 `ctx.setConfig` 写入连接草稿，再由宿主统一保存提交；未保存草稿不会触发原生写操作。
5. **显式激活**：两页均从 `/api/providers` 读取当前激活状态；保存配置不会隐式切换主供应商，仅在操作者显式确认后调用 `activate`。
6. **最小信息暴露**：原始 Token、OAuth `state`、本机源文件路径与请求头均不进入面板 DTO 与日志。
