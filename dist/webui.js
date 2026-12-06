// One self-contained ESM entry, shared by the World and Provider panels.
// All reads and writes retain the existing RPC / ProviderHub contracts.
let panelSequence = 0;

const STATUS = {
  running: '运行中', stopped: '已停止', ready: '可用', unreadable: '需重新导入', invalid: '已失效',
  'auth-invalid': '登录已失效', configured: '已配置', unconfigured: '未配置', available: '可领取', unavailable: '暂不可用',
  active: '生效中', inactive: '未激活', unknown: '未知', idle: '空闲', starting: '正在启动', waiting: '等待授权',
  importing: '正在导入', success: '已完成', completed: '已完成', cancelled: '已取消', error: '失败', failed: '失败',
  partial: '部分完成', pending: '待核验', claimed: '已领取', already: '已完成', skipped: '已跳过', stale: '待刷新',
  'available-reward': '可领取', 'auth_invalid': '登录已失效', invalidated: '已失效', succeeded: '已完成',
  unsupported: '不支持', known: '已读取', locked: '未解锁', expired: '已过期', queued: '排队中', done: '已完成',
  scheduled: '未开始', ended: '已结束', ok: '正常', warn: '需留意', cn: '中国大陆', global: '国际',
  normal: '正常', busy: '较忙', congested: '拥挤', 'storage-error': '存储异常', timeout: '请求超时',
  'model-busy': '模型繁忙', 'model-queue': '模型排队', 'account-rate': '账号限流', 'soft-rate': '服务限流',
  quota: '额度耗尽', 'model-unavailable': '模型不可用', 'multimodal-unsupported': '不支持图片',
  server: '服务异常', network: '网络异常',
  oauth: '网页登录', 'dsh-vault': 'DSH Vault', 'desktop-info': 'Desktop 加密缓存', transfer: 'JSON 导入',
};

const ERROR_TEXT = {
  quota: '账号积分不足，请刷新积分或调整账号池。', 'account-rate': '此账号暂时限流，请稍后再试。',
  'soft-rate': '服务暂时限流，请等待后重试。', 'model-busy': '模型繁忙，请稍后重试或选择其它模型。',
  'model-queue': '请求正在排队，请到「模型与请求」查看。', 'auth-invalid': '账号登录已失效，请重新登录或导入。',
  'gateway-auth': '服务拒绝了身份验证，请稍后核对连接状态。', 'model-unavailable': '此账号暂时无法使用该模型，请刷新模型目录。',
  'content-reject': '上游拒绝了此次内容，请调整请求。', 'account-restricted': '账号使用受到限制，请核对账号状态。',
  'channel-reject': '上游未通过渠道校验，请检查连接设置。', 'invalid-request': '上游未接受请求参数，请核对模型与请求设置。',
  server: '上游服务暂时异常，请稍后重试。', network: '连接服务失败，请检查网络后重试。', timeout: '操作超时，请先刷新状态再决定是否重试。',
  cancelled: '操作已取消。', protocol: '收到的服务数据不完整，请刷新状态；若持续失败，请查看原始错误。',
  callback: '处理返回结果时出错，请查看诊断。', storage: '本地加密数据保存失败，请运行只读诊断。',
  stopped: 'World 尚未运行，请先在宿主中启用 WorkBuddy。', configuration: '连接配置不完整，请先保存端点并核对账号池与模型。',
  'login-unavailable': '当前宿主不支持网页登录，请使用本机账号导入。',
  'queue-context-unavailable': '原请求已失效，无法继续查询排队状态。',
};

const COOLDOWN_LABELS = {
  quota: '积分/日额不足', 'account-rate': '账号限流', 'soft-rate': '服务限流', 'model-busy': '模型繁忙',
  'model-queue': '模型排队', 'model-unavailable': '模型不可用', 'auth-invalid': '登录失效',
  'account-restricted': '账号受限', server: '服务异常', network: '网络异常', timeout: '请求超时',
};

const JOB_DEFS = [
  ['readOnly', '只读后台刷新（每 5 分钟检查积分、活动与倍率）'],
  ['autoCheckin', '自动每日签到（CN 个人账号）'],
  ['growthActivity', '自动成长活跃打卡（每日一次）'],
  ['growthRedeem', '自动领取成长里程碑（7d / 14d / 28d）'],
  ['autoBenefits', '自动扫领补偿与礼包（CN 个人账号）'],
];

const CHECK_LABELS = {
  'process-mode': '进程模式', main: '宿主主进程目标', encryption: '系统加密 / 解密后端',
  mounted: 'World 运行状态', endpoint: '端点可用性', deployment: '部署激活状态',
  accounts: '本地账号就绪度', 'windows-acl': '文件访问权限 (ACL)', 'live-auth': '在线身份验证',
};

const stateText = value => STATUS[value] ?? '待核对';
const userError = message => Object.assign(new Error(message), { userMessage: message });
const atPath = (value, path) => path.split('.').reduce((at, key) => at?.[key], value);

function safeText(value) {
  return String(value ?? '').replace(/\bsk-[\w-]+/gi, '[已隐藏]')
    .replace(/\bBearer\s+[^\s"',;]+/gi, '[已隐藏]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|password|cookie|secret|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[已隐藏]')
    .slice(0, 24000);
}

function safeJson(value) {
  return safeText(JSON.stringify(value, (key, item) => /token|cookie|secret|password|authorization|apiKey/i.test(key) ? '[已隐藏]' : item, 2) ?? '暂无数据');
}

function errorText(error) {
  if (error?.userMessage) return error.userMessage;
  if (error?.status === 409) return '配置已被另一处修改。请读取最新版本，核对候选后再保存。';
  if (error?.status === 404) return '此端点尚未保存，请先创建并保存连接。';
  return ERROR_TEXT[error?.kind] ?? '操作未完成，请刷新状态后重试；若持续失败，可展开原始错误查看。';
}

function assertResult(value) {
  if (value?.ok === false || value?.error) {
    const issue = value.error;
    throw Object.assign(new Error(typeof issue === 'string' ? issue : issue?.message ?? '操作失败'),
      { kind: issue?.kind, cacheRetained: value.cacheRetained, result: value });
  }
  return value;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0 秒';
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return sec + ' 秒';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + ' 分 ' + (sec % 60 ? (sec % 60) + ' 秒' : '');
  const hours = Math.floor(min / 60);
  if (hours < 48) return hours + ' 小时 ' + (min % 60) + ' 分';
  return Math.floor(hours / 24) + ' 天 ' + (hours % 24) + ' 小时';
}

function formatExpiry(ms, now = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return '未记录';
  const stamp = new Date(ms).toLocaleString('zh-CN', { hour12: false });
  if (ms <= now) return stamp + '（已过期）';
  if (ms - now <= 3_600_000) return stamp + '（' + formatDuration(ms - now) + '后过期）';
  return stamp;
}

function formatCredits(value, { locale = false, fallback = '未知' } = {}) {
  const num = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(num)) return fallback;
  const rounded = Math.round((num + Number.EPSILON) * 100) / 100;
  return locale ? rounded.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : String(rounded);
}

// ============================================================================
// Pure-JS Offline QR Code Generator (ISO/IEC 18004, Versions 1..14, ECC Level L)
// Zero network calls, renders crisp inline <svg>.
// ============================================================================
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
})();

const QR_VERSIONS = [
  null,
  [26, 7, 1, 19, 0, 0, []],
  [44, 10, 1, 34, 0, 0, [6, 18]],
  [70, 15, 1, 55, 0, 0, [6, 22]],
  [100, 20, 1, 80, 0, 0, [6, 26]],
  [134, 26, 1, 108, 0, 0, [6, 30]],
  [172, 18, 2, 68, 0, 0, [6, 34]],
  [196, 20, 2, 78, 0, 0, [6, 22, 38]],
  [242, 24, 2, 97, 0, 0, [6, 24, 42]],
  [292, 30, 2, 116, 0, 0, [6, 26, 46]],
  [346, 18, 2, 68, 2, 69, [6, 28, 50]],
  [404, 20, 4, 81, 0, 0, [6, 30, 54]],
  [466, 24, 2, 92, 2, 93, [6, 32, 58]],
  [532, 26, 4, 107, 0, 0, [6, 34, 62]],
  [581, 30, 3, 115, 1, 116, [6, 26, 46, 66]],
];

function qrGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = QR_GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= poly[j] === 0 ? 0 : QR_GF_EXP[(QR_GF_LOG[poly[j]] + QR_GF_LOG[factor]) % 255];
    }
    poly = next;
  }
  return poly;
}

function qrRsEncode(data, ecLen) {
  const gen = qrGeneratorPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef === 0) continue;
    const logCoef = QR_GF_LOG[coef];
    for (let j = 0; j < gen.length; j++) {
      if (gen[j] !== 0) res[i + j] ^= QR_GF_EXP[(logCoef + QR_GF_LOG[gen[j]]) % 255];
    }
  }
  return res.slice(data.length);
}

function qrBchFormat(mask) {
  let data = ((0b01 << 3) | mask) << 10; // ECC L = 01
  let rem = data;
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  }
  return (data | rem) ^ 0x5412;
}

function qrBchVersion(version) {
  let data = version << 12;
  let rem = data;
  for (let i = 17; i >= 12; i--) {
    if (rem & (1 << i)) rem ^= 0x1f25 << (i - 12);
  }
  return data | rem;
}

function encodeQrMatrix(text) {
  const bytes = typeof TextEncoder !== 'undefined'
    ? new TextEncoder().encode(String(text ?? ''))
    : Uint8Array.from(String(text ?? ''), c => c.charCodeAt(0) & 0xff);
  let version = 1;
  for (; version < QR_VERSIONS.length; version++) {
    const spec = QR_VERSIONS[version];
    const dataBytes = spec[2] * spec[3] + spec[4] * spec[5];
    const headerBits = 4 + (version >= 10 ? 16 : 8);
    if (headerBits + bytes.length * 8 <= dataBytes * 8) break;
  }
  if (version >= QR_VERSIONS.length) return null;

  const [, ecLen, g1Blocks, g1Data, g2Blocks, g2Data, align] = QR_VERSIONS[version];
  const totalData = g1Blocks * g1Data + g2Blocks * g2Data;
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  pushBits(0b0100, 4);
  pushBits(bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);
  for (let i = 0; i < 4 && bits.length < totalData * 8; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  for (let i = 0; codewords.length < totalData; i++) codewords.push(i % 2 === 0 ? 0xec : 0x11);

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < g1Blocks + g2Blocks; b++) {
    const len = b < g1Blocks ? g1Data : g2Data;
    const slice = Uint8Array.from(codewords.slice(offset, offset + len));
    offset += len;
    dataBlocks.push(slice);
    ecBlocks.push(qrRsEncode(slice, ecLen));
  }
  const stream = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i++) for (const block of dataBlocks) if (i < block.length) stream.push(block[i]);
  for (let i = 0; i < ecLen; i++) for (const block of ecBlocks) stream.push(block[i]);

  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Int8Array(size));
  const fixed = Array.from({ length: size }, () => new Uint8Array(size));
  const setFixed = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) { grid[r][c] = v ? 1 : 0; fixed[r][c] = 1; }
  };
  const finder = (row, col) => {
    for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
      const r = row + dr, c = col + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const on = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
        (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      setFixed(r, c, on ? 1 : 0);
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) {
    setFixed(6, i, i % 2 === 0 ? 1 : 0);
    setFixed(i, 6, i % 2 === 0 ? 1 : 0);
  }
  for (const ar of align) for (const ac of align) {
    if (fixed[ar][ac]) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      setFixed(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0) ? 1 : 0);
    }
  }
  setFixed(size - 8, 8, 1);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { setFixed(8, i, 0); setFixed(i, 8, 0); }
    if (i < 8) { setFixed(8, size - 1 - i, 0); setFixed(size - 1 - i, 8, 0); }
  }
  if (version >= 7) {
    const vBits = qrBchVersion(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >> i) & 1;
      const r = Math.floor(i / 3), c = size - 11 + (i % 3);
      setFixed(r, c, bit);
      setFixed(c, r, bit);
    }
  }

  let bitIdx = 0;
  let up = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const row = up ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (fixed[row][c]) continue;
        const byte = stream[bitIdx >> 3] ?? 0;
        const bit = (byte >> (7 - (bitIdx & 7))) & 1;
        grid[row][c] = bit;
        bitIdx++;
      }
    }
    up = !up;
  }

  const maskFn = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];
  const applyMask = (mask) => {
    const out = grid.map(row => Int8Array.from(row));
    const fn = maskFn[mask];
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
      if (!fixed[r][c] && fn(r, c)) out[r][c] ^= 1;
    }
    const fmt = qrBchFormat(mask);
    for (let i = 0; i < 15; i++) {
      const bit = (fmt >> i) & 1;
      if (i < 6) out[8][i] = bit;
      else if (i < 8) out[8][i + 1] = bit;
      else out[14 - i][8] = bit;
      if (i < 8) out[size - 1 - i][8] = bit;
      else out[8][size - 15 + i] = bit;
    }
    return out;
  };
  const penalty = (mat) => {
    let score = 0, dark = 0;
    for (let r = 0; r < size; r++) {
      let runRow = 1, runCol = 1;
      for (let c = 0; c < size; c++) {
        dark += mat[r][c];
        if (c > 0) {
          if (mat[r][c] === mat[r][c - 1]) runRow++;
          else { if (runRow >= 5) score += 3 + (runRow - 5); runRow = 1; }
          if (mat[c][r] === mat[c - 1][r]) runCol++;
          else { if (runCol >= 5) score += 3 + (runCol - 5); runCol = 1; }
        }
        if (r > 0 && c > 0 && mat[r][c] === mat[r - 1][c] && mat[r][c] === mat[r][c - 1] && mat[r][c] === mat[r - 1][c - 1]) score += 3;
      }
      if (runRow >= 5) score += 3 + (runRow - 5);
      if (runCol >= 5) score += 3 + (runCol - 5);
    }
    const pct = Math.abs(Math.floor((dark * 100) / (size * size) - 50) / 5);
    return score + Math.floor(pct) * 10;
  };

  let best = null, bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const candidate = applyMask(m);
    const score = penalty(candidate);
    if (score < bestScore) { bestScore = score; best = candidate; }
  }
  return best;
}

function renderQrSvg(h, text, px = 184) {
  const matrix = encodeQrMatrix(text);
  const svgEl = (tag, attrs) => {
    const node = typeof document !== 'undefined' && typeof document.createElementNS === 'function'
      ? document.createElementNS('http://www.w3.org/2000/svg', tag)
      : h(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };
  if (!matrix) return h('p', 'wb-muted', '链接过长，请使用下方浏览器链接打开登录');
  const n = matrix.length, pad = 2, dim = n + pad * 2;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (matrix[r][c]) d += `M${c + pad} ${r + pad}h1v1h-1z`;
  }
  const svg = svgEl('svg', {
    viewBox: `0 0 ${dim} ${dim}`, width: px, height: px,
    role: 'img', 'aria-label': 'WorkBuddy 网页登录二维码', 'shape-rendering': 'crispEdges',
  });
  svg.classList?.add?.('wb-qr-svg');
  svg.append(
    svgEl('rect', { x: 0, y: 0, width: dim, height: dim, fill: '#ffffff', rx: 2 }),
    svgEl('path', { d, fill: '#111827' }),
  );
  return svg;
}

// ============================================================================
// Panel Implementation
// ============================================================================
const panel = {
  mount(ctx) {
    const { ui, root, signal } = ctx;
    const h = (tag, cls, text) => ui.h(tag, cls, text);
    const prefix = 'wb-' + (++panelSequence) + '-';
    const providerPage = ctx.pageId === 'llm:workbuddy-native';
    let endpoint = ctx.scope.instance || 'workbuddy-native';
    let snapshot = null, detail = null, deployment = null, extensionsInfo = null, base = null, dirty = false, conflict = false;
    let pendingDraft = false, submittedDraft = null, refreshing = false, timer = null, refreshTask = null;
    let lastSync = null, fieldSignature = '', poolSignature = '';
    let scanCandidates = [];
    let fallbackModels = [];
    let loginModalOpen = false, transferModalOpen = false, transferPreviewData = null, transferExportText = '';
    const touched = new Set(), pendingActions = new Set(), actionButtons = new Map(), fields = new Map(), fieldKinds = new Map(), modelPickButtons = new Map();
    const fallbackRowButtons = [], fallbackChainButtons = [];
    const localEvents = [], views = new Map(), listViews = [];
    let loadState = 'loading';
    let controlNumber = 0;

    const app = h('div', 'wb-app');
    const hero = h('header', 'wb-hero');
    const brand = h('div', 'wb-brand', 'W'); brand.setAttribute('aria-hidden', 'true');
    const heroCopy = h('div', 'wb-hero-copy');
    const title = h('p', 'wb-native-state', '正在读取本地状态…');
    const healthBadge = h('span', 'wb-badge is-loading', '读取中');
    const syncText = h('p', 'wb-muted', '首次加载中');
    heroCopy.append(h('p', 'wb-eyebrow', providerPage ? '供应商连接 · WorkBuddy' : 'WORLD · WorkBuddy'), h('h1', null, 'WorkBuddy 管理台'), title);
    const heroTools = h('div', 'wb-hero-tools');
    hero.append(brand, heroCopy, heroTools);

    const feedback = h('div', 'wb-feedback');
    const note = ui.msgline('正在读取本地状态…'); note.setAttribute('role', 'status'); note.setAttribute('aria-live', 'polite');
    const errorDetails = h('details', 'wb-raw wb-error-details'); errorDetails.hidden = true;
    const rawError = h('pre', 'wb-raw-text'); errorDetails.append(h('summary', null, '原始错误（已隐藏敏感内容）'), rawError);
    feedback.append(note, errorDetails);

    const nav = h('div', 'wb-nav'); nav.setAttribute('role', 'tablist'); nav.setAttribute('aria-label', '管理台分区');
    const pages = h('div', 'wb-pages');
    const pageDefs = [
      ['overview', '概览', '查看 Coopanion 主供应商状态、账号池总积分、72 小时过期预警与今日任务进度。'],
      ['accounts', '账号池', '管理本地账号、网页扫码登录、一键导入本机缓存、JSON 转移及冷却状态。'],
      ['models', '模型与请求', '浏览模型目录、限免/免费/倍率标签、拥挤度、请求预设与排队状态。'],
      ['tasks', '签到与任务', '配置后台自动任务开关，查看并批量执行全池签到、活跃打卡与福利领取。'],
      ['diagnostics', '日志与诊断', '查看故障转移审计、只读健康诊断、本面板操作记录与原始运行快照。'],
    ];

    function button(label, onClick, variant = '') {
      const node = ui.button(label, { onClick, ...(variant === 'primary' ? { variant } : {}) });
      node.classList.add('wb-button'); if (variant) node.classList.add('is-' + variant);
      node.setAttribute('type', 'button'); return node;
    }

    for (const [id, label, description] of pageDefs) {
      const tab = button(label, () => showPage(id));
      tab.classList.add('wb-nav-button'); tab.setAttribute('role', 'tab'); tab.setAttribute('id', prefix + 'tab-' + id);
      tab.setAttribute('aria-controls', prefix + id);
      const section = h('section', 'wb-page'); section.setAttribute('role', 'tabpanel'); section.setAttribute('id', prefix + id);
      section.setAttribute('aria-labelledby', prefix + 'tab-' + id); section.setAttribute('tabindex', '0');
      const heading = h('div', 'wb-section-heading'); heading.append(h('h2', null, label), h('p', 'wb-muted', description));
      section.append(heading); views.set(id, { section, tab }); nav.append(tab); pages.append(section);
      tab.addEventListener('keydown', event => {
        const index = pageDefs.findIndex(row => row[0] === id);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? pageDefs.length - 1 :
          event.key === 'ArrowRight' ? (index + 1) % pageDefs.length : event.key === 'ArrowLeft' ? (index + pageDefs.length - 1) % pageDefs.length : null;
        if (next === null) return;
        event.preventDefault(); showPage(pageDefs[next][0]); views.get(pageDefs[next][0]).tab.focus?.();
      }, { signal });
    }

    function showPage(id) {
      for (const [key, view] of views) {
        view.section.hidden = key !== id;
        view.tab.setAttribute('aria-selected', String(key === id)); view.tab.setAttribute('tabindex', key === id ? '0' : '-1');
      }
      targetStrip.hidden = !['accounts', 'models', 'tasks'].includes(id);
    }

    function card(page, label, description, cls = '') {
      const node = h('section', 'wb-card ' + cls);
      node.append(h('h3', null, label), h('p', 'wb-card-description', description));
      (typeof page === 'string' ? views.get(page).section : page).append(node); return node;
    }
    function actions(parent) { const node = h('div', 'wb-actions'); parent.append(node); return node; }
    function labelControl(parent, label, node, hint = '') {
      const id = prefix + 'control-' + (++controlNumber);
      node.setAttribute('id', id);
      const wrap = h('div', 'wb-field'), caption = h('label', 'wb-field-label', label); caption.setAttribute('for', id);
      wrap.append(caption, node);
      if (hint) { const help = h('p', 'wb-field-help', hint); help.setAttribute('id', id + '-help'); node.setAttribute('aria-describedby', id + '-help'); wrap.append(help); }
      parent.append(wrap); return node;
    }
    function input(label, type = 'text') {
      const node = h('input', 'wb-input'); node.type = type; node.setAttribute('aria-label', label); return node;
    }
    function select(label, choices = []) {
      const node = h('select', 'wb-input'); node.setAttribute('aria-label', label);
      for (const [value, text] of choices) { const option = h('option', null, text); option.value = value; node.append(option); }
      return node;
    }
    function textarea(label, placeholder = '') {
      const node = h('textarea', 'wb-input wb-textarea');
      node.setAttribute('aria-label', label);
      node.setAttribute('rows', '6');
      if (placeholder) node.placeholder = placeholder;
      return node;
    }
    function raw(parent, label, value) {
      const node = h('details', 'wb-raw'), pre = h('pre', 'wb-raw-text');
      node.append(h('summary', null, label), pre); parent.append(node); if (value !== undefined) pre.textContent = safeJson(value); return pre;
    }
    function statusBadge(value, customLabel) {
      const bad = ['error', 'failed', 'invalid', 'unreadable', 'auth-invalid', 'congested', 'unavailable', 'storage-error'].includes(value);
      const good = ['ready', 'running', 'available', 'active', 'claimed', 'already', 'ok', 'completed', 'idle', 'normal', 'succeeded'].includes(value);
      return h('span', 'wb-badge ' + (bad ? 'is-bad' : good ? 'is-ok' : 'is-warn'), customLabel ?? stateText(value));
    }
    const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚未读取';
    const aliasFor = id => snapshot?.accounts?.find(row => row.id === id)?.alias ?? (id ? '已移除账号' : '未选择');
    function empty(parent, titleText, description, loading = false) {
      const node = h('div', 'wb-empty' + (loading ? ' is-loading' : loadState === 'error' ? ' is-error' : ''));
      node.append(h('strong', null, titleText), h('p', 'wb-muted', description)); parent.append(node);
    }

    // Repaint only changed lists; polling must not discard keyboard focus or an edited form.
    function paged(parent, headers, blankTitle, blankHelp, renderRow, searchLabel, pageSize = 8) {
      const wrap = h('div', 'wb-list'), content = h('div', 'wb-table-scroll'), pager = h('div', 'wb-pagination');
      content.setAttribute('tabindex', '0'); content.setAttribute('role', 'region'); content.setAttribute('aria-label', blankTitle + '列表');
      let rows = [], page = 0, previousSignature = '', query = '';
      const search = searchLabel ? input(searchLabel, 'search') : null;
      if (search) { search.placeholder = '输入名称或 ID 筛选'; labelControl(wrap, searchLabel, search); search.addEventListener('input', () => { query = search.value.trim().toLowerCase(); page = 0; paint(); }, { signal }); }
      const prev = button('上一页', () => { page--; paint(); }), next = button('下一页', () => { page++; paint(); });
      const count = h('span', 'wb-muted'); count.setAttribute('role', 'status'); count.setAttribute('aria-live', 'polite');
      prev.setAttribute('aria-label', blankTitle + '：上一页'); next.setAttribute('aria-label', blankTitle + '：下一页');
      pager.append(prev, count, next); wrap.append(content, pager); parent.append(wrap);
      function paint(keepFocus = false) {
        const active = root.getRootNode?.().activeElement ?? root.ownerDocument?.activeElement;
        if (keepFocus && active && content.contains?.(active)) return false;
        const filtered = query ? rows.filter(row => safeJson(row).toLowerCase().includes(query)) : rows;
        const total = Math.max(1, Math.ceil(filtered.length / pageSize)); page = Math.max(0, Math.min(page, total - 1));
        content.replaceChildren();
        if (!filtered.length) empty(content, query ? '没有匹配结果' : loadState === 'loading' ? '正在读取…' : loadState === 'error' ? '状态读取失败' : blankTitle,
          query ? '试试其它名称，或清空筛选。' : loadState === 'error' ? '点击右上角「刷新状态」重试。' : loadState === 'loading' ? '请稍候，正在读取本地状态。' : blankHelp, loadState === 'loading');
        else {
          const table = h('table', 'wb-table'); table.setAttribute('aria-label', blankTitle);
          const head = h('thead'), tr = h('tr'), body = h('tbody');
          for (const titleText of headers) { const cell = h('th', null, titleText); cell.setAttribute('scope', 'col'); tr.append(cell); }
          head.append(tr);
          for (const row of filtered.slice(page * pageSize, page * pageSize + pageSize)) {
            const tr = h('tr');
            for (const value of renderRow(row)) {
              const td = h('td');
              if (typeof value === 'string') td.textContent = value; else td.append(value);
              tr.append(td);
            }
            body.append(tr);
          }
          table.append(head, body); content.append(table);
        }
        prev.disabled = page === 0; next.disabled = page >= total - 1; pager.hidden = filtered.length <= pageSize;
        count.textContent = '第 ' + (page + 1) + ' / ' + total + ' 页 · 共 ' + filtered.length + ' 条'; return true;
      }
      paint();
      const view = { update(value, force = false, sig = null) { rows = value ?? []; const signature = sig ?? JSON.stringify(rows); if (!force && signature === previousSignature) return; if (paint(!force)) previousSignature = signature; }, paint };
      listViews.push(view); return view;
    }

    const targetStrip = h('aside', 'wb-target');
    const accountTarget = select('当前本地账号');
    labelControl(targetStrip, '当前操作账号', accountTarget, '刷新目录、积分、倍率与单账号操作都作用于此账号。请求用号由已保存的账号池决定。');
    accountTarget.addEventListener('change', () => { renderTarget(); updateActions(); }, { signal });

    // ========================================================================
    // Tab 1 — 概览 (overview)
    // ========================================================================
    const overview = views.get('overview').section, metrics = h('div', 'wb-metrics'); overview.append(metrics);
    const metricValues = new Map();
    for (const label of ['World 状态', '连接可用性', '可用本地账号', '已保存模型']) {
      const tile = h('div', 'wb-metric'), value = h('strong', null, '读取中'); tile.append(h('span', 'wb-muted', label), value); metrics.append(tile); metricValues.set(label, value);
    }

    const poolSummaryCard = card('overview', '账号池汇总与今日进度', '汇总全池积分、72 小时到期/重置预警、当前主用账号与今日任务完成进度。');
    const poolSummaryGrid = h('div', 'wb-activity-grid wb-summary-grid'); poolSummaryCard.append(poolSummaryGrid);
    const summaryBoxes = new Map();
    for (const [key, label] of [
      ['credits', '全池剩余积分'],
      ['atRisk', '72h 到期 / 重置预警'],
      ['incumbent', '当前主用账号'],
      ['daily', '今日签到与成长进度'],
      ['attempts', '最近请求与故障转移'],
    ]) {
      const box = h('div', 'wb-activity'), val = h('strong', null, '读取中'), sub = h('small', 'wb-muted', '');
      box.append(h('span', 'wb-muted', label), val, sub);
      poolSummaryGrid.append(box);
      summaryBoxes.set(key, { box, val, sub });
    }

    const warnings = card('overview', '需要关注', '以下状态需要核对，可到「日志与诊断」查看细节。', 'wb-warning-card');
    const warningList = h('ul', 'wb-warning-list'); warnings.append(warningList); warnings.hidden = true;
    actions(warnings).append(button('查看日志与诊断', () => showPage('diagnostics')));

    const companionCard = card('overview', '配套扩展状态', '检查 World 与 Provider 双包是否齐备与版本一致。');
    const companionMessage = h('p', 'wb-next-message'); companionCard.append(companionMessage);
    const companionActions = actions(companionCard); companionCard.hidden = true;
    function companionTarget() {
      const list = extensionsInfo?.extensions;
      if (!Array.isArray(list)) return null;
      const selfPkg = providerPage ? 'cortico-provider-workbuddy-native' : 'cortico-world-workbuddy-native';
      const companionPkg = providerPage ? 'cortico-world-workbuddy-native' : 'cortico-provider-workbuddy-native';
      const selfExt = list.find(row => row.name === selfPkg) ?? null;
      const compExt = list.find(row => row.name === companionPkg && row.state !== 'removed') ?? null;
      const selfVer = (typeof selfExt?.installedVersion === 'string' && selfExt.installedVersion) || (typeof selfExt?.version === 'string' && selfExt.version) || '';
      const compVer = (typeof compExt?.installedVersion === 'string' && compExt.installedVersion) || (typeof compExt?.version === 'string' && compExt.version) || '';
      const missing = !compExt;
      const pendingRestart = Boolean(compExt && (compExt.state === 'pending-restart' || !compExt.loaded));
      const mismatch = Boolean(compExt && !pendingRestart && selfVer && compVer && compVer !== selfVer);
      return { selfPkg, companionPkg, selfExt, compExt, selfVer, compVer, missing, pendingRestart, mismatch };
    }
    const installCompanionBtn = button('一键补装配套扩展', () => run(installCompanionBtn, 'install-companion', '一键补装配套扩展', async () => {
      const state = companionTarget();
      if (!state) return;
      const versionSpec = /^[0-9A-Za-z.+-]{1,64}$/.test(state.selfVer) ? state.selfVer : '';
      const targetLabel = state.companionPkg + (versionSpec ? '@' + versionSpec : '');
      const actionWord = state.mismatch ? '同步版本' : '补装';
      if (!await ui.confirm({
        title: actionWord + '配套 WorkBuddy 扩展',
        body: '将通过宿主扩展管理器安装「' + targetLabel + '」。安装完成后需要重启 Coopanion 才会加载生效（不会覆盖现有账号与模型配置）。',
      })) return;
      await json('/api/extensions/install', { name: state.companionPkg, ...(versionSpec ? { version: versionSpec } : {}) });
      report('已安装配套扩展「' + targetLabel + '」，请重启 Coopanion 使其加载生效。');
      record('安装配套扩展', targetLabel);
      await refresh(true);
    }), 'primary');
    companionActions.append(installCompanionBtn);

    const nextStep = card('overview', '下一步', '根据当前连接状态，完成必要的配置。'), nextMessage = h('p', 'wb-next-message');
    nextStep.append(nextMessage); const nextActions = actions(nextStep);
    nextActions.append(button('管理账号池', () => showPage('accounts')), button('选择模型', () => showPage('models')), button('签到与任务', () => showPage('tasks')));

    const deploymentCard = card('overview', 'Coopanion 供应商状态', '查看当前主供应商激活状态，支持一键创建 WorkBuddy 端点与热切换到 WorkBuddy。');
    const endpointState = h('p', 'wb-native-endpoint'); deploymentCard.append(endpointState);
    const deploymentActions = actions(deploymentCard);

    const lastSuccess = card('overview', '最近一次成功请求', '仅反映当前进程观察到的成功记录；进程重启后会清空。');
    const successText = h('p', 'wb-muted'); lastSuccess.append(successText);
    const evidence = raw(lastSuccess, '查看模型与账号证据');

    // ========================================================================
    // Tab 2 — 账号池 (accounts)
    // ========================================================================
    const poolCard = card('accounts', '账号池路由与成员管理', '勾选参与请求的账号，查看 Token 过期时间、冷却倒计时、72h 风险并执行单账号探测或领奖。');
    const poolSettings = h('div', 'wb-form-grid'); poolCard.append(poolSettings);
    const policyDefaults = { quota: 'auto', accountRate: 'auto', softRate: 'stop', authInvalid: 'stop', modelUnavailable: 'stop', modelBusy: 'stop' };
    function field(parent, path, label, type = 'text', values, hint = '', ariaLabel = label) {
      const node = values ? select(ariaLabel, values) : input(ariaLabel, type);
      fieldKinds.set(path, values ? 'select' : type);
      labelControl(parent, label, node, hint); fields.set(path, node);
      node.addEventListener(values || type === 'checkbox' ? 'change' : 'input', () => changed(path), { signal }); return node;
    }
    field(poolSettings, 'options.pool.mode', '选号模式', 'text', [['auto', '自动 · 按 72h 风险与优先级选可用账号'], ['manual', '手动 · 指定一个账号']]);
    const manualChoice = select('手选账号'); labelControl(poolSettings, '手动模式使用的账号', manualChoice, '保存后影响后续请求；请选择已勾选的池成员。');
    manualChoice.addEventListener('change', () => changed('options.pool'), { signal });

    const memberControls = new Map();
    const rowActionButtons = new Set();

    function reorderPriority(accountId, delta) {
      const rows = [...(snapshot?.accounts ?? [])];
      const sorted = rows.slice().sort((a, b) => Number(memberControls.get(a.id)?.priority.value ?? 0) - Number(memberControls.get(b.id)?.priority.value ?? 0));
      const idx = sorted.findIndex(r => r.id === accountId);
      const targetIdx = idx + delta;
      if (idx < 0 || targetIdx < 0 || targetIdx >= sorted.length) return;
      const curCtrl = memberControls.get(sorted[idx].id);
      const dstCtrl = memberControls.get(sorted[targetIdx].id);
      if (!curCtrl || !dstCtrl) return;
      const tmp = curCtrl.priority.value;
      curCtrl.priority.value = dstCtrl.priority.value === tmp ? String(Number(tmp) + delta) : dstCtrl.priority.value;
      dstCtrl.priority.value = tmp;
      changed('options.pool');
    }

    const memberTable = paged(poolCard, ['账号与来源', '状态 / Token / 冷却', '积分与 72h 风险', '账号池与优先级', '单账号操作'], '还没有本地账号', '在下方扫码登录、一键导入本机缓存或 JSON 导入。', row => {
      const controls = memberControls.get(row.id) ?? { enabledWrap: h('span'), priorityWrap: h('span') };
      const identity = h('div', 'wb-identity');
      const badges = h('div', 'wb-inline-badges');
      badges.append(h('span', 'wb-badge', stateText(row.region)));
      if (row.source) badges.append(h('span', 'wb-badge', stateText(row.source)));
      if (row.enterpriseId) badges.append(h('span', 'wb-badge is-warn', '企业'));
      identity.append(h('strong', null, safeText(row.alias)), badges);
      if (row.nickname && row.nickname !== row.alias) identity.append(h('small', 'wb-muted', '昵称：' + safeText(row.nickname)));

      const statusCol = h('div', 'wb-stack');
      statusCol.append(statusBadge(row.state));
      statusCol.append(h('small', 'wb-muted', 'Token 过期：' + formatExpiry(row.expiresAtMs)));
      const now = Date.now();
      const activeCooldowns = (snapshot?.cooldowns ?? []).filter(cd => cd.accountId === row.id && (cd.blocked || (cd.retryAt && cd.retryAt > now)));
      for (const cd of activeCooldowns) {
        const cdBox = h('div', 'wb-cooldown-item');
        const cdLabel = (COOLDOWN_LABELS[cd.kind] ?? cd.kind) + (cd.modelId && cd.modelId !== '*' ? ' (' + safeText(cd.modelId) + ')' : '');
        const remain = cd.blocked ? '需处理/阻断' : '剩余 ' + formatDuration(cd.retryAt - now);
        cdBox.append(h('span', 'wb-badge is-bad', cdLabel + ' · ' + remain));
        const clearBtn = button('清除冷却', () => run(clearBtn, 'cooldown.clear:' + row.id, '清除冷却', async () => {
          assertResult(await call('cooldown.clear', [{ accountId: row.id }]));
          await refresh(true);
          report('已清除「' + row.alias + '」的冷却状态。');
          record('清除冷却', row.alias);
        }));
        clearBtn.classList.add('wb-btn-xs');
        rowActionButtons.add(clearBtn);
        cdBox.append(clearBtn);
        statusCol.append(cdBox);
      }

      const creditCol = h('div', 'wb-stack');
      const cr = row.credits ?? {};
      creditCol.append(h('strong', null, '积分 ' + formatCredits(cr.total)));
      const riskTotal = (cr.expiringSoon ?? 0) + (cr.resettingSoon ?? 0);
      if (riskTotal > 0) {
        const dl = Math.min(cr.nearestExpiryMs ?? Infinity, cr.nearestResetMs ?? Infinity);
        creditCol.append(h('span', 'wb-badge is-warn', '72h 风险：' + formatCredits(riskTotal) + (Number.isFinite(dl) ? '（' + formatDuration(dl - now) + '后）' : '')));
      }
      if (cr.partial || cr.stale) creditCol.append(h('small', 'wb-muted', cr.stale ? '待刷新' : '部分积分'));

      const poolCol = h('div', 'wb-stack');
      const orderRow = h('div', 'wb-inline-actions');
      const upBtn = button('上移', () => reorderPriority(row.id, -1));
      const downBtn = button('下移', () => reorderPriority(row.id, 1));
      upBtn.classList.add('wb-btn-xs'); downBtn.classList.add('wb-btn-xs');
      orderRow.append(upBtn, downBtn);
      poolCol.append(controls.enabledWrap, controls.priorityWrap, orderRow);

      const opsCol = h('div', 'wb-inline-actions');
      const probeBtn = button('探测', () => run(probeBtn, 'probe:' + row.id, '探测', async () => {
        const res = await call('account.probe', [{ accountId: row.id, modelId: model.value.trim() || detail?.entry?.spec?.model }]);
        await refresh(true);
        const msg = res?.ok ? '探测通过（' + (res.elapsedMs ?? 0) + 'ms）' : '探测失败：' + (ERROR_TEXT[res?.kind] ?? res?.message ?? res?.kind ?? '未知');
        report(row.alias + '：' + msg, !res?.ok);
        record('单号探测', row.alias + ' · ' + msg);
      }));
      const checkinBtn = button('签到', () => run(checkinBtn, 'checkin:' + row.id, '签到', async () => {
        const res = assertResult(await call('benefits.claim', [row.id, 'checkin']));
        await refresh(true);
        const st = res?.results?.[0]?.status ?? res?.status ?? 'done';
        report('「' + row.alias + '」签到：' + stateText(st));
        record('单号签到', row.alias + ' · ' + stateText(st));
      }));
      const growthBtn = button('领成长', () => run(growthBtn, 'growth:' + row.id, '领成长', async () => {
        const res = assertResult(await call('benefits.claim', [row.id, 'growth']));
        await refresh(true);
        report('「' + row.alias + '」成长领奖：' + (res?.reason ?? stateText(res?.status ?? 'done')));
        record('单号领成长', row.alias);
      }));
      const compBtn = button('领福利', () => run(compBtn, 'benefit:' + row.id, '领福利', async () => {
        const kind = benefitChoice.value || 'compensation';
        const res = assertResult(await call('benefits.claim', [row.id, kind]));
        await refresh(true);
        report('「' + row.alias + '」' + (kind === 'gift' ? '赠礼' : '补偿') + '：' + (res?.reason ?? stateText(res?.results?.[0]?.status ?? res?.status ?? 'done')));
        record('单号领福利', row.alias + ' · ' + kind);
      }));
      const renameBtn = button('改名', () => run(renameBtn, 'rename:' + row.id, '改名', async () => {
        const nextAlias = chosenAlias(true);
        assertResult(await call('account.rename', [{ accountId: row.id, alias: nextAlias }]));
        await refresh(true);
        report('已重命名为「' + nextAlias + '」。');
        record('重命名账号', row.id + ' -> ' + nextAlias);
      }));
      const delBtn = button('删号', () => removeLocalAccount(false, delBtn, '删号', row.id), 'danger');
      for (const b of [probeBtn, checkinBtn, growthBtn, compBtn, renameBtn, delBtn]) {
        b.classList.add('wb-btn-xs');
        rowActionButtons.add(b);
      }
      if (providerPage) delBtn.hidden = true;
      opsCol.append(probeBtn, checkinBtn, growthBtn, compBtn, renameBtn, delBtn);

      return [identity, statusCol, creditCol, poolCol, opsCol];
    }, '筛选本地账号');

    const accountRead = actions(poolCard);
    const creditText = h('p', 'wb-muted'); poolCard.append(creditText);
    const failureDetails = h('details', 'wb-advanced'); failureDetails.append(h('summary', null, '高级：手动模式遇到失败时怎么做'));
    const failureGrid = h('div', 'wb-form-grid'); failureDetails.append(h('p', 'wb-muted', '仅用于手动选号。模型繁忙时只允许停止或有限等待。'), failureGrid); poolCard.append(failureDetails);
    for (const [key, label] of Object.entries({ quota: '额度不足', accountRate: '账号限额', softRate: '未知范围限流', authInvalid: '认证失效', modelUnavailable: '模型不可用', modelBusy: '模型忙（只支持停止/有限等待）' }))
      field(failureGrid, 'options.pool.manualFailure.' + key, label, 'text', key === 'modelBusy' ? [['stop', '停止并提示'], ['wait', '有限等待']] : [['stop', '停止并提示'], ['auto', '切换可用账号']], '', '手动失败策略：' + label);

    const addCard = card('accounts', '添加与管理本地账号', '支持网页扫码登录（离线本地二维码 + 浏览器直开）、本机一键扫描导入、凭证同步与 JSON 导入导出。');
    const capabilities = h('p', 'wb-native-capabilities wb-hint'), loginState = h('p', 'wb-muted'); addCard.append(capabilities, loginState);
    const alias = input('本地账号别名'); alias.placeholder = '例如：日常使用'; alias.setAttribute('maxlength', '80');
    labelControl(addCard, '本地账号别名（可选）', alias, '登录、单条导入和重命名共用此名称；最多 80 个字符。');
    const loginActions = actions(addCard);
    const importChoice = select('导入来源候选', [['', '先查找，再选择一个来源']]);
    labelControl(addCard, '本机账号来源', importChoice, '只有显式选择的来源会被导入，不会自动跨地域选择。');
    importChoice.addEventListener('change', updateActions, { signal });
    const importActions = actions(addCard);
    const importPreviewBox = h('div', 'wb-import-preview'); importPreviewBox.hidden = true; addCard.append(importPreviewBox);
    const renameActions = actions(addCard);

    const dangerCard = h('details', 'wb-card wb-danger-zone');
    dangerCard.append(h('summary', null, '退出与修复本地账号'), h('p', 'wb-muted', providerPage ? '请先保存连接草稿，再到 World 面板执行本地退出与修复。' : '退出会解除此端点的账号池引用并取消相关在途请求；确认后删除本地账号。'));
    views.get('accounts').section.append(dangerCard); const dangerActions = actions(dangerCard);
    const poolRaw = raw(poolCard, '查看账号积分与已保存账号池明细');

    // ========================================================================
    // Tab 3 — 模型与请求 (models)
    // ========================================================================
    const modelCard = card('models', '模型目录与价格倍率', '目录来自当前操作账号。清晰标示限时免费、免费与折后倍率，支持刷新拥挤度、切换主模型与加入自动降级备选。');
    const model = input('上游模型 ID'); model.placeholder = '选择目录中的模型，或填入已核实的模型 ID';
    const known = select('本账号模型目录', [['', '先刷新本账号目录']]);
    labelControl(modelCard, '模型目录', known); labelControl(modelCard, '模型 ID', model, '手动输入也需要账号目录核实；已有会话请核对实际使用模型。');
    const activeModelId = () => model.value.trim() || detail?.entry?.spec?.model || '';
    model.addEventListener('input', () => { changed('spec.model'); renderFallbackChain(); }, { signal });
    known.addEventListener('change', () => { model.value = known.value; changed('spec.model'); renderFallbackChain(); }, { signal });
    const catalogActions = actions(modelCard);

    const fallbackCard = card('models', '模型优先级与自动降级（防失联）', '当主模型（#1）因限时免费达到每日限额、限流、繁忙、排队或超时失败时，将自动顺延切换至下一优先级的备选模型，防止桌宠失联。');
    const fallbackAddRow = h('div', 'wb-form-grid'); fallbackCard.append(fallbackAddRow);
    const fallbackPick = select('选择要加入的备选模型', [['', '从目录选择备选模型']]);
    const fallbackManual = input('输入备选模型 ID'); fallbackManual.placeholder = '例如 deepseek-v4.1-flash 或 glm-5.3-flash';
    labelControl(fallbackAddRow, '备选模型目录', fallbackPick);
    labelControl(fallbackAddRow, '手动输入备选模型 ID', fallbackManual);
    const fallbackAddActions = actions(fallbackCard);
    const fallbackChainList = h('div', 'wb-priority-list'); fallbackCard.append(fallbackChainList);

    function catalogModelMeta(id) {
      return (snapshot?.catalogs ?? []).flatMap(c => c.models ?? []).find(row => row.id === id) ?? null;
    }
    function cleanFallbacks(list, primary = model.value.trim()) {
      const seen = new Set();
      return (Array.isArray(list) ? list : [])
        .map(v => String(v ?? '').trim())
        .filter(v => v && v !== primary && !seen.has(v) && seen.add(v))
        .slice(0, 16);
    }
    function setFallbackModels(next) {
      fallbackModels = cleanFallbacks(next);
      changed('options.fallbackModels');
      renderFallbackChain();
      renderTarget();
    }
    function addFallbackModel(id) {
      const trimmed = String(id ?? '').trim();
      if (!trimmed || trimmed === activeModelId() || fallbackModels.includes(trimmed)) return;
      setFallbackModels([...fallbackModels, trimmed]);
    }
    function removeFallbackModel(id) {
      setFallbackModels(fallbackModels.filter(item => item !== id));
    }
    function movePriority(index, delta) {
      const primary = activeModelId();
      const chain = [primary, ...fallbackModels].filter(Boolean);
      const target = index + delta;
      if (index < 0 || target < 0 || index >= chain.length || target >= chain.length) return;
      const swapped = [...chain];
      [swapped[index], swapped[target]] = [swapped[target], swapped[index]];
      const nextPrimary = swapped[0] ?? '';
      const nextFallbacks = swapped.slice(1);
      if (nextPrimary !== primary) {
        model.value = nextPrimary;
        known.value = nextPrimary;
        changed('spec.model');
      }
      fallbackModels = cleanFallbacks(nextFallbacks, nextPrimary);
      changed('options.fallbackModels');
      renderFallbackChain();
      renderTarget();
    }
    function renderFallbackChain() {
      fallbackChainButtons.length = 0;
      const primary = activeModelId();
      const chain = [primary, ...cleanFallbacks(fallbackModels, primary)].filter(Boolean);
      const sig = JSON.stringify({ chain, models: (snapshot?.catalogs ?? []).flatMap(c => c.models ?? []).map(m => [m.id, m.displayName, m.isTimedFree, m.isFree, m.effectiveMultiplier]) });
      if (fallbackChainList._wbSig === sig) return;
      fallbackChainList._wbSig = sig;
      fallbackChainList.replaceChildren();
      if (!chain.length) {
        empty(fallbackChainList, '尚未配置主模型', '先在上方选择或输入模型，再通过「+ 加入备选」构建降级优先级链。');
        return;
      }
      for (const [idx, id] of chain.entries()) {
        const meta = catalogModelMeta(id);
        const item = h('div', 'wb-priority-item' + (idx === 0 ? ' is-primary-row' : ''));
        const left = h('div', 'wb-priority-meta');
        const rank = h('span', 'wb-badge ' + (idx === 0 ? 'is-ok' : ''), idx === 0 ? '#1 主模型' : '#' + (idx + 1) + ' 备选');
        const nameSpan = h('strong', null, safeText(meta?.displayName || id));
        const codeSpan = h('code', 'wb-code', safeText(id));
        left.append(rank, nameSpan, codeSpan);
        if (meta?.isTimedFree) left.append(h('span', 'wb-badge is-promo', safeText(meta.promoLabel || '限时免费')));
        else if (meta?.isFree) left.append(h('span', 'wb-badge is-ok', '免费'));
        else if (meta?.effectiveMultiplier != null) left.append(h('span', 'wb-badge', 'x' + meta.effectiveMultiplier));

        const right = h('div', 'wb-inline-actions');
        const up = button('上移', () => movePriority(idx, -1)); up.classList.add('wb-btn-xs');
        up.disabled = idx === 0;
        up.setAttribute('aria-label', '上移优先级：' + id);
        const down = button('下移', () => movePriority(idx, 1)); down.classList.add('wb-btn-xs');
        down.disabled = idx === chain.length - 1;
        down.setAttribute('aria-label', '下移优先级：' + id);
        right.append(up, down);
        fallbackChainButtons.push(up, down);
        if (idx > 0) {
          const rmBtn = button('移除', () => removeFallbackModel(id), 'danger');
          rmBtn.classList.add('wb-btn-xs');
          rmBtn.setAttribute('aria-label', '移除备选模型：' + id);
          right.append(rmBtn);
          fallbackChainButtons.push(rmBtn);
        }
        item.append(left, right);
        fallbackChainList.append(item);
      }
    }
    const addFallbackBtn = button('+ 添加到备选列表', () => {
      const candidate = fallbackManual.value.trim() || fallbackPick.value.trim();
      if (!candidate) return;
      addFallbackModel(candidate);
      fallbackManual.value = '';
      fallbackPick.value = '';
    });
    fallbackAddActions.append(addFallbackBtn);

    function formatPromoWindow(row) {
      const parts = [];
      if (row.promoValidUntil) parts.push('截止 ' + row.promoValidUntil);
      if (Array.isArray(row.promoDaily) && row.promoDaily.length) {
        parts.push('每日 ' + row.promoDaily.map(w => (w.start ?? '?') + '–' + (w.end ?? '?')).join(', '));
      }
      return parts.join(' · ');
    }

    const modelTable = paged(modelCard, ['模型名称与 ID', '倍率与促销', '上下文 / 输出', '能力支持', '拥挤度', '操作'], '尚未读取模型目录', '先添加本地账号，再点击「刷新本账号目录」。', row => {
      const nameCol = h('div', 'wb-identity');
      nameCol.append(h('strong', null, safeText(row.displayName || row.id)), h('code', 'wb-code', safeText(row.id)));
      const promoWin = formatPromoWindow(row);
      if (promoWin) nameCol.append(h('small', 'wb-muted', promoWin));

      const priceCol = h('div', 'wb-stack');
      if (row.isTimedFree) {
        priceCol.append(h('span', 'wb-badge is-promo', safeText(row.promoLabel || '限时免费')));
        if (row.baseMultiplier != null && row.baseMultiplier > 0) priceCol.append(h('small', 'wb-strike', '原 x' + row.baseMultiplier));
      } else if (row.isFree) {
        priceCol.append(h('span', 'wb-badge is-ok', '免费'));
      } else {
        const eff = row.effectiveMultiplier ?? row.creditMultiplier;
        priceCol.append(h('span', 'wb-badge', eff != null ? 'x' + eff : '未知'));
        if (row.promoLabel) priceCol.append(h('small', 'wb-muted', safeText(row.promoLabel)));
        if (row.baseMultiplier != null && eff != null && eff < row.baseMultiplier) {
          priceCol.append(h('small', 'wb-strike', '原 x' + row.baseMultiplier));
        }
      }

      const capText = (row.contextWindow ? row.contextWindow.toLocaleString() : '未知') + ' / ' + (row.maxOutputTokens ? row.maxOutputTokens.toLocaleString() : '未知');

      const featCol = h('div', 'wb-inline-badges');
      featCol.append(h('span', 'wb-badge ' + (row.inputImages ? 'is-ok' : ''), row.inputImages ? '支持图片' : '仅文本'));
      featCol.append(h('span', 'wb-badge ' + (row.supportsToolCall ? 'is-ok' : 'is-warn'), row.supportsToolCall ? '支持工具' : '无工具'));
      if (row.reasoning) featCol.append(h('span', 'wb-badge is-ok', '推理'));

      const busyLevel = row.busyLevel ?? snapshot?.busyLevels?.[row.id] ?? 'unknown';
      const busyBadge = statusBadge(busyLevel, stateText(busyLevel));

      const cur = activeModelId();
      const isCurrent = cur === row.id;
      const choose = button(isCurrent ? '当前使用中' : '设为当前模型', () => {
        model.value = row.id; known.value = row.id;
        fallbackModels = cleanFallbacks(fallbackModels, row.id);
        changed('spec.model');
        renderFallbackChain();
        renderTarget();
        if (!providerPage && detail) void saveConfigFlow();
      }, isCurrent ? 'primary' : '');
      if (isCurrent) { choose.classList.add('is-current-model'); choose.disabled = true; }
      modelPickButtons.set(row.id, choose);

      const actionWrap = h('div', 'wb-inline-actions');
      actionWrap.append(choose);
      if (!isCurrent) {
        const fbIndex = fallbackModels.indexOf(row.id);
        const fbBtn = button(fbIndex >= 0 ? '移出备选 #' + (fbIndex + 2) : '+ 加入备选', () => {
          if (fbIndex >= 0) removeFallbackModel(row.id);
          else addFallbackModel(row.id);
        });
        fbBtn.classList.add('wb-btn-xs');
        fbBtn.setAttribute('aria-label', (fbIndex >= 0 ? '移出备选：' : '加入备选：') + row.id);
        fallbackRowButtons.push(fbBtn);
        actionWrap.append(fbBtn);
      }

      return [nameCol, priceCol, capText, featCol, busyBadge, actionWrap];
    }, '筛选模型目录', 12);

    const parameterCard = card('models', '请求参数与传输预设', '留空表示使用默认值。所有参数与账号池一起保存。'), parameterGrid = h('div', 'wb-form-grid'); parameterCard.append(parameterGrid);
    field(parameterGrid, 'spec.thinking', '启用推理', 'checkbox', undefined, '仅对支持推理的模型生效。');
    field(parameterGrid, 'spec.reasoningEffort', '推理强度（可选）', 'text', undefined, '例如 low / medium / high / xhigh / max，须由模型支持。', '推理 effort（可选）');
    field(parameterGrid, 'multimodal', '启用图片输入（多模态）', 'checkbox', undefined, '开启后允许向支持 inputImages 的模型发送图片附件。');
    field(parameterGrid, 'options.wire.profile', '传输预设（Wire Profile）', 'text', [['balanced', '均衡（balanced）'], ['conservative', '保守（conservative）']], '控制请求头与重试节拍。');
    const temperature = field(parameterGrid, 'spec.temperature', '随机性（0–2，可选）', 'number', undefined, '数值越低，输出通常越稳定。', 'Temperature（0–2，可选）');
    temperature.setAttribute('min', '0'); temperature.setAttribute('max', '2'); temperature.setAttribute('step', '0.1');
    for (const [path, label] of [['spec.maxTokens', '最大输出 tokens（可选）'], ['spec.contextWindow', '上下文窗口 tokens（可选）']]) {
      const node = field(parameterGrid, path, label, 'number'); node.setAttribute('min', '1'); node.setAttribute('step', '1');
    }

    const connection = h('details', 'wb-card wb-advanced'); connection.append(h('summary', null, '高级：地域、连接地址与超时'));
    const connectionGrid = h('div', 'wb-form-grid'); connection.append(connectionGrid); views.get('models').section.append(connection);
    field(connectionGrid, 'options.region', '账号地域', 'text', [['cn', '中国大陆（CN）'], ['global', '国际（Global）']], '账号与连接地域须一致。');
    field(connectionGrid, 'options.billingBaseUrl', 'Billing HTTPS 地址（可选）', 'text', undefined, '留空使用默认积分服务。');
    const timeout = field(connectionGrid, 'options.requestTimeoutMs', '请求超时（毫秒，可选）', 'number', undefined, '1000–600000 毫秒；留空使用默认值。', '请求超时毫秒（1000–600000，可选）');
    timeout.setAttribute('min', '1000'); timeout.setAttribute('max', '600000'); timeout.setAttribute('step', '1000');
    if (!providerPage) field(connectionGrid, 'baseUrl', 'Chat HTTPS 地址');

    const queueCard = card('models', '排队请求', '仅查看已有请求的排队状态，刷新不会发送新对话。');
    const queueChoice = select('排队请求'); labelControl(queueCard, '选择排队请求', queueChoice); queueChoice.addEventListener('change', updateActions, { signal });
    const queueActions = actions(queueCard);
    const queueTable = paged(queueCard, ['模型 / 账号', '状态', '队列位置', '更新时间'], '当前没有排队请求', '请求进入上游队列后，会在这里显示。', row => [safeText(row.modelId) + ' / ' + aliasFor(row.accountId), statusBadge(row.state), String(row.position ?? '未知') + ' / ' + String(row.size ?? '未知'), time(row.asOf)]);

    // ========================================================================
    // Tab 4 — 签到与任务 (tasks)
    // ========================================================================
    const jobsCard = card('tasks', '自动任务开关（热生效）', '5 项开关独立控制；World 页切换后会立即保存并同步到后台调度器，无需重启。'), jobsGrid = h('div', 'wb-form-grid'); jobsCard.append(jobsGrid);
    const jobCheckboxes = new Map();
    for (const [key, label] of JOB_DEFS) {
      const path = 'options.jobs.' + key;
      const node = input(label, 'checkbox');
      fieldKinds.set(path, 'checkbox');
      labelControl(jobsGrid, label, node);
      fields.set(path, node);
      jobCheckboxes.set(key, node);
      node.addEventListener('change', () => {
        if (!providerPage && detail && !dirty) void saveJobsHot(key);
        else changed(path);
      }, { signal });
    }
    const jobsState = h('p', 'wb-muted'); jobsCard.append(jobsState); const jobActions = actions(jobsCard);

    const batchCard = card('tasks', '全池批量立即执行', '立即对已保存的账号池成员执行签到、成长活跃打卡、里程碑领奖或补偿/礼包扫领。');
    const batchScope = h('p', 'wb-hint'); batchCard.append(batchScope); const batchActions = actions(batchCard);

    const dailyStatusCard = card('tasks', '各账号今日任务与奖励状态', '实时展示每个账号的今日 daydone 账本、连续天数、7d/14d/28d 里程碑与补偿/礼包额度。');
    const activityState = h('div', 'wb-activity-grid'); dailyStatusCard.append(activityState);
    const activityActions = actions(dailyStatusCard);
    const benefitChoice = select('福利类型', [['compensation', '补偿福利'], ['gift', '赠礼福利']]); benefitChoice.value = 'compensation';
    labelControl(dailyStatusCard, '要领取的福利', benefitChoice); const benefitActions = actions(dailyStatusCard);

    const dailyAccountTable = paged(dailyStatusCard, ['账号', '今日 daydone', '签到与连签', '成长活跃与里程碑 (7d/14d/28d)', '补偿与礼包', '单号操作'], '尚无本地账号', '先在「账号池」添加账号，再刷新活动状态。', row => {
      const daydone = snapshot?.activities?.daydone ?? {};
      const act = snapshot?.activities?.accounts?.find(a => a.accountId === row.id);
      const isEnterprise = Boolean(row.enterpriseId);

      const idCol = h('div', 'wb-identity');
      idCol.append(h('strong', null, safeText(row.alias)), h('small', 'wb-muted', stateText(row.region) + (isEnterprise ? ' · 企业' : ' · 个人')));

      const ledgerCol = h('div', 'wb-inline-badges');
      for (const [lk, lt] of [['checkin', '签到'], ['growthActivity', '活跃'], ['growthRedeem', '里程碑'], ['compensation', '补偿'], ['gift', '礼包']]) {
        const done = Array.isArray(daydone[lk]) && daydone[lk].includes(row.id);
        ledgerCol.append(h('span', 'wb-badge ' + (done ? 'is-ok' : ''), lt + (done ? ' ✓' : ' · 待')));
      }

      const ck = act?.checkin;
      const ckText = !ck ? '未读取' : ck.state !== 'known' ? (ck.reason ?? stateText(ck.state))
        : (ck.todayCheckedIn ? '今日已签' : ck.active ? '可签到' : '未开放')
          + (ck.streakDays != null ? ' · 连签 ' + ck.streakDays + ' 天' : '')
          + (ck.todayCredit != null ? ' · +' + ck.todayCredit : '');

      const gr = act?.growth;
      const grCol = h('div', 'wb-stack');
      if (!gr) grCol.append(h('span', 'wb-muted', '未读取'));
      else {
        const activeToday = gr.today?.active === true ? '今日已活跃' : gr.today?.active === false ? '今日未活跃' : '活跃未知';
        grCol.append(h('small', 'wb-muted', activeToday + (gr.days != null ? ' · 周期 ' + gr.days + ' 天' : '')));
        const tierRow = h('div', 'wb-inline-badges');
        for (const t of gr.tiers ?? []) {
          const cls = t.state === 'available' ? 'is-promo' : t.state === 'claimed' ? 'is-ok' : '';
          tierRow.append(h('span', 'wb-badge ' + cls, t.tier + ':' + stateText(t.state)));
        }
        grCol.append(tierRow);
      }

      const benCol = h('div', 'wb-stack');
      for (const [bk, bl] of [['compensation', '补偿'], ['gift', '礼包']]) {
        const b = act?.[bk];
        const bText = !b ? bl + '：未读' : b.state !== 'known' ? bl + '：' + stateText(b.state)
          : b.claimed ? bl + '：已领' : b.active ? bl + '：可领' + (b.creditNum != null ? ' +' + formatCredits(b.creditNum) : '') : bl + '：无';
        benCol.append(h('span', 'wb-badge ' + (b?.active && !b?.claimed ? 'is-promo' : b?.claimed ? 'is-ok' : ''), bText));
      }

      const rowOps = h('div', 'wb-inline-actions');
      const refBtn = button('刷新', () => run(refBtn, 'act-ref:' + row.id, '刷新', async () => {
        assertResult(await call('activities.refresh', [row.id]));
        await refresh(true);
        report('已刷新「' + row.alias + '」活动状态。');
      }));
      const ckBtn = button('签到', () => run(ckBtn, 'act-ck:' + row.id, '签到', async () => {
        assertResult(await call('benefits.claim', [row.id, 'checkin']));
        await refresh(true);
      }));
      const grBtn = button('领里程碑', () => run(grBtn, 'act-gr:' + row.id, '领里程碑', async () => {
        assertResult(await call('benefits.claim', [row.id, 'growth']));
        await refresh(true);
      }));
      for (const b of [refBtn, ckBtn, grBtn]) { b.classList.add('wb-btn-xs'); rowActionButtons.add(b); }
      rowOps.append(refBtn, ckBtn, grBtn);

      return [idCol, ledgerCol, ckText, grCol, benCol, rowOps];
    });

    const progressCard = card('tasks', '近期领取记录与待核验流水', '保留幂等键与领取核验状态，防止超时重复领取。');
    const progressTable = paged(progressCard, ['账号 / 奖励', '结果', '最近操作', '获得积分'], '还没有领取记录', '完成签到或领奖后，可在这里查看逐项结果与待核验状态。', row => [aliasFor(row.accountId) + ' / ' + ({ checkin: '签到', growth: '成长奖励', growthActivity: '成长活跃', compensation: '补偿', gift: '赠礼' }[row.kind] ?? '奖励') + (row.tier ? ' ' + row.tier : ''), statusBadge(row.status), time(row.lastAttemptAt), formatCredits(row.creditGranted, { fallback: '未确认' })]);

    const priceCard = card('tasks', '模型倍率与促销明细', '显示当前操作账号的原始倍率与促销活动表。'), priceStateText = h('p', 'wb-muted'); priceCard.append(priceStateText);
    const priceActions = actions(priceCard);
    const priceTable = paged(priceCard, ['模型', '基础倍率', '当前倍率', '促销'], '尚未读取倍率', '选择账号后，点击「只读刷新倍率与促销」。', row => [safeText(row.id), row.baseMultiplier == null ? '未知' : row.baseMultiplier + ' 倍', row.effectiveMultiplier == null ? '未知' : row.effectiveMultiplier + ' 倍', (row.promos ?? []).map(p => safeText(p.label) + '（' + stateText(p.state) + '）').join('；') || '暂无促销'], '筛选模型倍率');
    const rewardsRaw = raw(dailyStatusCard, '查看活动、倍率和逐项任务明细');

    // ========================================================================
    // Tab 5 — 日志与诊断 (diagnostics)
    // ========================================================================
    const doctorCard = card('diagnostics', '只读健康诊断', '检查加密后端、Desktop 密钥解密、部署激活状态、账号就绪度、ACL 与在线验证提示。');
    const doctorActions = actions(doctorCard), doctorSummary = h('p', 'wb-muted', '尚未运行诊断，点击「只读诊断」开始。'); doctorCard.append(doctorSummary);
    const doctorTable = paged(doctorCard, ['检查项目', '结果', '详细说明'], '尚无诊断结果', '诊断完成后按项显示检查结果。', row => [CHECK_LABELS[row.key] ?? safeText(row.key), statusBadge(row.status), safeText(row.detail || '—')], '', 12);
    const diagnose = raw(doctorCard, '原始诊断（已隐藏敏感内容）');

    const auditCard = card('diagnostics', '故障转移与请求尝试历史', '展示最近 30 条请求尝试、故障转移与后台任务执行状态。');
    const auditTable = paged(auditCard, ['账号 / 模型 / 任务', '结果与原因', '耗时 / 序号', '时间'], '暂无请求或任务记录', '请求执行或后台任务运行后会在这里显示。', row => [safeText(row.label), statusBadge(row.state, row.badgeText), safeText(row.extra ?? '—'), time(row.at)]);
    const runtimeRaw = raw(auditCard, '查看运行状态与错误明细');

    const eventCard = card('diagnostics', '本面板操作记录', '仅保留本次打开后的最近 100 条；重新打开面板会清空。');
    const eventTable = paged(eventCard, ['时间', '操作', '结果'], '本次尚无操作', '刷新、保存或诊断后，会在这里记录结果。', row => [time(row.at), row.label, row.message]);

    // ========================================================================
    // Bottom Sticky Draft Bar + Modals (OAuth QR Modal & JSON Transfer Modal)
    // ========================================================================
    const draftBar = h('aside', 'wb-draft-bar'); draftBar.setAttribute('aria-label', '保存账号池和模型设置');
    const draftCopy = h('div'), draftTitle = h('strong', null, '设置已同步'), draftHelp = h('p', 'wb-muted', '修改后在这里保存，后续请求才会使用新设置。');
    draftCopy.append(draftTitle, draftHelp); draftBar.append(draftCopy); const selection = actions(draftBar);

    // OAuth Login Modal
    const loginModalBackdrop = h('div', 'wb-modal-backdrop'); loginModalBackdrop.hidden = true;
    const loginModal = h('div', 'wb-modal'); loginModal.setAttribute('role', 'dialog'); loginModal.setAttribute('aria-modal', 'true'); loginModal.setAttribute('aria-label', 'WorkBuddy 网页扫码登录');
    const loginModalHeader = h('div', 'wb-modal-header'), loginModalTitle = h('h3', null, 'WorkBuddy 网页授权登录');
    const loginModalClose = button('关闭', () => { loginModalOpen = false; renderModals(); });
    loginModalHeader.append(loginModalTitle, loginModalClose);
    const loginModalBody = h('div', 'wb-modal-body');
    const loginModalStatus = h('p', 'wb-modal-status', '等待启动…');
    const loginQrBox = h('div', 'wb-qr-box');
    const loginModalActions = actions(loginModalBody);
    loginModal.append(loginModalHeader, loginModalBody);
    loginModalBackdrop.append(loginModal);

    // JSON Transfer Modal
    const transferModalBackdrop = h('div', 'wb-modal-backdrop'); transferModalBackdrop.hidden = true;
    const transferModal = h('div', 'wb-modal wb-modal-wide'); transferModal.setAttribute('role', 'dialog'); transferModal.setAttribute('aria-modal', 'true'); transferModal.setAttribute('aria-label', '账号 JSON 导入与导出');
    const transferModalHeader = h('div', 'wb-modal-header');
    const transferModalClose = button('关闭', () => { transferModalOpen = false; renderModals(); });
    transferModalHeader.append(h('h3', null, '账号 JSON 转移（导入 / 导出）'), transferModalClose);
    const transferModalBody = h('div', 'wb-modal-body');
    const transferExportBox = textarea('账号转移导出 JSON', '点击「生成导出 JSON」查看当前地域所有可用账号的转移数据（含敏感令牌，请妥善保管）。');
    transferExportBox.readOnly = true;
    const transferExportActions = actions(transferModalBody);
    labelControl(transferModalBody, '导出结果', transferExportBox);
    const transferFileInput = input('选择账号转移 JSON 文件', 'file');
    transferFileInput.setAttribute('accept', '.json,application/json');
    labelControl(transferModalBody, '从本地 JSON 文件导入', transferFileInput);
    const transferImportBox = textarea('账号转移导入 JSON', '粘贴 DSH 兼容账号 JSON 数组，或从上方选择文件加载。');
    labelControl(transferModalBody, '导入 JSON 内容', transferImportBox);
    const transferImportActions = actions(transferModalBody);
    const transferPreviewWrap = h('div', 'wb-import-preview'); transferPreviewWrap.hidden = true;
    transferModalBody.append(transferPreviewWrap);
    transferModal.append(transferModalHeader, transferModalBody);
    transferModalBackdrop.append(transferModal);

    app.append(hero, feedback, nav, targetStrip, pages, draftBar, loginModalBackdrop, transferModalBackdrop);
    root.append(app);
    showPage('overview');

    // ========================================================================
    // State / RPC / Save Helpers
    // ========================================================================
    function report(text, bad = false) {
      if (signal.aborted) return;
      note.textContent = safeText(text); note.classList.toggle('bad', bad); feedback.classList.toggle('is-bad', bad); feedback.classList.toggle('is-warn', false); errorDetails.hidden = true;
    }
    function fail(error, context = '') {
      if (signal.aborted) return;
      report((context ? context + '：' : '') + errorText(error) + (error?.cacheRetained ? ' 保留上次目录缓存，可稍后重试。' : ''), true);
      rawError.textContent = safeText(error?.message ?? error) + (error?.result ? '\n' + safeJson(error.result) : ''); errorDetails.hidden = false;
    }
    function record(label, message) {
      if (signal.aborted) return;
      localEvents.unshift({ at: new Date().toISOString(), label, message: safeText(message) }); localEvents.splice(100); eventTable.update(localEvents);
    }
    function changed(path = 'spec.model') {
      if (!dirty) base = detail ? structuredClone(detail) : null;
      dirty = true; touched.add(path); report('候选尚未生效；保存后用于下一请求。'); updateActions();
    }
    function chosenAlias(required = false) {
      const value = alias.value.trim();
      if (value.length > 80 || /[\x00-\x1f]/.test(value) || (required && !value)) throw userError('本地账号别名须为最多 80 字符的单行文本；重命名时不能为空');
      return value;
    }
    async function json(path, body, method = body === undefined ? 'GET' : 'POST') {
      const response = await fetch(path, { method, credentials: 'same-origin', signal, headers: { 'Content-Type': 'application/json', 'x-cortico-language': ctx.language }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      let value; try { value = await response.json(); } catch { value = {}; }
      if (!response.ok) throw Object.assign(new Error(typeof value.error === 'string' ? value.error : value.error?.message ?? 'HTTP ' + response.status), { status: response.status, kind: value.error?.kind });
      return value;
    }
    function call(method, args = [], read = false) {
      const values = providerPage ? [endpoint, ...args] : args;
      if (providerPage && typeof ctx.invoke === 'function') return ctx.invoke(method, values);
      const url = '/api/webui/providers/' + encodeURIComponent(ctx.pageId) + '/panels/status/' + encodeURIComponent(method);
      return read ? json(url + '?args=' + encodeURIComponent(JSON.stringify(values))) : json(url, { args: values });
    }
    async function run(node, key, label, task) {
      if (pendingActions.has(key) || signal.aborted) return;
      pendingActions.add(key); node.disabled = true; node.textContent = '正在' + label + '…'; node.setAttribute('aria-busy', 'true');
      updateActions();
      try { await task(); }
      catch (error) { fail(error, label); record(label, errorText(error)); }
      finally { pendingActions.delete(key); node.textContent = label; node.setAttribute('aria-busy', 'false'); updateActions(); }
    }
    function action(parent, label, method, args, onResult, confirmBody) {
      const node = button(label, () => run(node, method, label, async () => {
        const values = args?.() ?? [];
        if (confirmBody && !await ui.confirm({ title: label, body: typeof confirmBody === 'function' ? confirmBody() : confirmBody })) return;
        const value = await call(method, values);
        if (value?.ok === false || value?.error) { await refresh(true); assertResult(value); }
        if (value?.partial) { await refresh(true); throw Object.assign(userError('部分状态读取失败；已保留缓存，请查看逐项任务明细。'), { result: value }); }
        onResult?.(value);
        const synced = await refresh(true);
        const states = [];
        function visit(result) { if (result?.status) states.push(result.status); for (const row of result?.results ?? []) visit(row); }
        visit(value?.result ?? value);
        const pending = states.filter(state => state === 'pending' || state === 'unknown').length;
        const failed = states.filter(state => state === 'failed').length;
        if (failed) throw Object.assign(userError('有 ' + failed + ' 项未完成；请查看逐项领取记录后再决定是否重试。'), { result: value });
        const message = !synced ? '操作已完成；状态尚未同步，请稍后刷新。' : pending ? '有 ' + pending + ' 项结果待核验；请先刷新状态，不要重复领取。' : value?.result?.models ? '目录已刷新：' + value.result.models.length + ' 个模型。' : '操作成功；已重新读取本地状态。';
        report(message, !synced); feedback.classList.toggle('is-warn', pending > 0); record(label, message);
      }));
      actionButtons.set(node, method); parent.append(node); return node;
    }

    // ========================================================================
    // Action Wiring
    // ========================================================================
    const login = action(loginActions, '原生网页登录', 'login', () => [chosenAlias()], value => {
      if (snapshot && value) snapshot.login = value;
      loginModalOpen = true;
      renderModals();
    });
    const cancel = action(loginActions, '取消登录', 'cancel-login', undefined, () => { renderModals(); });

    const scanImports = action(importActions, '查找本机可导入账号', 'import-desktop.scan', undefined, value => {
      scanCandidates = value.candidates ?? [];
      importChoice.replaceChildren(); const blank = h('option', null, '请选择一个来源'); blank.value = ''; importChoice.append(blank); importChoice.value = '';
      for (const candidate of scanCandidates) { const option = h('option', null, safeText(candidate.label)); option.value = candidate.id; importChoice.append(option); }
      renderImportPreview();
      if (!scanCandidates.length) throw userError('当前地域没有可导入来源。请先在对应地域的桌面应用登录，再重新查找。');
    });
    const importDesktop = action(importActions, '导入本机 CodeBuddy 登录态', 'import-desktop', () => [{ candidateId: importChoice.value, alias: chosenAlias() }], undefined, '将所选来源导入当前端点的本地账号存储。来源文件保持原状；后续请求用号仍由已保存账号池决定。');

    const importAllBtn = button('一键全部导入并加入池', () => run(importAllBtn, 'import-desktop.all', '一键全部导入并加入池', async () => {
      if (!await ui.confirm({ title: '一键全部导入并加入池', body: '将扫描并导入本机所有同地域的 WorkBuddy / DSH 账号凭证，并自动把导入的账号加入当前端点的请求账号池。' })) return;
      const result = assertResult(await call('import-desktop.all', [{ useCached: scanCandidates.length > 0 }]));
      const importedIds = (result.accounts ?? []).map(a => a.id).filter(Boolean);
      if (importedIds.length && detail) {
        const latest = await json('/api/providers/' + encodeURIComponent(endpoint));
        const entry = structuredClone(latest.entry);
        const pool = entry.options?.pool ?? { mode: 'auto', memberAccountIds: [] };
        const merged = [...new Set([...(pool.memberAccountIds ?? []), ...importedIds])];
        entry.options = { ...entry.options, pool: { ...pool, memberAccountIds: merged } };
        if (providerPage) {
          await ctx.setConfig('llm.workbuddy-native.' + endpoint + '.native', { ['providers.' + endpoint + '.options.pool']: entry.options.pool });
          pendingDraft = true;
        } else {
          detail = assertResult(await json('/api/providers/' + encodeURIComponent(endpoint) + '/save', { name: endpoint, entry, expectedRevision: latest.revision }));
          fieldSignature = ''; poolSignature = '';
        }
      }
      await refresh(true);
      const summary = '已导入 ' + (result.imported ?? 0) + ' 个、更新 ' + (result.updated ?? 0) + ' 个，跳过 ' + (result.skipped ?? 0) + ' 个。';
      report(summary); record('一键全部导入并加入池', summary);
    }), 'primary');
    actionButtons.set(importAllBtn, 'import-desktop.all');
    importActions.append(importAllBtn);

    const syncDesktopBtn = action(importActions, '同步本机最新凭证', 'desktop.sync', () => [{ includeNew: false }], value => {
      const msg = '已检查 ' + (value.checked ?? 0) + ' 个来源，更新 ' + (value.updated ?? 0) + ' 个，跳过 ' + (value.skipped ?? 0) + ' 个。';
      record('同步本机最新凭证', msg);
    });

    const openTransferBtn = button('JSON 导入 / 导出', () => { transferModalOpen = true; renderModals(); });
    importActions.append(openTransferBtn);

    const renameAccount = action(renameActions, '重命名所选本地账号', 'account.rename', () => [{ accountId: accountTarget.value, alias: chosenAlias(true) }]);

    const catalog = action(catalogActions, '刷新本账号目录', 'models.refresh', () => [accountTarget.value]);
    const refreshBusyBtn = action(catalogActions, '刷新拥挤度', 'busy.refresh', () => [{ accountId: accountTarget.value }]);
    const credits = action(accountRead, '刷新本账号积分', 'credits.refresh', () => [accountTarget.value]);
    const activityRead = action(activityActions, '刷新活动与奖励状态', 'activities.refresh', () => [accountTarget.value]);
    const priceRead = action(priceActions, '只读刷新倍率与促销', 'prices.refresh', () => [accountTarget.value]);
    const applyJobs = action(jobActions, '应用已保存的任务开关', 'jobs.configure', undefined, undefined, '仅应用当前端点已经保存的自动任务设置。若开启了自动签到或领奖，会按已保存池成员执行领取。');

    const savedScope = () => { const ids = detail?.entry.options?.pool?.memberAccountIds ?? []; return '端点「' + endpoint + '」已保存的 ' + ids.length + ' 个池成员：' + ids.slice(0, 12).map(aliasFor).join('、') + (ids.length > 12 ? ' 等' : '') + '。'; };
    const checkinAll = action(batchActions, '立即全池签到', 'daily.checkinAll', undefined, undefined, () => savedScope() + '逐个核对签到状态，仅领取 CN 个人账号可领取的奖励。');
    const growthActivityAll = action(batchActions, '立即成长活跃打卡', 'daily.growthActivityAll', undefined, undefined, () => savedScope() + '逐个检测并触发当日成长活跃打卡。');
    const growthAll = action(batchActions, '立即成长里程碑领奖', 'daily.claimAll', undefined, undefined, () => savedScope() + '仅领取上游明确标记可领取的 7/14/28 天奖励。');
    const benefitsAll = action(batchActions, '立即扫领补偿/礼包', 'daily.benefitsAll', undefined, undefined, () => savedScope() + '扫领 CN 个人账号可领取的补偿与礼包。');
    const benefitClaim = action(benefitActions, '领取所选账号福利', 'benefits.claim', () => [accountTarget.value, benefitChoice.value], undefined, () => '仅为「' + aliasFor(accountTarget.value) + '」领取' + (benefitChoice.value === 'gift' ? '赠礼' : '补偿') + '福利。结果不确定时停止并等待核验。');
    const queueRead = action(queueActions, '只读刷新所选排队请求', 'queue.refresh', () => [queueChoice.value]);

    // Transfer modal handlers
    const genExportBtn = button('生成导出 JSON', () => run(genExportBtn, 'transfer.export', '生成导出 JSON', async () => {
      const res = assertResult(await call('transfer.export', []));
      transferExportText = JSON.stringify(res.accounts ?? [], null, 2);
      transferExportBox.value = transferExportText;
      report('已导出 ' + (res.accounts?.length ?? 0) + ' 个账号。请妥善保管导出文件。');
      record('JSON 导出', (res.accounts?.length ?? 0) + ' 个账号');
    }));
    const copyExportBtn = button('复制 JSON', async () => {
      if (!transferExportBox.value) return;
      try { await navigator.clipboard?.writeText(transferExportBox.value); report('已复制导出 JSON 到剪贴板。'); }
      catch { report('请手动全选上方文本框复制。'); }
    });
    const downloadExportBtn = button('下载 JSON 文件', () => {
      if (!transferExportBox.value || typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof document === 'undefined') return;
      const blob = new Blob([transferExportBox.value], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = 'workbuddy-accounts.json'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    transferExportActions.append(genExportBtn, copyExportBtn, downloadExportBtn);

    transferFileInput.addEventListener('change', async () => {
      const file = transferFileInput.files?.[0];
      if (!file) return;
      transferImportBox.value = await file.text();
    }, { signal });

    const previewTransferBtn = button('预览导入', () => run(previewTransferBtn, 'transfer.preview', '预览导入', async () => {
      const res = assertResult(await call('transfer.preview', [transferImportBox.value]));
      transferPreviewData = res;
      renderTransferPreview();
      report('预览完成：共 ' + (res.accounts?.length ?? 0) + ' 条记录。');
    }));
    const applyTransferBtn = button('确认导入 JSON 账号', () => run(applyTransferBtn, 'transfer.import', '确认导入 JSON 账号', async () => {
      if (!transferImportBox.value.trim()) throw userError('请先粘贴或选择要导入的 JSON 内容。');
      if (!await ui.confirm({ title: '确认导入 JSON 账号', body: '将把 JSON 中匹配当前地域的有效账号加密写入本地存储。' })) return;
      const res = assertResult(await call('transfer.import', [transferImportBox.value]));
      transferPreviewData = null; renderTransferPreview();
      await refresh(true);
      const msg = '已导入 ' + (res.imported ?? 0) + ' 个、更新 ' + (res.updated ?? 0) + ' 个、跳过 ' + (res.skipped ?? 0) + ' 个。';
      report(msg); record('JSON 导入', msg);
    }), 'primary');
    transferImportActions.append(previewTransferBtn, applyTransferBtn);

    function renderImportPreview() {
      importPreviewBox.replaceChildren();
      if (!scanCandidates.length) { importPreviewBox.hidden = true; return; }
      importPreviewBox.hidden = false;
      importPreviewBox.append(h('strong', null, '扫描到 ' + scanCandidates.length + ' 个本机账号候选：'));
      const list = h('div', 'wb-import-cards');
      for (const c of scanCandidates) {
        const item = h('div', 'wb-import-card');
        const info = h('div', 'wb-stack');
        const badges = h('div', 'wb-inline-badges');
        badges.append(h('span', 'wb-badge', stateText(c.kind)));
        badges.append(h('span', 'wb-badge', stateText(c.region)));
        if (c.encrypted) badges.append(h('span', 'wb-badge is-warn', '桌面加密'));
        if (c.alreadyImportedHint) badges.append(h('span', 'wb-badge is-ok', '已导入'));
        info.append(
          h('strong', null, safeText(c.nickname || c.uidMasked || c.label)),
          badges,
          h('small', 'wb-muted', 'UID: ' + safeText(c.uidMasked || '未知') + ' · Token 过期：' + formatExpiry(c.expiresAtMs)),
        );
        const btn = button('导入此账号', () => run(btn, 'import-one:' + c.id, '导入此账号', async () => {
          const res = assertResult(await call('import-desktop', [{ candidateId: c.id, alias: chosenAlias() || c.nickname || '' }]));
          await refresh(true);
          report('已导入「' + safeText(res.alias || c.nickname || '账号') + '」。');
          record('导入本机账号', res.accountId);
        }));
        btn.classList.add('wb-btn-xs');
        item.append(info, btn);
        list.append(item);
      }
      importPreviewBox.append(list);
    }

    function renderTransferPreview() {
      transferPreviewWrap.replaceChildren();
      if (!transferPreviewData) { transferPreviewWrap.hidden = true; return; }
      transferPreviewWrap.hidden = false;
      const rows = transferPreviewData.accounts ?? [];
      transferPreviewWrap.append(h('strong', null, '预览结果（共 ' + rows.length + ' 条）：'));
      for (const item of rows.slice(0, 30)) {
        const line = h('div', 'wb-import-card');
        const info = h('div', 'wb-stack');
        info.append(
          h('strong', null, '#' + (item.index + 1) + ' ' + safeText(item.nickname || item.uidMasked || '未知账号')),
          h('small', 'wb-muted', 'UID: ' + safeText(item.uidMasked || '无') + ' · 地域匹配: ' + (item.regionMatch ? '是' : '否') + ' · ' + (item.valid === false ? '无效' : '可导入')),
        );
        line.append(info);
        transferPreviewWrap.append(line);
      }
    }

    function renderModals() {
      const loginInfo = snapshot?.login ?? { phase: 'idle' };
      const shouldShowLogin = loginModalOpen && loginInfo.phase !== 'idle';
      loginModalBackdrop.hidden = !shouldShowLogin;
      if (shouldShowLogin) {
        loginModalBody.replaceChildren();
        loginModalStatus.textContent = '当前状态：' + stateText(loginInfo.phase)
          + (loginInfo.expiresAtMs ? '（有效至 ' + time(loginInfo.expiresAtMs) + '）' : '')
          + (loginInfo.error ? ' · 错误：' + (ERROR_TEXT[loginInfo.error] ?? loginInfo.error) : '');
        loginModalBody.append(loginModalStatus);
        if (loginInfo.verificationUri) {
          loginQrBox.replaceChildren(renderQrSvg(h, loginInfo.verificationUri));
          loginModalBody.append(loginQrBox);
          loginModalActions.replaceChildren();
          const link = h('a', 'wb-button is-primary', '在浏览器打开登录');
          link.setAttribute('href', loginInfo.verificationUri);
          link.setAttribute('target', '_blank');
          link.setAttribute('rel', 'noreferrer');
          const copyLink = button('复制登录链接', async () => {
            try { await navigator.clipboard?.writeText(loginInfo.verificationUri); report('登录链接已复制到剪贴板。'); }
            catch { report('复制失败，请点击「在浏览器打开登录」。'); }
          });
          const modalCancel = button('取消登录', () => run(modalCancel, 'cancel-login', '取消登录', async () => {
            await call('cancel-login', []);
            await refresh(true);
            renderModals();
          }), 'danger');
          loginModalActions.append(link, copyLink, modalCancel);
          loginModalBody.append(loginModalActions);
        }
        if (loginInfo.phase === 'done') {
          loginModalBody.append(h('p', 'wb-hint', '登录成功！账号已保存到本地加密存储，请勾选加入账号池后保存配置。'));
        }
      }
      transferModalBackdrop.hidden = !transferModalOpen;
    }

    // ========================================================================
    // Form / Pool / Hot-Save Logic
    // ========================================================================
    function selectionPool() {
      const memberAccountIds = [], priority = {};
      for (const [id, control] of memberControls) if (control.enabled.checked) {
        const value = Number(control.priority.value);
        if (!Number.isInteger(value) || Math.abs(value) > 1000000) throw userError('账号优先级必须为 -1000000 到 1000000 的整数');
        memberAccountIds.push(id); priority[id] = value;
      }
      const mode = fields.get('options.pool.mode').value || 'auto', manualAccountId = manualChoice.value;
      if (mode === 'manual' && memberAccountIds.length && !memberAccountIds.includes(manualAccountId)) throw userError('手选账号必须是已勾选的池成员');
      const manualFailure = Object.fromEntries(Object.entries(policyDefaults).map(([key, value]) => [key, fields.get('options.pool.manualFailure.' + key).value || value]));
      return { mode, memberAccountIds, ...(memberAccountIds.includes(manualAccountId) ? { manualAccountId } : {}), priority, manualFailure };
    }

    function loadFields(entry) {
      const signature = JSON.stringify(entry); if (signature === fieldSignature) return; fieldSignature = signature;
      model.value = entry.spec?.model ?? '';
      fallbackModels = cleanFallbacks(entry.options?.fallbackModels, model.value.trim());
      for (const [path, node] of fields) {
        let value = atPath(entry, path);
        if (path === 'options.jobs.growthRedeem' && value === undefined) {
          value = entry.options?.jobs?.autoDailyClaims;
        }
        if (fieldKinds.get(path) === 'checkbox') node.checked = value === true;
        else node.value = String(value ?? (
          path === 'options.region' ? 'cn'
            : path === 'options.pool.mode' ? 'auto'
            : path === 'options.wire.profile' ? 'balanced'
            : path.startsWith('options.pool.manualFailure.') ? policyDefaults[path.split('.').at(-1)]
            : ''
        ));
      }
      renderFallbackChain();
    }

    function loadPool(entry) {
      const pool = entry.options?.pool, rows = snapshot.accounts ?? [];
      const ids = pool?.memberAccountIds ?? rows.filter(row => row.state === 'ready').slice(0, 1).map(row => row.id);
      const signature = JSON.stringify({ pool, rows: rows.map(({ id, alias, region, state, expiresAtMs, credits }) => ({ id, alias, region, state, expiresAtMs, total: credits?.total })), cooldowns: snapshot.cooldowns });
      if (signature === poolSignature) return; poolSignature = signature;
      memberControls.clear(); manualChoice.replaceChildren();
      for (const [index, account] of rows.entries()) {
        const enabled = input('池成员：' + account.alias, 'checkbox'); enabled.checked = ids.includes(account.id);
        const priority = input('优先级：' + account.alias, 'number'); priority.value = String(pool?.priority?.[account.id] ?? index);
        priority.setAttribute('min', '-1000000'); priority.setAttribute('max', '1000000'); priority.setAttribute('step', '1');
        const enabledWrap = h('div'), priorityWrap = h('div'); labelControl(enabledWrap, '参与请求', enabled); labelControl(priorityWrap, '优先级', priority);
        for (const node of [enabled, priority]) node.addEventListener(node === enabled ? 'change' : 'input', () => changed('options.pool'), { signal });
        memberControls.set(account.id, { enabled, priority, enabledWrap, priorityWrap });
        const option = h('option', null, safeText(account.alias)); option.value = account.id; manualChoice.append(option);
      }
      manualChoice.value = pool?.manualAccountId ?? ids[0] ?? ''; memberTable.update(rows, true, signature);
    }

    function applyFields(entry) {
      for (const [path, node] of fields) {
        const keys = path.split('.'), key = keys.pop(); let at = entry;
        for (const part of keys) at = at[part] ??= {};
        const kind = fieldKinds.get(path), value = kind === 'checkbox' ? node.checked : kind === 'number' && node.value !== '' ? Number(node.value) : node.value.trim();
        if (value === '') delete at[key]; else at[key] = value;
      }
      const spec = entry.spec ?? {};
      for (const [key, label] of [['maxTokens', '最大输出'], ['contextWindow', '上下文窗口']]) if (spec[key] !== undefined && (!Number.isInteger(spec[key]) || spec[key] <= 0)) throw userError(label + '必须为正整数');
      if (spec.temperature !== undefined && (!Number.isFinite(spec.temperature) || spec.temperature < 0 || spec.temperature > 2)) throw userError('随机性必须在 0–2 之间');
      if (spec.contextWindow !== undefined && spec.maxTokens !== undefined && spec.contextWindow <= spec.maxTokens) throw userError('上下文窗口必须大于最大输出');
      const timeout = entry.options?.requestTimeoutMs;
      if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600000)) throw userError('请求超时必须为 1000–600000 毫秒');
      const cleanedFallbacks = cleanFallbacks(fallbackModels, model.value.trim());
      entry.options ??= {};
      if (cleanedFallbacks.length || Array.isArray(entry.options.fallbackModels) || touched.has('options.fallbackModels')) {
        entry.options.fallbackModels = cleanedFallbacks;
      }
      return entry;
    }

    async function saveJobsHot(toggledKey) {
      if (providerPage || !detail || pendingActions.has('save') || pendingActions.has('jobs-hot')) return;
      pendingActions.add('jobs-hot');
      try {
        const latest = await json('/api/providers/' + encodeURIComponent(endpoint));
        const entry = structuredClone(latest.entry);
        const nextJobs = {};
        for (const [k] of JOB_DEFS) nextJobs[k] = jobCheckboxes.get(k)?.checked === true;
        entry.options = { ...entry.options, jobs: nextJobs };
        detail = assertResult(await json('/api/providers/' + encodeURIComponent(endpoint) + '/save', { name: endpoint, entry, expectedRevision: latest.revision }));
        await call('jobs.configure', []);
        dirty = false; touched.clear(); base = null; fieldSignature = '';
        await refresh(true);
        const label = JOB_DEFS.find(([k]) => k === toggledKey)?.[1] ?? toggledKey;
        report('任务开关已热生效：' + label + '。');
        record('热更新任务开关', toggledKey + '=' + String(nextJobs[toggledKey]));
      } catch (error) {
        if (error?.status === 409) conflict = true;
        fail(error, '热更新任务开关');
      } finally {
        pendingActions.delete('jobs-hot');
        updateActions();
      }
    }

    const saveLabel = providerPage ? '填入连接草稿（宿主统一保存）' : '保存账号和模型';
    async function saveConfigFlow() {
      await run(save, 'save', saveLabel, async () => {
        if (conflict) throw userError('先读取最新版本并重新确认候选。');
        const pool = selectionPool();
        const entry = applyFields(structuredClone(providerPage ? snapshot?.editor?.values ?? detail?.entry ?? { spec: {}, options: {} } : (base ?? detail)?.entry ?? {}));
        entry.spec = { ...entry.spec, model: model.value.trim() }; entry.options = { ...entry.options, pool };
        if (!providerPage) {
          if (!detail) throw userError('请先创建 WorkBuddy 端点，再保存设置。');
          if (!snapshot?.accounts?.some(row => pool.memberAccountIds.includes(row.id) && row.state === 'ready' && snapshot.catalogs?.some(catalog => catalog.accountId === row.id && catalog.models.some(item => item.id === entry.spec.model)))) throw userError('请先登录并刷新本账号目录，选择已返回的模型。');
        }
        if (!await ui.confirm({ title: providerPage ? '填入连接草稿' : '保存账号池和模型设置', body: '端点「' + endpoint + '」：模型 ' + (detail?.entry.spec?.model || '未设置') + ' → ' + (entry.spec.model || '未设置') + (entry.options?.fallbackModels?.length ? '（备选降级 ' + entry.options.fallbackModels.length + ' 个）' : '') + '；' + pool.memberAccountIds.length + ' 个池成员，' + (pool.mode === 'manual' ? '手选「' + aliasFor(pool.manualAccountId) + '」' : '自动选号') + '。' + (providerPage ? '本次仅填入草稿，宿主保存后' : '保存后') + '影响后续请求。自动签到或领奖开关启用后会领取奖励。' })) return;
        if (providerPage) {
          const values = {}; for (const path of touched) values['providers.' + endpoint + '.' + path] = atPath(entry, path);
          values['providers.' + endpoint + '.options.pool'] = pool;
          if (touched.has('options.fallbackModels') || entry.options?.fallbackModels !== undefined) {
            values['providers.' + endpoint + '.options.fallbackModels'] = entry.options.fallbackModels ?? [];
          }
          await ctx.setConfig('llm.workbuddy-native.' + endpoint + '.native', values);
          submittedDraft = Object.fromEntries(Object.entries(values).map(([path, value]) => [path.slice(('providers.' + endpoint + '.').length), value]));
          dirty = false; touched.clear(); base = null; pendingDraft = true;
          report('已填入连接草稿；请使用宿主“保存”统一提交。主供应商没有自动切换。'); record(saveLabel, '已填入草稿，等待宿主保存');
        } else {
          try { detail = assertResult(await json('/api/providers/' + encodeURIComponent(endpoint) + '/save', { name: endpoint, entry, expectedRevision: (base ?? detail).revision })); }
          catch (error) { conflict = error.status === 409; throw error; }
          dirty = false; base = null; touched.clear(); fieldSignature = ''; poolSignature = '';
          report('已生效：' + detail.entry.spec.model + '；后续请求使用新设置。'); record(saveLabel, '设置已保存'); await refresh(true);
        }
      });
    }
    const save = button(saveLabel, () => saveConfigFlow(), 'primary');

    const confirm = button('读取最新版本并重新确认候选', () => run(confirm, 'read-latest', '读取最新版本并重新确认候选', async () => {
      detail = await json('/api/providers/' + encodeURIComponent(endpoint)); base = structuredClone(detail); conflict = false;
      report('已读取最新版本；候选已保留，请核对后再次点击保存。');
    }));
    confirm.hidden = providerPage; selection.append(save, confirm);

    const createEndpointBtn = button('一键创建 WorkBuddy 端点', () => run(createEndpointBtn, 'create-endpoint', '一键创建 WorkBuddy 端点', async () => {
      const readyIds = (snapshot?.accounts ?? []).filter(a => a.state === 'ready').map(a => a.id);
      const firstModel = model.value.trim() || snapshot?.catalogs?.flatMap(c => c.models)?.[0]?.id || 'glm-4.7';
      if (!await ui.confirm({ title: '一键创建 WorkBuddy 端点', body: '将创建端点「' + endpoint + '」（地域 ' + (fields.get('options.region')?.value || 'cn') + '，初始模型 ' + firstModel + '，池成员 ' + readyIds.length + ' 个）。创建后不会自动切换当前主供应商。' })) return;
      const entry = {
        kind: 'workbuddy-native',
        baseUrl: 'https://copilot.tencent.com/v2',
        multimodal: false,
        spec: { model: firstModel, thinking: false },
        options: {
          region: fields.get('options.region')?.value || 'cn',
          pool: { mode: 'auto', memberAccountIds: readyIds },
          wire: { profile: 'balanced' },
        },
      };
      detail = assertResult(await json('/api/providers', { name: endpoint, entry }));
      fieldSignature = ''; poolSignature = '';
      report('已创建端点「' + endpoint + '」。'); record('创建 WorkBuddy 端点', endpoint);
      await refresh(true);
    }), 'primary');

    async function activateEndpoint(node, label) {
      await run(node, 'activate', label, async () => {
        if (dirty || pendingDraft || snapshot?.editor?.editing) throw userError('先由宿主保存连接草稿，再显式激活已保存的端点。');
        const latest = await json('/api/providers'), row = latest.providers?.find(value => value.id === endpoint);
        if (row?.readiness?.state !== 'ready') throw userError('此端点尚不可用，请先检查账号与模型。');
        if (!await ui.confirm({ title: '显式激活 WorkBuddy', body: '将当前主供应商从「' + latest.active + '」切换到「' + endpoint + '」。已有会话的绑定仍需在正常对话中核对。' })) return;
        assertResult(await json('/api/providers/' + encodeURIComponent(endpoint) + '/activate', {}));
        report('激活请求成功；已热切换主供应商为「' + endpoint + '」。'); record(label, '激活请求成功'); await refresh(true);
      });
    }

    const switchToWorkBuddyBtn = button('一键切换桌宠到 WorkBuddy', () => activateEndpoint(switchToWorkBuddyBtn, '一键切换桌宠到 WorkBuddy'), 'primary');
    const activateLabel = '设为当前主供应商（显式激活）';
    const activate = button(activateLabel, () => activateEndpoint(activate, activateLabel));
    deploymentActions.append(createEndpointBtn, switchToWorkBuddyBtn, activate);

    async function removeLocalAccount(reset, node, label, targetAccountId = accountTarget.value) {
      await run(node, 'account.delete', label, async () => {
        let detached = false;
        try {
          if (providerPage || dirty || pendingDraft) throw userError('请先保存草稿，再到 World 页执行本地退出/删除。');
          const accountId = targetAccountId; if (!reset && !accountId) throw userError('请选择要删除的本地账号。');
          if (!await ui.confirm({ title: label, danger: true, body: '端点「' + endpoint + '」' + (reset ? '全部本地账号' : '账号「' + aliasFor(accountId) + '」') + '：先解除账号池引用，再取消在途请求并删除本地密文和元数据。保留桌面来源文件，不注销远端账号。' })) return;
          const latest = await json('/api/providers/' + encodeURIComponent(endpoint)), entry = structuredClone(latest.entry), pool = entry.options?.pool ?? { mode: 'manual', memberAccountIds: [] };
          const next = { ...pool, memberAccountIds: reset ? [] : (pool.memberAccountIds ?? []).filter(id => id !== accountId) };
          if (reset || next.manualAccountId === accountId) delete next.manualAccountId;
          entry.options = { ...entry.options, pool: next };
          detail = assertResult(await json('/api/providers/' + encodeURIComponent(endpoint) + '/save', { name: endpoint, entry, expectedRevision: latest.revision })); detached = true;
          assertResult(await call('account.delete', [{ ...(reset ? { reset: true } : { accountId }), expectedRevision: detail.revision }]));
          await refresh(true); report('本端点本地账号已删除；可重新查找并显式导入账号。'); record(label, '本地账号已删除');
        } catch (error) { if (detached) error.userMessage = '池引用已解除，但本地删除未成功；请运行诊断后重试。'; throw error; }
      });
    }

    const removeAccount = button('退出并删除本地账号', () => removeLocalAccount(false, removeAccount, '退出并删除本地账号'), 'danger');
    const resetAccounts = button('重置损坏的本地账号存储', () => removeLocalAccount(true, resetAccounts, '重置损坏的本地账号存储'), 'danger');
    removeAccount.hidden = resetAccounts.hidden = providerPage; dangerActions.append(removeAccount, resetAccounts);

    const doctor = button('只读诊断', () => run(doctor, 'doctor', '只读诊断', async () => {
      const value = assertResult(await call('doctor', [], true)); diagnose.textContent = safeJson(value); doctorTable.update(value.checks);
      const checks = value.checks ?? [], pass = checks.filter(row => row.status === 'ok').length;
      doctorSummary.textContent = '已完成 ' + checks.length + ' 项检查，' + pass + ' 项正常，其余请逐项核对。'; report('只读诊断已完成。'); record('只读诊断', doctorSummary.textContent);
    })); doctorActions.append(doctor);

    const refreshButton = button('刷新状态', () => run(refreshButton, 'refresh', '刷新状态', async () => { const ok = await refresh(); if (ok) { report('本地状态已更新。'); record('刷新状态', '已更新'); } }));
    heroTools.append(healthBadge, refreshButton, syncText);

    function updateActions() {
      const blocked = !snapshot?.enabled || !detail || (providerPage && (dirty || pendingDraft || snapshot?.editor?.editing));
      for (const [node, method] of actionButtons) node.disabled = blocked || pendingActions.has(method) || pendingActions.has('account.delete') || pendingActions.has('save');
      for (const btn of rowActionButtons) btn.disabled = blocked || pendingActions.has('account.delete') || pendingActions.has('save');
      login.disabled ||= !snapshot?.native?.canLogin; scanImports.disabled ||= !snapshot?.native?.encryptionAvailable;
      importDesktop.disabled ||= !snapshot?.native?.encryptionAvailable || !importChoice.value;
      importAllBtn.disabled ||= !snapshot?.native?.encryptionAvailable;
      syncDesktopBtn.disabled ||= !snapshot?.native?.encryptionAvailable;
      openTransferBtn.disabled = !snapshot?.enabled || !detail || !snapshot?.native?.encryptionAvailable;
      for (const node of [renameAccount, catalog, refreshBusyBtn, credits, activityRead, priceRead, benefitClaim]) node.disabled ||= !accountTarget.value;
      applyJobs.disabled ||= dirty || pendingDraft;
      const hasPoolMembers = Boolean(detail?.entry.options?.pool?.memberAccountIds?.length);
      for (const btn of [checkinAll, growthActivityAll, growthAll, benefitsAll]) btn.disabled ||= !hasPoolMembers;
      queueRead.disabled ||= !queueChoice.value;
      const mutating = ['save', 'account.delete', 'activate', 'read-latest', 'create-endpoint', 'jobs-hot'].some(key => pendingActions.has(key));
      removeAccount.disabled = providerPage || dirty || pendingDraft || !snapshot?.enabled || !detail || !accountTarget.value || mutating;
      resetAccounts.disabled = providerPage || dirty || pendingDraft || !snapshot?.enabled || !detail || !snapshot?.accountStoreError || mutating;
      const deployed = deployment?.providers?.find(row => row.id === endpoint);
      createEndpointBtn.hidden = providerPage || Boolean(detail || deployed);
      createEndpointBtn.disabled = mutating || !snapshot?.enabled;
      const canActivate = !(mutating || dirty || pendingDraft || snapshot?.editor?.editing || !snapshot?.enabled || !deployed || deployed.active || deployed.readiness?.state !== 'ready');
      activate.disabled = !canActivate;
      switchToWorkBuddyBtn.hidden = !deployed || deployed.active;
      switchToWorkBuddyBtn.disabled = !canActivate;
      save.disabled = !snapshot || (!providerPage && !detail) || conflict || mutating || pendingActions.has('login') || pendingActions.has('import-desktop');
      confirm.disabled = !conflict || mutating; doctor.disabled = pendingActions.has('doctor'); refreshButton.disabled = refreshing || pendingActions.has('refresh');
      installCompanionBtn.disabled = pendingActions.has('install-companion') || refreshing;
      accountTarget.disabled = !snapshot?.accounts?.length || pendingActions.size > 0; importChoice.disabled = pendingActions.has('import-desktop');
      const formBusy = !lastSync || mutating;
      for (const node of [...fields.values(), model, known, manualChoice, fallbackPick, fallbackManual]) node.disabled = formBusy;
      addFallbackBtn.disabled = formBusy;
      for (const controls of memberControls.values()) { controls.enabled.disabled = formBusy; controls.priority.disabled = formBusy; }
      const curModel = activeModelId();
      for (const [id, btn] of modelPickButtons) {
        const isCurrent = id === curModel;
        btn.textContent = isCurrent ? '当前使用中' : '设为当前模型';
        btn.classList.toggle('is-primary', isCurrent);
        btn.classList.toggle('is-current-model', isCurrent);
        btn.disabled = formBusy || isCurrent;
      }
      for (const btn of fallbackRowButtons) btn.disabled = formBusy;
      for (const btn of fallbackChainButtons) {
        if (formBusy) btn.disabled = true;
      }
      draftTitle.textContent = conflict ? '配置发生冲突' : dirty ? '有未保存的更改' : pendingDraft ? '等待宿主保存草稿' : '设置已同步';
      draftHelp.textContent = conflict ? '候选已保留。读取最新版本，核对后再保存。' : pendingDraft ? '请点击宿主的「保存」完成提交，提交前操作按钮暂停使用。' : '账号池、模型、请求参数与任务开关一起保存，影响后续请求。';
      draftBar.classList.toggle('is-dirty', dirty || pendingDraft); draftBar.classList.toggle('is-conflict', conflict);
    }

    function options(node, rows, blankLabel, desired) {
      const signature = JSON.stringify(rows); if (node._wbOptions !== signature) {
        node._wbOptions = signature; node.replaceChildren();
        const blank = h('option', null, blankLabel); blank.value = ''; node.append(blank);
        for (const [id, label] of rows) { const option = h('option', null, safeText(label)); option.value = id; node.append(option); }
      }
      node.value = rows.some(([id]) => id === desired) ? desired : '';
    }

    function renderTarget() {
      if (!snapshot) return;
      const account = snapshot.accounts?.find(row => row.id === accountTarget.value);
      creditText.textContent = account ? '当前账号「' + safeText(account.alias) + '」：积分 ' + formatCredits(account.credits?.total) + ' · 更新于 ' + time(account.credits?.asOf) + (account.credits?.lastError ? ' · 最近刷新失败，请查看明细' : '') : '添加账号后可刷新积分。';
      const models = [...new Map((snapshot.catalogs ?? []).filter(row => row.accountId === accountTarget.value).flatMap(row => row.models).map(row => [row.id, row])).values()];
      options(known, models.map(row => [row.id, row.displayName || row.id]), '从本账号已读目录选择', model.value);
      options(fallbackPick, models.filter(row => row.id !== activeModelId() && !fallbackModels.includes(row.id)).map(row => [row.id, row.displayName || row.id]), '从目录选择备选模型', fallbackPick.value);
      fallbackRowButtons.length = 0;
      modelPickButtons.clear();
      modelTable.update(models, false, JSON.stringify({ models, busyLevels: snapshot.busyLevels, selected: detail?.entry?.spec?.model, draftModel: model.value, fallbackModels }));
      renderFallbackChain();
      const price = snapshot.prices?.find(row => row.accountId === accountTarget.value);
      priceStateText.textContent = price ? '更新时间：' + time(price.asOf) + (price.stale ? ' · 缓存待刷新' : '') + (price.lastError ? ' · 最近刷新失败，请查看明细' : '') : '尚未刷新此账号的倍率。';
      priceTable.update(price?.models);
      const activity = snapshot.activities?.accounts?.find(row => row.accountId === accountTarget.value);
      const activitySignature = safeJson(activity); if (activityState._wbValue !== activitySignature) {
        activityState._wbValue = activitySignature; activityState.replaceChildren();
        for (const [key, titleText] of [['checkin', '今日签到'], ['growth', '成长奖励'], ['compensation', '补偿福利'], ['gift', '赠礼福利']]) {
          const value = activity?.[key], tile = h('div', 'wb-activity');
          const caption = !value ? '尚未读取' : value.stale ? '待刷新' : value.state !== 'known' ? stateText(value.state) : key === 'checkin' ? value.todayCheckedIn ? '今日已签到' : value.active ? '可签到' : '未开放' : key === 'growth' ? (value.tiers ?? []).filter(row => row.state === 'available').length + ' 档可领取' : value.claimed ? '已领取' : value.active ? '可领取' : '未开放';
          tile.append(h('span', 'wb-muted', titleText), h('strong', null, caption)); activityState.append(tile);
        }
      }
    }

    function renderSummary() {
      const accounts = snapshot.accounts ?? [];
      const memberIds = detail?.entry?.options?.pool?.memberAccountIds;
      const scopeAccounts = Array.isArray(memberIds) && memberIds.length ? accounts.filter(a => memberIds.includes(a.id)) : accounts;
      let totalCredits = 0, knownCreditsCount = 0, riskCredits = 0, earliestDeadline = Infinity;
      const now = Date.now();
      for (const acc of scopeAccounts) {
        const c = acc.credits;
        if (c && Number.isFinite(c.total)) { totalCredits += c.total; knownCreditsCount++; }
        const r = (c?.expiringSoon ?? 0) + (c?.resettingSoon ?? 0);
        if (r > 0) {
          riskCredits += r;
          earliestDeadline = Math.min(earliestDeadline, c.nearestExpiryMs ?? Infinity, c.nearestResetMs ?? Infinity);
        }
      }
      summaryBoxes.get('credits').val.textContent = knownCreditsCount ? formatCredits(totalCredits, { locale: true }) : '未知';
      summaryBoxes.get('credits').sub.textContent = '统计范围：' + knownCreditsCount + ' / ' + scopeAccounts.length + ' 个已读取积分账号';
      summaryBoxes.get('atRisk').val.textContent = riskCredits > 0 ? formatCredits(riskCredits, { locale: true }) + ' 积分' : '无预警';
      summaryBoxes.get('atRisk').sub.textContent = riskCredits > 0 && Number.isFinite(earliestDeadline)
        ? '最近将于 ' + formatDuration(earliestDeadline - now) + ' 后过期/重置'
        : '72 小时内无即将过期/重置积分';
      summaryBoxes.get('atRisk').box.classList.toggle('is-warn-box', riskCredits > 0);

      summaryBoxes.get('incumbent').val.textContent = snapshot.lastSuccessfulAccountId ? aliasFor(snapshot.lastSuccessfulAccountId) : (snapshot.nextCandidateAccountId ? aliasFor(snapshot.nextCandidateAccountId) : '未选出');
      summaryBoxes.get('incumbent').sub.textContent = snapshot.nextCandidateAccountId ? '下一候选：' + aliasFor(snapshot.nextCandidateAccountId) : '请添加并勾选池成员';

      const dd = snapshot.activities?.daydone ?? {};
      const totalScope = scopeAccounts.length || 0;
      const doneCount = (k) => Array.isArray(dd[k]) ? dd[k].filter(id => scopeAccounts.some(a => a.id === id)).length : 0;
      summaryBoxes.get('daily').val.textContent = totalScope ? ('签到 ' + doneCount('checkin') + '/' + totalScope + ' · 活跃 ' + doneCount('growthActivity') + '/' + totalScope) : '暂无池成员';
      summaryBoxes.get('daily').sub.textContent = totalScope ? ('里程碑 ' + doneCount('growthRedeem') + '/' + totalScope + ' · 福利 ' + doneCount('compensation') + '/' + totalScope) : '日期 ' + (dd.day ?? '今日');

      const audits = snapshot.attemptAudit ?? [];
      const failCount = audits.filter(a => a.outcome && a.outcome !== 'completed' && a.outcome !== 'ok').length;
      const latestAudit = audits.at(-1);
      summaryBoxes.get('attempts').val.textContent = audits.length ? ('共 ' + audits.length + ' 次 · 异常 ' + failCount) : '暂无记录';
      summaryBoxes.get('attempts').sub.textContent = latestAudit ? ('最近：' + aliasFor(latestAudit.accountId) + ' · ' + stateText(latestAudit.outcome ?? latestAudit.state ?? 'unknown')) : '进程内尚无请求尝试';
    }

    function render() {
      const accounts = snapshot.accounts ?? [], deployed = deployment?.providers?.find(row => row.id === endpoint);
      title.textContent = (snapshot.enabled ? 'World 已运行' : 'World 已停止') + ' · ' + endpoint + ' · PID ' + snapshot.process.pid + ' / ' + snapshot.process.type;
      healthBadge.textContent = snapshot.ready ? '连接可用' : '需要配置'; healthBadge.classList.toggle('is-loading', false); healthBadge.classList.toggle('is-bad', false); healthBadge.classList.toggle('is-ok', Boolean(snapshot.ready)); healthBadge.classList.toggle('is-warn', !snapshot.ready);
      syncText.textContent = '最近同步 ' + time(lastSync);
      const warningText = [
        snapshot.accountStoreError ? '本地账号存储读取失败，请先运行诊断；必要时使用账号页的存储修复操作。' : '',
        snapshot.catalogError ? '模型目录缓存读取失败，请在模型页刷新所选账号目录。' : '',
        snapshot.healthError ? '积分缓存读取失败，请重新刷新账号积分。' : '',
        snapshot.priceError ? '倍率缓存读取失败，请在任务页重新刷新。' : '',
        snapshot.lastError ? '最近一次请求未完成。' + (ERROR_TEXT[typeof snapshot.lastError === 'string' ? snapshot.lastError : snapshot.lastError.kind] ?? '请在诊断中查看错误细节。') : '',
        !snapshot.native.encryptionAvailable ? '系统加密暂不可用，登录与导入已停用。' : '',
      ].filter(Boolean);
      warnings.hidden = warningText.length === 0;
      if (warningList._wbText !== JSON.stringify(warningText)) { warningList._wbText = JSON.stringify(warningText); warningList.replaceChildren(...warningText.map(text => h('li', null, text))); }
      metricValues.get('World 状态').textContent = snapshot.enabled ? '运行中' : '已停止'; metricValues.get('连接可用性').textContent = snapshot.ready ? '可用' : '暂不可用';
      metricValues.get('可用本地账号').textContent = accounts.filter(row => row.state === 'ready').length + ' / ' + accounts.length;
      metricValues.get('已保存模型').textContent = (detail?.entry.spec?.model || '未设置') + (detail?.entry.options?.fallbackModels?.length ? '（备选 ' + detail.entry.options.fallbackModels.length + '）' : '');
      renderSummary();

      const compState = companionTarget();
      if (!compState || (!compState.missing && !compState.pendingRestart && !compState.mismatch)) {
        companionCard.hidden = true;
      } else {
        companionCard.hidden = false;
        if (compState.missing) {
          companionMessage.textContent = providerPage
            ? '当前以单包 Provider 模式运行，对话、扫码登录、防失联模型链与任务开关已完整可用；如需左侧『World · WorkBuddy 原生』入口及只读诊断工具，可按需一键补装「' + compState.companionPkg + '」。'
            : '尚未检测到配套 Provider 扩展「' + compState.companionPkg + '」。仅安装 World 包时管理台可用，但模型选择器里不会出现 WorkBuddy 原生供应商；点击下方按钮即可一键补装。';
          companionCard.classList.toggle('wb-warning-card', !providerPage);
          installCompanionBtn.hidden = false;
          installCompanionBtn.textContent = providerPage ? '一键补装配套 World 扩展' : '一键补装配套 Provider 扩展';
        } else if (compState.mismatch) {
          companionMessage.textContent = '检测到双包版本不一致（本包 ' + compState.selfVer + ' / 配套包 ' + compState.compVer + '）。建议一键同步后再重启 Coopanion，防止接口契约不匹配。';
          companionCard.classList.toggle('wb-warning-card', true);
          installCompanionBtn.hidden = false;
          installCompanionBtn.textContent = '一键同步配套扩展版本（' + compState.selfVer + '）';
        } else {
          companionMessage.textContent = '配套扩展「' + compState.companionPkg + '」已安装或已更新（' + (compState.compVer || '已就绪') + '），请重启 Coopanion 使扩展生效。';
          companionCard.classList.toggle('wb-warning-card', !providerPage);
          installCompanionBtn.hidden = true;
        }
      }

      nextMessage.textContent = !snapshot.enabled ? '先在宿主中启用 WorkBuddy World，再添加账号。' : !detail ? '点击下方「一键创建 WorkBuddy 端点」（或在供应商设置页创建端点），再添加账号。' : !accounts.length ? '先在「账号池」扫码登录或一键导入本机账号，再加入账号池并刷新模型目录。' : !snapshot.ready ? '请核对账号池、账号地域和模型目录；需要时运行只读诊断。' : !deployed?.active ? '连接已经可用。点击「一键切换桌宠到 WorkBuddy」即可热切换主供应商。' : '当前连接已就绪。可以管理账号、调整模型，或执行每日签到与任务。';
      endpointState.textContent = '当前主供应商：' + (deployment?.active ?? '未知') + '\n此端点：' + (!deployed ? '未配置' : deployed.active ? '当前主供应商' : '已配置但未激活') + '\n连接配置：' + stateText(snapshot.configuration?.state) + ' · 连接可用性：' + stateText(snapshot.availability?.state);
      const success = snapshot.generation?.lastSuccess;
      successText.textContent = success ? time(success.at) + ' · 请求模型 ' + safeText(success.model) + ' · 账号「' + aliasFor(snapshot.lastSuccessfulAccountId) + '」' + (success.switchedFromModel ? '（已由 ' + safeText(success.switchedFromModel) + ' 自动降级：' + stateText(success.modelFailoverReason) + '）' : '') : '本进程尚未观察到成功生成；不代表历史上从未成功。';
      evidence.textContent = safeJson({ lastSuccess: success, lastModelId: snapshot.lastModelId, preferredAccount: detail?.entry.options?.pool?.manualAccountId, lastSuccessfulAccountId: snapshot.lastSuccessfulAccountId, nextCandidateAccountId: snapshot.nextCandidateAccountId, inFlight: snapshot.inFlight });
      const oldTarget = accountTarget.value;
      options(accountTarget, accounts.map(row => [row.id, row.alias + ' · ' + stateText(row.state)]), accounts.length ? '请选择操作账号' : '尚无本地账号', accounts.some(row => row.id === oldTarget) ? oldTarget : accounts[0]?.id ?? '');
      const oldQueue = queueChoice.value, queues = snapshot.queues ?? [];
      options(queueChoice, queues.map(row => [row.localRequestId, row.modelId + ' · ' + stateText(row.state)]), queues.length ? '请选择一个排队请求' : '暂无排队请求', queues.some(row => row.localRequestId === oldQueue) ? oldQueue : queues[0]?.localRequestId ?? '');

      const memberRows = accounts.filter(row => memberControls.has(row.id));
      memberTable.update(memberRows, false, JSON.stringify({ memberRows, cooldowns: snapshot.cooldowns }));
      queueTable.update(queues);
      dailyAccountTable.update(accounts, false, JSON.stringify({ accounts: accounts.map(a => [a.id, a.alias, a.region, a.enterpriseId]), activities: snapshot.activities }));
      progressTable.update(snapshot.activities?.progress);
      capabilities.textContent = snapshot.native.canLogin ? '网页扫码登录可用（自动生成离线二维码与外部链接）；也可一键导入本机已有登录态。' : '当前宿主不支持 WorkBuddy 浏览器登录；请使用一次性本机账号导入。';
      loginState.textContent = '登录进度：' + stateText(snapshot.login?.phase) + (snapshot.login?.error ? ' · 未完成，请查看日志与诊断' : '');
      batchScope.textContent = savedScope(); jobsState.textContent = '后台任务：' + (snapshot.jobs?.enabled ? '已启用' : '未启用') + ' · 下次运行：' + (snapshot.jobs?.nextRunAt ? time(snapshot.jobs.nextRunAt) : '未安排');
      poolRaw.textContent = safeJson({ accounts, pool: detail?.entry.options?.pool, cooldowns: snapshot.cooldowns });
      rewardsRaw.textContent = safeJson({ jobs: snapshot.jobs, activities: snapshot.activities, prices: snapshot.prices });
      runtimeRaw.textContent = safeJson({ configuration: snapshot.configuration, availability: snapshot.availability, deployment: snapshot.deployment, hostReadiness: deployed?.readiness, native: snapshot.native, process: snapshot.process, login: snapshot.login, inFlight: snapshot.inFlight, queues, attemptAudit: snapshot.attemptAudit, jobs: snapshot.jobs, errors: { last: snapshot.lastError, accounts: snapshot.accountStoreError, catalog: snapshot.catalogError, health: snapshot.healthError, prices: snapshot.priceError } });
      auditTable.update([
        ...(snapshot.attemptAudit ?? []).map(row => ({
          label: aliasFor(row.accountId) + ' / ' + (row.model ?? row.modelId ?? '请求'),
          state: row.outcome ?? row.state ?? row.kind,
          badgeText: stateText(row.outcome ?? row.state ?? row.kind) + (row.kind && row.outcome !== row.kind ? ' (' + safeText(row.kind) + ')' : ''),
          extra: (row.elapsedMs != null ? row.elapsedMs + 'ms' : '—') + (row.attempt != null ? ' · 第 ' + row.attempt + ' 次' : '') + (row.switchedFromModel ? ' · 降级自 ' + safeText(row.switchedFromModel) : ''),
          at: row.at ?? row.startedAt,
        })).reverse(),
        ...(snapshot.jobs?.states ?? []).map(row => ({
          label: '后台任务 · ' + (row.key ?? row.kind ?? 'job'),
          state: row.state,
          badgeText: stateText(row.state),
          extra: row.failures ? '失败次数 ' + row.failures : '正常',
          at: row.lastSuccessAt ?? row.lastAttemptAt,
        })),
      ]);
      renderTarget();
      renderModals();
      updateActions();
    }

    function refresh(afterAction = false) {
      if (signal.aborted) return Promise.resolve(false);
      if (refreshTask) return afterAction ? refreshTask.then(() => refresh()) : refreshTask;
      timer?.dispose(); timer = null; refreshing = true; refreshButton.disabled = true;
      refreshTask = (async () => {
        try {
          const nextSnapshot = await call('snapshot', [], true);
          if (signal.aborted) return false;
          const nextEndpoint = !providerPage && nextSnapshot.endpoint ? nextSnapshot.endpoint : endpoint;
          const nextDeployment = await json('/api/providers');
          const nextExtensions = await json('/api/extensions').catch(() => null);
          let next = null; try { next = await json('/api/providers/' + encodeURIComponent(nextEndpoint)); } catch (error) { if (error.status !== 404) throw error; }
          if (signal.aborted) return false;
          snapshot = nextSnapshot; deployment = nextDeployment; extensionsInfo = nextExtensions; endpoint = nextEndpoint;
          if (dirty && detail && next?.revision !== detail.revision) { conflict = true; report('当前已生效选择已变化；本地候选尚未生效。请读取最新版本并重新确认。', true); }
          detail = next;
          if (pendingDraft && !snapshot.editor?.editing && detail && Object.entries(submittedDraft ?? {}).every(([path, value]) => JSON.stringify(atPath(detail.entry, path)) === JSON.stringify(value))) { pendingDraft = false; submittedDraft = null; }
          if (!dirty && !pendingDraft) { const displayed = providerPage ? snapshot.editor?.values ?? detail?.entry : detail?.entry; loadFields(displayed ?? {}); loadPool(displayed ?? {}); }
          if (loadState !== 'ready') { loadState = 'ready'; for (const list of listViews) list.paint(); }
          lastSync = Date.now(); render();
          if (!snapshot.native.encryptionAvailable) report('系统加密不可用；请运行只读诊断，登录与导入暂时停用。', true);
          else if (!detail) report(providerPage ? '新端点：填入模型及设置后，点击底部按钮填入草稿，再由宿主保存连接。' : '请点击「一键创建 WorkBuddy 端点」或在供应商设置页创建端点。');
          else if (note.textContent === '正在读取本地状态…' || feedback._wbSyncFailed) { report('本地状态已同步。'); feedback._wbSyncFailed = false; }
          return true;
        } catch (error) {
          if (!signal.aborted) {
            fail(error, '状态同步中断'); feedback._wbSyncFailed = true;
            syncText.textContent = lastSync ? '同步失败 · 保留 ' + time(lastSync) + ' 的状态' : '加载失败 · 点击「刷新状态」重试';
            healthBadge.textContent = '同步失败'; healthBadge.classList.toggle('is-loading', false); healthBadge.classList.add('is-bad');
            if (!lastSync) { loadState = 'error'; for (const list of listViews) list.paint(); for (const value of metricValues.values()) value.textContent = '未读取'; title.textContent = '状态读取失败'; nextMessage.textContent = '暂时无法读取连接状态，请点击右上角「刷新状态」重试。'; }
          }
          return false;
        } finally {
          refreshing = false; refreshTask = null; updateActions();
          const pollMs = snapshot?.login?.phase === 'waiting' ? 1500 : 3000;
          if (!signal.aborted && snapshot?.enabled) timer = ctx.timeout(() => void refresh(), pollMs);
        }
      })(); return refreshTask;
    }

    updateActions();
    window.addEventListener('focus', () => void refresh(), { signal });
    ctx.own({ dispose: () => timer?.dispose() });
    void refresh();
  },
};

export default { panels: { status: panel } };
export { encodeQrMatrix };
