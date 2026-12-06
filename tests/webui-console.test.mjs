import test from 'node:test';
import assert from 'node:assert/strict';
import { mountPanel, panelFixture } from './webui-harness.mjs';
import { encodeQrMatrix } from '../src/webui/client.js';

function descendants(node, visible = false) {
  if (visible && node.hidden) return [];
  return [node, ...node.children.flatMap(child => descendants(child, visible))];
}
const has = (node, cls) => node.classes.has(cls);
const byText = (panel, text) => panel.nodes.find(node => node.textContent === text);
function route(data, extra) {
  return async request => {
    const result = await extra?.(request); if (result !== undefined) return result;
    return request.path === '/api/providers' ? data.list : request.path.includes('/snapshot?') ? data.snapshot : data.detail;
  };
}

test('console has five named, described sections and linked keyboard tabs', async t => {
  const panel = await mountPanel(t, route(panelFixture()));
  const tabs = panel.nodes.filter(node => node.attributes.role === 'tab');
  assert.deepEqual(tabs.map(node => node.textContent), ['概览', '账号池', '模型与请求', '签到与任务', '日志与诊断']);
  const sections = panel.nodes.filter(node => node.attributes.role === 'tabpanel');
  for (const tab of tabs) {
    const section = sections.find(node => node.attributes.id === tab.attributes['aria-controls']);
    assert.ok(section); assert.equal(section.attributes['aria-labelledby'], tab.attributes.id);
    assert.ok(section.children[0].children.some(node => node.tagName === 'h2' && node.textContent === tab.textContent));
    assert.ok(section.children[0].children.some(node => node.tagName === 'p' && node.textContent.length > 15));
  }
  assert.equal(sections.filter(node => !node.hidden).length, 1); assert.equal(tabs[0].attributes['aria-selected'], 'true');
  await panel.button('账号池').click();
  assert.equal(sections[1].hidden, false); assert.equal(sections[0].hidden, true);
  let prevented = false;
  tabs[1].listeners.get('keydown')({ key: 'End', preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.equal(tabs[4].attributes['aria-selected'], 'true');
  tabs[4].listeners.get('keydown')({ key: 'Home', preventDefault() {} });
  assert.equal(tabs[0].attributes['tabindex'], '0'); assert.equal(tabs[4].attributes['tabindex'], '-1');
});

test('every attached input and select has a unique associated visible label and safe select semantics', async t => {
  const panel = await mountPanel(t, route(panelFixture()));
  const nodes = descendants(panel.root), controls = nodes.filter(node => ['input', 'select'].includes(node.tagName));
  const ids = controls.map(node => node.attributes.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const control of controls) {
    assert.ok(control.attributes.id);
    const labels = nodes.filter(node => node.tagName === 'label' && node.attributes.for === control.attributes.id);
    assert.equal(labels.length, 1); assert.ok(labels[0].textContent);
    if (control.tagName === 'select') assert.equal(control.type, 'select-one', 'select.type must remain its read-only native value');
    if (control.attributes['aria-describedby']) assert.ok(nodes.some(node => node.attributes.id === control.attributes['aria-describedby']));
  }
  for (const button of nodes.filter(node => node.tagName === 'button')) assert.equal(button.attributes.type, 'button');
});

test('English DOM errors stay in collapsed details and sensitive values are hidden', async t => {
  const data = panelFixture();
  const marker = ['sk', 'fixture-value'].join('-'), auth = ['Bearer', 'fixture-auth-value'].join(' ');
  const issue = 'Cannot set property type of #<HTMLSelectElement> ' + marker + ' ' + auth;
  const panel = await mountPanel(t, route(data, ({ path }) => path.endsWith('/models.refresh') ? { ok: false, error: { message: issue }, cacheRetained: true } : undefined));
  await panel.button('刷新本账号目录').click();
  assert.match(panel.note.textContent, /操作未完成/); assert.match(panel.note.textContent, /保留上次目录缓存/);
  assert.doesNotMatch(panel.note.textContent, /Cannot set property/);
  const details = panel.nodes.find(node => has(node, 'wb-error-details'));
  assert.equal(details.hidden, false); assert.notEqual(details.open, true);
  const pre = details.children.find(node => node.tagName === 'pre');
  assert.match(pre.textContent, /Cannot set property/); assert.match(pre.textContent, /已隐藏/);
  assert.equal(pre.textContent.includes(marker), false); assert.equal(pre.textContent.includes(auth), false);
  assert.equal(panel.button('刷新本账号目录').disabled, false);
});

test('initial read failure has a distinct retry state and recovery removes stale failure styling', async t => {
  const data = panelFixture(); let fail = true;
  const panel = await mountPanel(t, route(data, ({ path }) => {
    if (path.includes('/snapshot?') && fail) return { statusCode: 503, body: { error: 'fixture-read-failed' } };
  }));
  assert.match(panel.note.textContent, /状态同步中断/);
  assert.ok(descendants(panel.root).some(node => node.textContent === '状态读取失败'));
  assert.ok(descendants(panel.root).some(node => /点击右上角「刷新状态」重试/.test(node.textContent)));
  assert.equal(panel.button('刷新状态').disabled, false);
  fail = false; await panel.button('刷新状态').click();
  const badge = panel.nodes.find(node => has(node, 'wb-badge') && node.textContent === '连接可用');
  assert.ok(badge); assert.equal(has(badge, 'is-bad'), false); assert.equal(has(badge, 'is-loading'), false);
  assert.doesNotMatch(panel.note.textContent, /同步中断/);
  assert.equal(panel.requests.filter(row => row.method === 'POST').length, 0);
});

test('account pagination preserves selections and priorities across pages and saves the complete pool', async t => {
  const data = panelFixture(), first = data.snapshot.accounts[0];
  data.snapshot.accounts = Array.from({ length: 19 }, (_, i) => ({ ...first, id: 'fixture-account-' + i, alias: '演示账号 ' + i }));
  data.snapshot.catalogs = [{ accountId: 'fixture-account-0', models: [{ id: 'fixture-model' }] }];
  data.detail.entry.options = { pool: { mode: 'auto', memberAccountIds: ['fixture-account-0'], priority: {} } };
  let saved;
  const panel = await mountPanel(t, route(data, ({ path, body }) => {
    if (path.endsWith('/save')) { saved = body.entry; data.detail.entry = saved; return data.detail; }
  }));
  const tableRows = () => descendants(panel.root).find(node => node.tagName === 'table' && node.attributes['aria-label'] === '还没有本地账号').children.find(node => node.tagName === 'tbody').children;
  assert.equal(tableRows().length, 8);
  const checked = panel.field('池成员：演示账号 0'); checked.checked = true; await checked.emit('change');
  const next = panel.nodes.find(node => node.attributes['aria-label'] === '还没有本地账号：下一页'); await next.click();
  assert.equal(tableRows().length, 8);
  const member = panel.field('池成员：演示账号 10'); member.checked = true; await member.emit('change');
  const priority = panel.field('优先级：演示账号 10'); priority.value = '-2'; await priority.emit('input');
  await next.click(); assert.equal(tableRows().length, 3); assert.equal(next.disabled, true);
  const prev = panel.nodes.find(node => node.attributes['aria-label'] === '还没有本地账号：上一页'); await prev.click(); await prev.click();
  assert.equal(checked.checked, true); assert.equal(priority.value, '-2');
  await panel.button('保存账号和模型').click();
  assert.deepEqual(saved.options.pool.memberAccountIds, ['fixture-account-0', 'fixture-account-10']);
  assert.equal(saved.options.pool.priority['fixture-account-10'], -2);
});

test('model catalog is scoped to the selected account and polling does not replace form controls', async t => {
  const data = panelFixture();
  data.snapshot.accounts.push({ ...data.snapshot.accounts[0], id: 'fixture-account-b', alias: '第二账号' });
  data.snapshot.catalogs.push({ accountId: 'fixture-account-b', models: [{ id: 'fixture-model-b' }] });
  let snapshots = 0;
  const panel = await mountPanel(t, route(data, ({ path }) => { if (path.includes('/snapshot?')) { snapshots++; return data.snapshot; } }));
  assert.ok(panel.field('本账号模型目录').children.some(node => node.value === 'fixture-model'));
  assert.equal(panel.field('本账号模型目录').children.some(node => node.value === 'fixture-model-b'), false);
  const original = panel.field('池成员：Fixture'), before = snapshots;
  await globalThis.window.emit('focus'); await panel.settle(() => snapshots > before); await new Promise(done => setImmediate(done));
  assert.equal(panel.field('池成员：Fixture'), original); assert.equal(descendants(panel.root).includes(original), true);
  panel.field('当前本地账号').value = 'fixture-account-b'; await panel.field('当前本地账号').emit('change');
  assert.ok(panel.field('本账号模型目录').children.some(node => node.value === 'fixture-model-b'));
  assert.equal(panel.requests.filter(row => row.method === 'POST').length, 0, 'target selection must not switch the request account');
});

test('save, batch claims and account removal can all be cancelled before any mutation', async t => {
  const data = panelFixture(); data.detail.entry.options = { pool: { mode: 'manual', memberAccountIds: [data.snapshot.accounts[0].id], manualAccountId: data.snapshot.accounts[0].id } };
  const panel = await mountPanel(t, route(data));
  const confirmations = []; panel.ctx.ui.confirm = async value => { confirmations.push(value); return false; };
  panel.field('上游模型 ID').value = 'fixture-model'; await panel.field('上游模型 ID').emit('input');
  await panel.button('保存账号和模型').click();
  assert.equal(panel.requests.filter(row => row.method === 'POST').length, 0); assert.match(confirmations[0].body, /后续请求/);
  await panel.button('立即全池签到').click();
  assert.match(confirmations[1].body, /已保存的 1 个池成员：Fixture/);
  // A fresh panel is required for destructive operations while a candidate remains unsaved.
  assert.equal(panel.button('退出并删除本地账号').disabled, true);
  assert.equal(panel.requests.filter(row => row.method === 'POST').length, 0);
});

test('loading indicator and disabled flag stay active during a request, including focus polling', async t => {
  const data = panelFixture(); let release, started;
  const gate = new Promise(done => { release = done; }), begin = new Promise(done => { started = done; });
  const panel = await mountPanel(t, route(data, async ({ path }) => { if (path.endsWith('/models.refresh')) { started(); await gate; return { ok: true, result: { models: [] } }; } }));
  const button = panel.button('刷新本账号目录'), task = button.click(); await begin;
  assert.equal(button.disabled, true); assert.equal(button.attributes['aria-busy'], 'true'); assert.match(button.textContent, /正在/);
  await globalThis.window.emit('focus'); await new Promise(done => setImmediate(done)); assert.equal(button.disabled, true);
  release(); await task;
  assert.equal(button.disabled, false); assert.equal(button.attributes['aria-busy'], 'false'); assert.equal(button.textContent, '刷新本账号目录');
});

test('a revision conflict preserves candidates and requires explicit reread before another save', async t => {
  const data = panelFixture(); let posts = 0;
  const panel = await mountPanel(t, route(data, ({ path }) => { if (path.endsWith('/save')) { posts++; return { statusCode: 409, body: { error: 'fixture-conflict' } }; } }));
  panel.field('推理 effort（可选）').value = 'high'; await panel.field('推理 effort（可选）').emit('input');
  await panel.button('保存账号和模型').click();
  assert.equal(posts, 1); assert.equal(panel.button('保存账号和模型').disabled, true);
  assert.equal(panel.field('推理 effort（可选）').value, 'high'); assert.match(panel.note.textContent, /另一处修改/);
  await panel.button('读取最新版本并重新确认候选').click();
  assert.equal(panel.button('保存账号和模型').disabled, false); assert.equal(panel.field('推理 effort（可选）').value, 'high');
});

test('host save acknowledgement releases pending Provider draft without bypassing the host CAS', async t => {
  const data = panelFixture(); let editing = false;
  const panel = await mountPanel(t, route(data), { pageId: 'llm:workbuddy-native', scope: { instance: 'workbuddy-native' },
    invoke: async method => { assert.equal(method, 'snapshot'); return { ...data.snapshot, editor: { editing, values: structuredClone(data.detail.entry) } }; },
    setConfig: async (_id, values) => { editing = true; for (const [path, value] of Object.entries(values)) {
      const keys = path.slice('providers.workbuddy-native.'.length).split('.'), key = keys.pop(); let target = data.detail.entry; for (const part of keys) target = target[part] ??= {}; target[key] = value;
    } },
  });
  panel.field('推理 effort（可选）').value = 'high'; await panel.field('推理 effort（可选）').emit('input');
  await panel.button('填入连接草稿（宿主统一保存）').click();
  assert.equal(panel.button('设为当前主供应商（显式激活）').disabled, true);
  editing = false; await globalThis.window.emit('focus');
  await panel.settle(() => panel.button('设为当前主供应商（显式激活）').disabled === false);
  assert.equal(panel.requests.filter(row => row.method === 'POST').length, 0);
  assert.equal(byText(panel, '设置已同步').textContent, '设置已同步');
});

test('pending claim outcomes are reported as unverified rather than successfully claimed', async t => {
  const data = panelFixture();
  const panel = await mountPanel(t, route(data, ({ path }) => path.endsWith('/benefits.claim') ? { accountId: data.snapshot.accounts[0].id, results: [{ status: 'pending' }] } : undefined));
  await panel.button('领取所选账号福利').click();
  assert.match(panel.note.textContent, /结果待核验/); assert.doesNotMatch(panel.note.textContent, /操作成功|领取成功/);
  assert.ok(panel.nodes.find(node => has(node, 'wb-feedback')).classes.has('is-warn'));
});

test('batch errors refresh partial progress before presenting a failure with original details', async t => {
  const data = panelFixture(); data.detail.entry.options = { pool: { mode: 'auto', memberAccountIds: [data.snapshot.accounts[0].id] } };
  let snapshots = 0;
  const panel = await mountPanel(t, route(data, ({ path }) => {
    if (path.includes('/snapshot?')) { snapshots++; return data.snapshot; }
    if (path.endsWith('/daily.checkinAll')) { data.snapshot.activities = { progress: [{ accountId: data.snapshot.accounts[0].id, kind: 'checkin', status: 'failed' }] }; return { ok: false, error: { message: 'fixture-partial-batch' }, result: { results: [{ status: 'failed' }] } }; }
  }));
  const before = snapshots; await panel.button('立即全池签到').click();
  assert.ok(snapshots > before); assert.ok(descendants(panel.root).some(node => node.textContent === '失败' && has(node, 'wb-badge')));
  assert.ok(panel.note.classes.has('bad')); assert.doesNotMatch(panel.note.textContent, /操作成功/);
  const details = panel.nodes.find(node => has(node, 'wb-error-details'));
  assert.match(details.children.find(node => node.tagName === 'pre').textContent, /fixture-partial-batch/);
});

test('model and pool edits are disabled while a save confirmation is pending', async t => {
  const panel = await mountPanel(t, route(panelFixture()));
  panel.field('推理 effort（可选）').value = 'high'; await panel.field('推理 effort（可选）').emit('input');
  let resolveConfirm, begin;
  const started = new Promise(done => { begin = done; });
  panel.ctx.ui.confirm = () => new Promise(done => { resolveConfirm = done; begin(); });
  const task = panel.button('保存账号和模型').click(); await started;
  for (const label of ['上游模型 ID', '推理 effort（可选）', '池成员：Fixture', '优先级：Fixture', '手选账号']) assert.equal(panel.field(label).disabled, true);
  const picks = descendants(panel.root).filter(node => node.tagName === 'button' && ['当前使用中', '设为当前模型'].includes(node.textContent));
  assert.ok(picks.length); assert.ok(picks.every(node => node.disabled));
  resolveConfirm(false); await task;
  assert.equal(panel.field('上游模型 ID').disabled, false); assert.equal(panel.requests.filter(row => row.method === 'POST').length, 0);
});

test('read-only diagnosis reports mapped check items and never makes a mutation request', async t => {
  const data = panelFixture();
  const panel = await mountPanel(t, route(data, ({ path }) => path.includes('/doctor?') ? { checks: [{ key: 'encryption', status: 'ok', detail: 'fixture-native' }, { key: 'live-auth', status: 'unknown', detail: 'fixture-no-live-request' }] } : undefined));
  await panel.button('只读诊断').click();
  assert.ok(descendants(panel.root).some(node => node.textContent === '系统加密 / 解密后端'));
  assert.ok(descendants(panel.root).some(node => node.textContent === '在线身份验证'));
  assert.ok(descendants(panel.root).some(node => node.textContent === 'fixture-native'));
  assert.ok(descendants(panel.root).some(node => /2 项检查，1 项正常/.test(node.textContent)));
  assert.equal(panel.requests.filter(row => row.method === 'POST').length, 0);
});

test('cancelling local deletion never unlinks the pool or calls account.delete', async t => {
  const panel = await mountPanel(t, route(panelFixture())); let question;
  panel.ctx.ui.confirm = async value => { question = value; return false; };
  await panel.button('退出并删除本地账号').click();
  assert.equal(question.danger, true); assert.match(question.body, /Fixture/); assert.match(question.body, /取消在途请求/);
  assert.equal(panel.requests.filter(row => row.method === 'POST').length, 0);
});

test('account cache failure has a Chinese overview warning with details kept in diagnostics', async t => {
  const data = panelFixture(); data.snapshot.accountStoreError = 'fixture-corrupt-account-metadata';
  const panel = await mountPanel(t, route(data));
  const card = panel.nodes.find(node => has(node, 'wb-warning-card'));
  assert.equal(card.hidden, false);
  assert.ok(descendants(card).some(node => /本地账号存储读取失败/.test(node.textContent)));
  assert.equal(descendants(card).some(node => /fixture-corrupt/.test(node.textContent)), false);
  assert.equal(panel.button('重置损坏的本地账号存储').disabled, false);
});

test('a completed operation waits for an old poll and then reads a fresh post-operation snapshot', async t => {
  const data = panelFixture(); let snapshots = 0, release, start;
  const gate = new Promise(done => { release = done; }), begun = new Promise(done => { start = done; });
  const panel = await mountPanel(t, route(data, async ({ path }) => {
    if (path.includes('/snapshot?')) {
      snapshots++;
      if (snapshots === 2) { const stale = structuredClone(data.snapshot); start(); await gate; return stale; }
      return data.snapshot;
    }
    if (path.endsWith('/credits.refresh')) { data.snapshot.accounts[0].credits = { total: 888 }; return { ok: true }; }
  }));
  await globalThis.window.emit('focus'); await begun;
  const task = panel.button('刷新本账号积分').click();
  await new Promise(done => setImmediate(done)); release(); await task;
  assert.equal(snapshots, 3);
  assert.ok(descendants(panel.root).some(node => /当前账号「Fixture」：积分 888/.test(node.textContent)));
});

test('an incomplete initial sync never enables editable configuration or applies a partial snapshot', async t => {
  const data = panelFixture();
  const panel = await mountPanel(t, route(data, ({ path }) => path === '/api/providers' ? { statusCode: 503, body: { error: 'fixture-deployment-unavailable' } } : undefined));
  assert.equal(panel.button('保存账号和模型').disabled, true);
  assert.equal(panel.field('上游模型 ID').disabled, true);
  assert.equal(panel.field('选号模式').disabled, true);
  assert.equal(panel.field('当前本地账号').disabled, true);
  assert.equal(panel.field('当前本地账号').value, '');
  assert.match(panel.note.textContent, /状态同步中断/);
  assert.equal(panel.requests.filter(row => row.method === 'POST').length, 0);
});


test('pure-JS offline QR generator produces valid finder patterns across URL lengths', () => {
  for (const url of [
    'https://copilot.tencent.com/login?state=abc123',
    'https://www.workbuddy.cn/auth/callback?state=' + 'x'.repeat(180),
  ]) {
    const matrix = encodeQrMatrix(url);
    assert.ok(Array.isArray(matrix) && matrix.length >= 21);
    const n = matrix.length;
    assert.equal(matrix[0][0], 1);
    assert.equal(matrix[6][6], 1);
    assert.equal(matrix[0][n - 1], 1);
    assert.equal(matrix[n - 1][0], 1);
  }
});

test('overview creates missing endpoint via POST /api/providers and hot-switches active provider', async t => {
  const data = panelFixture();
  data.list.providers = [];
  let created = null, activated = false;
  const panel = await mountPanel(t, async ({ path, method, body }) => {
    if (path === '/api/providers' && method === 'GET') return data.list;
    if (path === '/api/providers' && method === 'POST') {
      created = body;
      data.detail.entry = body.entry;
      data.list.providers = [{ id: 'workbuddy-native', module: 'workbuddy-native', active: false, readiness: { state: 'ready' } }];
      return data.detail;
    }
    if (path === '/api/providers/workbuddy-native' && method === 'GET') {
      return created ? data.detail : { statusCode: 404, body: { error: 'not found' } };
    }
    if (path === '/api/providers/workbuddy-native/activate' && method === 'POST') {
      activated = true;
      data.list.active = 'workbuddy-native';
      data.list.providers[0].active = true;
      return { ok: true };
    }
    if (path.includes('/snapshot?')) return data.snapshot;
    return data.detail;
  });

  const createBtn = panel.button('一键创建 WorkBuddy 端点');
  assert.equal(createBtn.hidden, false);
  await createBtn.click();
  assert.equal(created.name, 'workbuddy-native');
  assert.equal(created.entry.kind, 'workbuddy-native');

  const switchBtn = panel.button('一键切换桌宠到 WorkBuddy');
  assert.equal(switchBtn.hidden, false);
  await switchBtn.click();
  assert.equal(activated, true);
});

test('OAuth login modal renders inline SVG QR code and external browser link', async t => {
  const data = panelFixture();
  data.snapshot.native.canLogin = true;
  const uri = 'https://copilot.tencent.com/login?state=fixture-qr-state';
  const panel = await mountPanel(t, route(data, ({ path }) => {
    if (path.endsWith('/login')) {
      data.snapshot.login = { phase: 'waiting', loginId: 'lid-1', verificationUri: uri, expiresAtMs: Date.now() + 300_000 };
      return data.snapshot.login;
    }
    if (path.endsWith('/cancel-login')) {
      data.snapshot.login = { phase: 'cancelled' };
      return data.snapshot.login;
    }
  }));
  await panel.button('原生网页登录').click();
  const nodes = descendants(panel.root);
  const svg = nodes.find(node => node.tagName === 'svg');
  assert.ok(svg, 'QR SVG must be rendered inline');
  const link = nodes.find(node => node.tagName === 'a' && node.attributes.href === uri);
  assert.ok(link);
  assert.equal(link.attributes.target, '_blank');
  assert.equal(link.attributes.rel, 'noreferrer');
});

test('accounts tab supports one-click import-all into pool, desktop.sync, cooldown clear and JSON transfer', async t => {
  const data = panelFixture();
  const now = Date.now();
  data.snapshot.accounts[0].source = 'dsh-vault';
  data.snapshot.accounts[0].expiresAtMs = now + 7200_000;
  data.snapshot.accounts[0].credits = { state: 'known', total: 120, expiringSoon: 30, nearestExpiryMs: now + 3600_000 };
  data.snapshot.cooldowns = [{ accountId: data.snapshot.accounts[0].id, modelId: '*', kind: 'account-rate', retryAt: now + 45_000 }];

  const called = [];
  let savedPool;
  const panel = await mountPanel(t, route(data, ({ path, body }) => {
    if (path.endsWith('/import-desktop.scan')) {
      called.push('scan');
      return {
        ok: true,
        candidates: [{
          id: 'cand-1', label: 'DSH Vault · cn · Demo', kind: 'dsh-vault', region: 'cn',
          nickname: 'Demo', uidMasked: '123****89', expiresAtMs: now + 3600_000, encrypted: false, alreadyImportedHint: false,
        }],
      };
    }
    if (path.endsWith('/import-desktop.all')) {
      called.push('import-all');
      const newAcc = { id: '00000000-0000-4000-8000-000000000002', alias: 'Demo', state: 'ready', region: 'cn', source: 'dsh-vault' };
      data.snapshot.accounts.push(newAcc);
      return { ok: true, imported: 1, updated: 0, skipped: 0, accounts: [newAcc] };
    }
    if (path.endsWith('/desktop.sync')) { called.push('sync'); return { ok: true, checked: 1, updated: 1, skipped: 0 }; }
    if (path.endsWith('/cooldown.clear')) { called.push('clear-cd'); data.snapshot.cooldowns = []; return { ok: true, remaining: 0 }; }
    if (path.endsWith('/transfer.export')) { called.push('export'); return { ok: true, region: 'cn', accounts: [{ uid: 'u1' }] }; }
    if (path.endsWith('/transfer.preview')) { called.push('preview'); return { ok: true, region: 'cn', accounts: [{ index: 0, nickname: 'N1', uidMasked: 'u1****1', regionMatch: true, valid: true }] }; }
    if (path.endsWith('/transfer.import')) { called.push('import'); return { ok: true, region: 'cn', imported: 1, updated: 0, skipped: 0 }; }
    if (path.endsWith('/save')) { savedPool = body.entry.options.pool; data.detail.entry = body.entry; return data.detail; }
  }));

  assert.ok(descendants(panel.root).some(n => /Token 过期/.test(n.textContent)));
  assert.ok(descendants(panel.root).some(n => /72h 风险：30/.test(n.textContent)));
  await panel.button('清除冷却').click();
  await panel.button('查找本机可导入账号').click();
  assert.ok(descendants(panel.root).some(n => /123\*\*\*\*89/.test(n.textContent)));
  await panel.button('一键全部导入并加入池').click();
  assert.ok(savedPool.memberAccountIds.includes('00000000-0000-4000-8000-000000000002'));
  await panel.button('同步本机最新凭证').click();

  await panel.button('JSON 导入 / 导出').click();
  await panel.button('生成导出 JSON').click();
  panel.field('账号转移导入 JSON').value = '[{"uid":"u1"}]';
  await panel.button('预览导入').click();
  await panel.button('确认导入 JSON 账号').click();

  assert.deepEqual(called, ['clear-cd', 'scan', 'import-all', 'sync', 'export', 'preview', 'import']);
});

test('models tab distinguishes timed-free/free/paid badges, refreshes busy levels, and saves multimodal + wire.profile', async t => {
  const data = panelFixture();
  data.detail.entry.spec.model = 'hy4-promo';
  data.snapshot.catalogs = [{
    accountId: data.snapshot.accounts[0].id,
    models: [
      { id: 'hy4-promo', displayName: 'Hy4 flash（限时免费）', contextWindow: 128000, maxOutputTokens: 8192, inputImages: true, supportsToolCall: true, isTimedFree: true, promoLabel: '限时免费', baseMultiplier: 0.03, effectiveMultiplier: 0 },
      { id: 'hy4-paid', displayName: 'Hy4 flash（x0.03）', contextWindow: 128000, maxOutputTokens: 8192, inputImages: false, supportsToolCall: true, isTimedFree: false, isFree: false, effectiveMultiplier: 0.03 },
    ],
  }];
  let busyRefreshed = false, savedEntry;
  const panel = await mountPanel(t, route(data, ({ path, body }) => {
    if (path.endsWith('/busy.refresh')) { busyRefreshed = true; data.snapshot.busyLevels = { 'hy4-promo': 'busy' }; return { ok: true, levels: { 'hy4-promo': 'busy' } }; }
    if (path.endsWith('/save')) { savedEntry = body.entry; data.detail.entry = savedEntry; return data.detail; }
  }));

  const nodes = descendants(panel.root);
  assert.ok(nodes.some(n => n.textContent === 'Hy4 flash（限时免费）'));
  assert.ok(nodes.some(n => n.textContent === 'Hy4 flash（x0.03）'));
  assert.ok(nodes.some(n => has(n, 'is-promo') && n.textContent === '限时免费'));
  assert.ok(nodes.some(n => n.textContent === 'x0.03'));
  assert.ok(nodes.some(n => n.textContent === '支持图片'));
  assert.ok(nodes.some(n => n.textContent === '支持工具'));

  await panel.button('刷新拥挤度').click();
  assert.equal(busyRefreshed, true);
  assert.ok(descendants(panel.root).some(n => n.textContent === '较忙'));

  panel.field('启用图片输入（多模态）').checked = true;
  await panel.field('启用图片输入（多模态）').emit('change');
  panel.field('传输预设（Wire Profile）').value = 'conservative';
  await panel.field('传输预设（Wire Profile）').emit('change');
  await panel.button('保存账号和模型').click();
  assert.equal(savedEntry.multimodal, true);
  assert.equal(savedEntry.options.wire.profile, 'conservative');
});

test('tasks tab hot-applies 5 job switches and triggers all 4 batch RPCs', async t => {
  const data = panelFixture();
  data.detail.entry.options = { pool: { mode: 'auto', memberAccountIds: [data.snapshot.accounts[0].id] }, jobs: {} };
  const calls = [];
  let savedJobs;
  const panel = await mountPanel(t, route(data, ({ path, body }) => {
    if (path.endsWith('/save')) { savedJobs = body.entry.options.jobs; data.detail.entry = body.entry; return data.detail; }
    if (path.endsWith('/jobs.configure')) { calls.push('jobs.configure'); return { implemented: true, enabled: true }; }
    if (path.endsWith('/daily.checkinAll')) { calls.push('checkinAll'); return { ok: true, result: { results: [] } }; }
    if (path.endsWith('/daily.growthActivityAll')) { calls.push('growthActivityAll'); return { ok: true, result: { results: [] } }; }
    if (path.endsWith('/daily.claimAll')) { calls.push('claimAll'); return { ok: true, result: { results: [] } }; }
    if (path.endsWith('/daily.benefitsAll')) { calls.push('benefitsAll'); return { ok: true, result: { results: [] } }; }
  }));

  const sw = panel.field('自动扫领补偿与礼包（CN 个人账号）');
  sw.checked = true;
  await sw.emit('change');
  await panel.settle(() => calls.includes('jobs.configure'));
  assert.equal(savedJobs.autoBenefits, true);

  await panel.button('立即全池签到').click();
  await panel.button('立即成长活跃打卡').click();
  await panel.button('立即成长里程碑领奖').click();
  await panel.button('立即扫领补偿/礼包').click();
  assert.deepEqual(calls, ['jobs.configure', 'checkinAll', 'growthActivityAll', 'claimAll', 'benefitsAll']);
});

test('models tab labels active model as 当前使用中 and manages fallback priority chain', async t => {
  const data = panelFixture();
  data.detail.entry.spec.model = 'hy4flash-free';
  data.detail.entry.options = { pool: { mode: 'auto', memberAccountIds: [data.snapshot.accounts[0].id] }, fallbackModels: [] };
  data.snapshot.catalogs = [{
    accountId: data.snapshot.accounts[0].id,
    models: [
      { id: 'hy4flash-free', displayName: 'Hy4 flash（限时免费）', isTimedFree: true, effectiveMultiplier: 0 },
      { id: 'deepseek-v4.1-flash', displayName: 'DeepSeek-V4.1-Flash', effectiveMultiplier: 0.03 },
      { id: 'glm-5.3-flash', displayName: 'GLM-5.3-Flash', effectiveMultiplier: 0.03 },
    ],
  }];
  let savedEntry;
  const panel = await mountPanel(t, route(data, ({ path, body }) => {
    if (path.endsWith('/save')) { savedEntry = body.entry; data.detail.entry = savedEntry; return data.detail; }
  }));

  const currentBtn = panel.button('当前使用中');
  assert.ok(currentBtn, 'Active model must say 当前使用中');
  assert.equal(currentBtn.disabled, true);
  assert.ok(currentBtn.classes.has('is-primary'));
  const switchBtns = descendants(panel.root).filter(node => node.tagName === 'button' && node.textContent === '设为当前模型');
  assert.equal(switchBtns.length, 2);

  await descendants(panel.root).find(n => n.attributes['aria-label'] === '加入备选：deepseek-v4.1-flash').click();
  await descendants(panel.root).find(n => n.attributes['aria-label'] === '加入备选：glm-5.3-flash').click();
  await descendants(panel.root).find(n => n.attributes['aria-label'] === '上移优先级：glm-5.3-flash').click();
  await panel.button('保存账号和模型').click();
  assert.deepEqual(savedEntry.options.fallbackModels, ['glm-5.3-flash', 'deepseek-v4.1-flash']);

  // Promote #2 fallback (glm-5.3-flash) to #1 primary
  await descendants(panel.root).find(n => n.attributes['aria-label'] === '上移优先级：glm-5.3-flash').click();
  await panel.button('保存账号和模型').click();
  assert.equal(savedEntry.spec.model, 'glm-5.3-flash');
  assert.deepEqual(savedEntry.options.fallbackModels, ['hy4flash-free', 'deepseek-v4.1-flash']);
});

test('credits display rounds noisy floats cleanly to at most two decimal places', async t => {
  const data = panelFixture();
  data.snapshot.accounts[0].credits = {
    total: 1234.56789012,
    expiringSoon: 10.129999999999,
    resettingSoon: 0.1 + 0.2,
    nearestExpiryMs: Date.now() + 3_600_000,
    asOf: new Date().toISOString(),
  };
  const panel = await mountPanel(t, route(data));
  const rendered = descendants(panel.root)
    .filter(node => node.tagName !== 'pre' && node.tagName !== 'code')
    .map(node => node.textContent)
    .join('\n');
  assert.match(rendered, /1,234\.57/);
  assert.match(rendered, /10\.43 积分/);
  assert.match(rendered, /积分 1234\.57/);
  assert.match(rendered, /72h 风险：10\.43/);
  assert.doesNotMatch(rendered, /1234\.5678|10\.4299|0\.30000/);
});

test('overview detects missing companion extension and triggers /api/extensions/install in both World and Provider pages', async t => {
  const installedCalls = [];
  const worldData = panelFixture();
  const extState = [
    { name: 'cortico-world-workbuddy-native', version: '0.1.0', installedVersion: '0.1.0', kind: 'world', loaded: true, state: 'loaded' },
  ];
  const worldPanel = await mountPanel(t, route(worldData, ({ path, body }) => {
    if (path === '/api/extensions') return { extensions: extState };
    if (path === '/api/extensions/install') {
      installedCalls.push(body);
      extState.push({ name: body.name, version: body.version, installedVersion: body.version, kind: 'provider', loaded: false, state: 'pending-restart' });
      return { ok: true, restartRequired: true };
    }
  }));
  const providerInstallBtn = worldPanel.button('一键补装配套 Provider 扩展');
  assert.ok(providerInstallBtn && providerInstallBtn.hidden === false);
  await providerInstallBtn.click();
  assert.deepEqual(installedCalls[0], { name: 'cortico-provider-workbuddy-native', version: '0.1.0' });
  assert.equal(providerInstallBtn.hidden, true);
  assert.match(descendants(worldPanel.root).map(n => n.textContent).join('\n'), /请重启 Coopanion/);

  // Provider standalone page: detects missing World extension and allows optional 1-click install
  const providerData = panelFixture();
  const providerCalls = [];
  const providerExtState = [
    { name: 'cortico-provider-workbuddy-native', version: '0.1.0', installedVersion: '0.1.0', kind: 'provider', loaded: true, state: 'loaded' },
  ];
  const providerPanel = await mountPanel(t, route(providerData, ({ path, body }) => {
    if (path === '/api/extensions') return { extensions: providerExtState };
    if (path === '/api/extensions/install') { providerCalls.push(body); return { ok: true, restartRequired: true }; }
  }), { pageId: 'llm:workbuddy-native' });
  const worldInstallBtn = providerPanel.button('一键补装配套 World 扩展');
  assert.ok(worldInstallBtn && worldInstallBtn.hidden === false);
  await worldInstallBtn.click();
  assert.deepEqual(providerCalls[0], { name: 'cortico-world-workbuddy-native', version: '0.1.0' });
});
