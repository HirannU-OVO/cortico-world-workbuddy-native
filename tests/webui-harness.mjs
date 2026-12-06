import assert from 'node:assert/strict';
import client from '../src/webui/client.js';

export class Node {
  constructor(tag = 'div', cls, text = '') {
    this.tagName = tag; this.textContent = text; this.children = []; this.value = ''; this.disabled = false;
    this.listeners = new Map(); this.attributes = {}; this.classes = new Set((cls ?? '').split(' ').filter(Boolean));
    if (tag === 'select') Object.defineProperty(this, 'type', { get: () => 'select-one' });
    this.classList = { toggle: (key, on) => on ? this.classes.add(key) : this.classes.delete(key),
      add: (key) => this.classes.add(key), remove: (key) => this.classes.delete(key) };
  }
  append(...nodes) { for (const node of nodes) { if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(child => child !== node); node.parentNode = this; this.children.push(node); } }
  replaceChildren(...nodes) { for (const node of this.children) node.parentNode = null; this.children = []; this.append(...nodes); }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(key, callback) { this.listeners.set(key, callback); }
  async emit(key) { return this.listeners.get(key)?.({ target: this }); }
  async click() { if (!this.disabled) return this.onClick?.({ currentTarget: this }); }
}
export async function mountPanel(t, route, overrides = {}) {
  const previous = { fetch: globalThis.fetch, window: globalThis.window };
  const root = new Node(), requests = [], nodes = [], controller = new AbortController();
  const ui = { h: (...args) => { const node = new Node(...args); nodes.push(node); return node; },
    msgline: (text = '') => ui.h('p', 'msgline', text), actions: () => ui.h('div', 'actions'),
    button: (label, options) => { const node = ui.h('button', null, label); node.onClick = options.onClick; return node; },
    confirm: async () => true };
  globalThis.window = new Node();
  globalThis.fetch = async (path, init = {}) => {
    const call = { path, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined };
    requests.push(call);
    const result = await route(call);
    return new Response(JSON.stringify(result?.statusCode ? result.body : result),
      { status: result?.statusCode ?? 200, headers: { 'Content-Type': 'application/json' } });
  };
  const ctx = { root, ui, signal: controller.signal, pageId: 'world:workbuddy-native', scope: {}, language: 'zh',
    own() {}, timeout: () => ({ dispose() {} }), setConfig: async () => {}, ...overrides };
  t.after(() => { controller.abort(); globalThis.fetch = previous.fetch; globalThis.window = previous.window; });
  client.panels.status.mount(ctx);
  const settle = async (predicate = () => nodes.some((node) => /PID|状态读取失败/.test(node.textContent))) => {
    for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise((done) => setTimeout(done, 1)); }
    assert.fail('panel fixture did not settle');
  };
  await settle();
  return { root, nodes, requests, ctx, settle, button: (label) => nodes.find((node) => node.tagName === 'button' && node.textContent === label),
    field: (label) => nodes.find((node) => node.attributes['aria-label'] === label),
    note: nodes.find((node) => node.classes.has('msgline')) };
}
export const panelFixture = () => ({
  snapshot: { endpoint: 'workbuddy-native', runtimeId: 'fixture-shared-runtime', enabled: true, state: 'running', ready: true,
    process: { pid: 123, type: 'node' }, native: { main: false, encryptionAvailable: true, mode: 'core-dpapi' },
    configuration: { state: 'configured' }, availability: { state: 'available' }, deployment: { state: 'unknown' },
    generation: { state: 'no-success-observed', lastSuccess: null }, inFlight: [], login: { phase: 'idle' },
    accounts: [{ id: '00000000-0000-4000-8000-000000000001', alias: 'Fixture', state: 'ready', region: 'cn' }],
    catalogs: [{ accountId: '00000000-0000-4000-8000-000000000001', models: [{ id: 'fixture-model' }] }] },
  list: { active: 'fixture-other', providers: [{ id: 'workbuddy-native', module: 'workbuddy-native', active: false, readiness: { state: 'ready' } }] },
  detail: { name: 'workbuddy-native', revision: 'fixture-revision', entry: { kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2', spec: { model: 'fixture-model' } } },
});
