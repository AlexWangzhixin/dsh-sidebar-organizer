// Offline smoke tests for dsh-sidebar-organizer.
// Loads the real lib/client.js in a Node VM with a tiny hooks runtime, fake
// session/workspace snapshots and in-memory localStorage. No browser, no DSH
// process, no real profile storage is touched. Run: `node tests/smoke.cjs`.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CLIENT = path.join(__dirname, '..', 'lib', 'client.js');
const SOURCE = fs.readFileSync(CLIENT, 'utf8');
if (!/window\.__ModuleLoader__\.load\(/.test(SOURCE)) throw new Error('client loader not found');

// ---------- minimal React hooks runtime (enough for this component) ----------
function createHooks() {
  const hooks = [];
  let idx = 0, dirty = false, pending = [];
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props) {
      const p = Object.assign({}, props || {});
      const kids = Array.prototype.slice.call(arguments, 2);
      p.children = kids.length === 0 ? undefined : kids.length === 1 ? kids[0] : kids;
      return { type, props: p };
    },
    useState(init) { const i = idx++; if (!(i in hooks)) hooks[i] = { value: typeof init === 'function' ? init() : init }; return [hooks[i].value, u => { const st = hooks[i]; const n = typeof u === 'function' ? u(st.value) : u; if (!Object.is(n, st.value)) { st.value = n; dirty = true; } }]; },
    useRef(init) { const i = idx++; if (!(i in hooks)) hooks[i] = { current: init }; return hooks[i]; },
    useMemo(fn, deps) { const i = idx++; if (!(i in hooks) || changed(hooks[i].deps, deps)) hooks[i] = { deps, value: fn() }; return hooks[i].value; },
    useCallback(fn, deps) { const i = idx++; if (!(i in hooks) || changed(hooks[i].deps, deps)) hooks[i] = { deps, value: fn }; return hooks[i].value; },
    useEffect(fn, deps) { const i = idx++; if (!(i in hooks) || changed(hooks[i].deps, deps)) pending.push({ i, fn, deps }); },
  };
  function render(Component, props) {
    let guard = 0, tree;
    do {
      dirty = false; idx = 0; pending = [];
      tree = Component(props);
      const run = pending; pending = [];
      for (const ef of run) { const prev = hooks[ef.i]; if (prev && typeof prev.cleanup === 'function') prev.cleanup(); hooks[ef.i] = { deps: ef.deps, cleanup: ef.fn() }; }
      if (++guard > 200) throw new Error('render did not settle');
    } while (dirty);
    return tree;
  }
  function unmount() { for (const h of hooks) if (h && typeof h.cleanup === 'function') h.cleanup(); }
  return { React, render, unmount };
}

// ---------- tree helpers ----------
function collect(tree, pred, out) {
  out = out || [];
  if (tree == null || typeof tree === 'boolean') return out;
  if (Array.isArray(tree)) { tree.forEach(k => collect(k, pred, out)); return out; }
  if (typeof tree === 'object') { if (tree.type !== undefined && tree.props && pred(tree)) out.push(tree); if (tree.props) collect(tree.props.children, pred, out); }
  return out;
}
const textOf = t => t == null || typeof t === 'boolean' ? '' : typeof t === 'string' || typeof t === 'number' ? String(t) : Array.isArray(t) ? t.map(textOf).join('') : t.props ? textOf(t.props.children) : '';
const byAria = (t, s) => collect(t, n => n.props['aria-label'] === s);
const byClass = (t, cls) => collect(t, n => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes(cls));
const rows = t => collect(t, n => n.props && n.props['data-resident-session'] !== undefined).map(n => ({ id: n.props['data-resident-session'], name: textOf(byClass(n, 'dso-res-name')[0]) }));
const candidates = t => collect(t, n => typeof n.props['aria-label'] === 'string' && n.props['aria-label'].indexOf('添加常驻：') === 0).map(n => n.props['aria-label'].slice(5));
const click = n => n.props.onClick({ stopPropagation() {}, preventDefault() {} });
function key(n, k, value) { n.props.onKeyDown({ key: k, preventDefault() {}, stopPropagation() {}, currentTarget: { value } }); }

// ---------- component boot ----------
function boot(stateObj, sessions, workspaces, opts) {
  opts = opts || {};
  const store = {};
  if (stateObj !== undefined) store['dsh-sidebar-organizer:v1'] = JSON.stringify(stateObj);
  const localStorage = { getItem: k => k in store ? store[k] : null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
  let captured = null;
  const win = { localStorage, innerWidth: 1400, innerHeight: 900, __ModuleLoader__: { load(d) { captured = d; } } };
  const sandbox = { window: win, localStorage, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, Date, AbortController, Promise };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: CLIENT });
  const hooks = createHooks();
  let Component = null;
  const disposers = [];
  const ctx = { effect(fn) { if (typeof fn === 'function') disposers.push(fn()); return () => {}; }, slots: { entries: () => [], subscribe: () => () => {}, inject(name, cb) { return cb(); }, register(options, component) { Component = component; return {}; } } };
  captured.factory(name => { if (name === 'react') return hooks.React; throw new Error('unexpected require ' + name); }).apply(ctx);
  if (!Component) throw new Error('component was not registered');
  const byId = {}; sessions.forEach(s => { byId[s.id] = s; });
  const list = { ids: sessions.map(s => s.id), byId };
  const snap = { phase: 'ready', items: workspaces || [], archivedSessionIds: opts.archived || [], pinnedSessionIds: opts.pinned || [] };
  const props = { wide: true, expandSidebar() {}, useSessions: sel => sel(list), useWorkspaces: sel => sel(snap), useSessionStatus: sel => sel(new Map()), usePanelInfo: sel => sel({ activePanelId: null }), useWorkspaceAccess: () => true, useContextMenu: () => undefined, dsoOpen() {}, dsoStart() {}, dsoPin() {}, dsoUnpin() {}, dsoUnarchive() {}, dsoSearchSessions: () => Promise.resolve({ items: [], hasMore: false }), dsoOpenMenu() {} };
  return { store, render: () => hooks.render(Component, props), view: () => JSON.parse(store['dsh-sidebar-organizer:v1']), cleanup() { hooks.unmount(); disposers.forEach(d => { if (typeof d === 'function') d(); }); } };
}

// ---------- tests ----------
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.stack || e)); } }
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const ws = [{ workspaceId: 'w1', title: 'Alpha', path: 'C:\\Users\\someone\\Work\\alpha', sessionIds: ['n1', 'n2'] }];
const plain = [{ id: 'n1', title: '普通会话', updatedAt: 1002, workspaceId: 'w1' }, { id: 'n2', title: '第二个会话', updatedAt: 1001, workspaceId: 'w1' }];
const EMPTY = { pinCurrent: true, runPinned: true, recentShown: true, recentExpanded: true, collapsedDomains: {}, expandedWorkspaces: {}, archivedExpanded: false, residentLabel: '常驻', residentOrder: [], residentAliases: {}, residentHidden: [], residentAdded: [] };
function fresh(state) { return Object.assign(JSON.parse(JSON.stringify(EMPTY)), state || {}); }

test('clean install (no stored state) renders with zero resident rows and an 添加常驻 entry', () => {
  const b = boot(undefined, plain, ws);
  try {
    const t = b.render();
    assert(byClass(t, 'dso-res-zone').length === 1, 'resident zone should exist');
    assert(rows(t).length === 0, 'no resident rows');
    const add = byAria(t, '添加常驻')[0]; assert(add && add.props['aria-expanded'] === false, 'add button present');
    click(add);
    const t2 = b.render();
    assert(byAria(t2, '添加常驻')[0].props['aria-expanded'] === true, 'picker opens');
    assert(byAria(t2, '搜索可添加的会话').length === 1, 'search input present');
    assert(candidates(t2).join('|') === '普通会话|第二个会话', 'candidates are the plain sessions');
  } finally { b.cleanup(); }
});

test('generic titles are not auto-enrolled; only legacy 常驻· prefix is', () => {
  const ss = [{ id: 'n1', title: '项目', updatedAt: 1002, workspaceId: 'w1' }, { id: 'n2', title: '常驻·旧岗位', updatedAt: 1001, workspaceId: 'w1' }];
  const b = boot(fresh(), ss, ws);
  try { assert(rows(b.render()).map(r => r.id).join(',') === 'n2', 'only legacy prefix'); } finally { b.cleanup(); }
});

test('from zero: add a row, rename its alias, clear it, cancel back to zero, re-add', () => {
  const b = boot(fresh(), plain, ws);
  try {
    let t = b.render(); click(byAria(t, '添加常驻')[0]); t = b.render();
    click(byAria(t, '添加常驻：普通会话')[0]); t = b.render();
    assert(rows(t).map(r => r.name).join(',') === '普通会话', 'added row');
    assert(b.view().residentAdded.join() === 'n1', 'stored added id');

    click(byAria(t, '重命名常驻 普通会话')[0]); t = b.render();
    let inp = byAria(t, '常驻名称')[0]; assert(inp.props.value === '普通会话', 'prefill original');
    inp.props.onChange({ target: { value: '我的别名' } }); t = b.render();
    key(byAria(t, '常驻名称')[0], 'Enter', '我的别名'); t = b.render();
    assert(rows(t)[0].name === '我的别名', 'alias shown');
    assert(b.view().residentAliases.n1 === '我的别名', 'alias stored by id');
    assert(plain[0].title === '普通会话', 'real session title untouched');

    click(byAria(t, '重命名常驻 我的别名')[0]); t = b.render();
    const clear = byAria(t, '常驻名称')[0]; clear.props.onChange({ target: { value: '' } }); t = b.render();
    key(byAria(t, '常驻名称')[0], 'Enter', ''); t = b.render();
    assert(rows(t)[0].name === '普通会话', 'clearing restores original name');
    assert(!('n1' in b.view().residentAliases), 'alias key removed');

    // Esc must not save
    click(byAria(t, '重命名常驻 普通会话')[0]); t = b.render();
    byAria(t, '常驻名称')[0].props.onChange({ target: { value: '不要保存' } }); t = b.render();
    key(byAria(t, '常驻名称')[0], 'Escape', '不要保存'); t = b.render();
    assert(byAria(t, '常驻名称').length === 0 && rows(t)[0].name === '普通会话', 'Esc cancels');

    click(byAria(t, '取消常驻 普通会话')[0]); t = b.render();
    assert(rows(t).length === 0, 'zero rows after cancelling the only one (no crash)');
    assert(byClass(t, 'dso-res-zone').length === 1 && byAria(t, '添加常驻').length === 1, 'add entry still visible');
    assert(b.view().residentHidden.includes('n1') && !b.view().residentAdded.includes('n1'), 'hidden has id, added cleared');
    click(byAria(t, '添加常驻')[0]); t = b.render();
    assert(candidates(t).includes('普通会话'), 'can be added back from picker');
    click(byAria(t, '添加常驻：普通会话')[0]); t = b.render();
    assert(rows(t).length === 1 && rows(t)[0].id === 'n1', 'back to one row');
  } finally { b.cleanup(); }
});

test('picker search filters by title', () => {
  const b = boot(fresh(), plain, ws);
  try {
    let t = b.render(); click(byAria(t, '添加常驻')[0]); t = b.render();
    byAria(t, '搜索可添加的会话')[0].props.onChange({ target: { value: '第二' } }); t = b.render();
    assert(candidates(t).join() === '第二个会话', 'filtered to 第二个会话');
  } finally { b.cleanup(); }
});

test('order survives cancel/re-add; cancelling is not archiving; stored format keeps 12 keys', () => {
  const ss = ['a', 'b', 'c'].map((id, i) => ({ id, title: '会话' + id, updatedAt: 100 + i, workspaceId: 'w1' }));
  const b = boot(fresh({ residentOrder: ['c', 'a', 'b'], residentAdded: ['c', 'a', 'b'] }), ss, ws);
  try {
    let t = b.render();
    assert(rows(t).map(r => r.id).join() === 'c,a,b', 'order applied');
    click(byAria(t, '取消常驻 会话a')[0]); t = b.render();
    assert(rows(t).map(r => r.id).join() === 'c,b', 'a removed from view');
    assert(b.view().residentOrder.join() === 'c,a,b', 'residentOrder untouched by cancel');
    click(byAria(t, '添加常驻')[0]); t = b.render();
    click(byAria(t, '添加常驻：会话a')[0]); t = b.render();
    assert(rows(t).map(r => r.id).join() === 'c,a,b', 'a returns to its saved position');
    const keys = Object.keys(b.view()).sort().join();
    assert(keys === 'archivedExpanded,collapsedDomains,expandedWorkspaces,pinCurrent,recentExpanded,recentShown,residentAdded,residentAliases,residentHidden,residentLabel,residentOrder,runPinned', 'state keys: ' + keys);
    assert(Object.keys(b.store).join() === 'dsh-sidebar-organizer:v1', 'single localStorage key');
  } finally { b.cleanup(); }
});

test('legacy stored state without hidden/added keys and with garbage types survives', () => {
  const b = boot({ residentLabel: '常驻', residentOrder: ['n1'], residentAliases: { n1: '自定义名' }, residentHidden: 'oops', residentAdded: {} }, plain, ws);
  try {
    let t = null; t = b.render();
    assert(rows(t).length === 0, 'non-array hidden/added treated as empty');
    assert(byAria(t, '添加常驻').length === 1, 'entry present');
    const v = b.view();
    assert(Array.isArray(v.residentHidden) && Array.isArray(v.residentAdded), 'sanitized to arrays');
  } finally { b.cleanup(); }
});

console.log('\n' + (failed ? 'FAILED ' + failed + ' / ' : 'passed ') + passed + ' tests' + (failed ? '' : ', 0 failed'));
process.exit(failed ? 1 : 0);
