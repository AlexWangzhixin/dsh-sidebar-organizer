/**
 * dsh-sidebar-organizer · client half
 *
 * Shadows the `sidebar.workspaces` single slot at priority -1 (lowest renders)
 * with a rebuilt browsing region. The official ui-workspace plugin stays
 * loaded: its services (uiWorkspace, workspaces, sessions), context-menu
 * contributions, rename / archive-confirm dialogs and toasts keep working.
 *
 * Zero imports outside the platform `react`. All icons are drawn inline.
 */
window.__ModuleLoader__.load({
  id: 'dsh-sidebar-organizer',
  factory: function (require) {
    var React = require('react');
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useMemo = React.useMemo;
    var useCallback = React.useCallback;
    var useRef = React.useRef;

    var STORAGE_KEY = 'dsh-sidebar-organizer:v1';

    /* ------------------------------------------------------------------ *
     * Domains (display-only grouping; nothing is written back)
     * Public build: one neutral group. Personal domain rules are not shipped.
     * ------------------------------------------------------------------ */
    var DOMAINS = [
      { key: 'other', label: '全部工作区' },
    ];
    var DOMAIN_LABEL = {};
    DOMAINS.forEach(function (d) { DOMAIN_LABEL[d.key] = d.label; });

    function normPath(p) {
      return String(p == null ? '' : p).replace(/\\/g, '/').toLowerCase();
    }

    /** Public build: every workspace falls into the neutral group. */
    function classifyWorkspace(path) {
      return 'other';
    }

    function workspaceLabel(ws) {
      var t = ws && ws.title != null ? String(ws.title).trim() : '';
      return t || '默认工作区';
    }

    function normalizeWorkspaces(items) {
      return (items || []).map(function (ws) {
        return Object.assign({}, ws, { title: workspaceLabel(ws) });
      });
    }

    /**
     * Shortest trailing path run that tells same-titled workspaces apart.
     * Mirrors the official ui-workspace algorithm (path-suffix.ts).
     */
    function distinguishingSuffixes(workspaces) {
      var rows = workspaces.map(function (ws) {
        return { id: ws.workspaceId, title: workspaceLabel(ws), parts: String(ws.path || '').split(/([\\/])/) };
      });
      function suffix(parts, count) { return parts.slice(-(2 * count - 1)).join(''); }
      var out = {};
      rows.forEach(function (row) {
        var peers = rows.filter(function (o) { return o !== row && o.title === row.title; });
        if (peers.length === 0) return;
        var count = 1;
        while (2 * count - 1 < row.parts.length
          && (suffix(row.parts, count) === '' || peers.some(function (peer) { return suffix(peer.parts, count) === suffix(row.parts, count); }))) count++;
        out[row.id] = suffix(row.parts, count).replace(/^[\\/]+/, '');
      });
      return out;
    }

    function abbreviatePath(path) {
      var s = String(path || '');
      return s.replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~').replace(/^[A-Za-z]:\/Users\/[^\/]+/i, '~');
    }

    function orderedDomains(workspaces) {
      var buckets = {};
      DOMAINS.forEach(function (d) { buckets[d.key] = []; });
      workspaces.forEach(function (ws) {
        var k = classifyWorkspace(ws.path);
        if (!buckets[k]) buckets[k] = [];
        buckets[k].push(ws);
      });
      return DOMAINS.map(function (d) { return { key: d.key, label: d.label, items: buckets[d.key] || [] }; })
        .filter(function (d) { return d.items.length > 0; });
    }

    /* ------------------------------------------------------------------ *
     * Session state derivation
     * ------------------------------------------------------------------ */
    function visiblePendingKind(kind) {
      return kind === 'approval' || kind === 'plan-review' || kind === 'question' ? kind : undefined;
    }

    function statusOf(statuses, summary) {
      var st = statuses && typeof statuses.get === 'function' ? statuses.get(summary.id) : undefined;
      var running = (st && st.running !== undefined ? st.running : summary.running) === true;
      var pending = visiblePendingKind(st && st.pendingInteraction ? st.pendingInteraction.kind : undefined);
      var unread = !!(st && st.completionUnread === true);
      var failed = unread && !!(st && st.completionFailed === true);
      return { running: running, pending: pending, unread: unread, failed: failed };
    }

    function dotState(status) {
      if (!status) return 'idle';
      if (status.pending !== undefined) return 'warning';
      if (status.running) return 'ongoing';
      if (status.unread) return status.failed ? 'error' : 'done';
      return 'idle';
    }

    function statusLabel(status) {
      if (!status) return '空闲';
      if (status.pending === 'approval') return '等待审批';
      if (status.pending === 'plan-review') return '等待查看计划';
      if (status.pending === 'question') return '等待回答';
      if (status.running) return '正在运行';
      if (status.unread) return status.failed ? '运行失败（未读）' : '有新结果未读';
      return '空闲';
    }

    function aggregateStatus(members, statuses) {
      var acc = { running: 0, waiting: 0, unread: 0, failed: 0, total: 0 };
      (members || []).forEach(function (s) {
        if (!s) return;
        acc.total += 1;
        var b = statusOf(statuses, s);
        if (b.running) acc.running += 1;
        if (b.pending !== undefined) acc.waiting += 1;
        if (b.unread) { acc.unread += 1; if (b.failed) acc.failed += 1; }
      });
      return acc;
    }

    /** Climb a subagent / side child to the top-level row that owns its header. */
    function topLevelSessionId(list, sessionId) {
      var byId = (list && list.byId) || {};
      var s = byId[sessionId];
      var seen = {};
      while (s && (s.origin === 'subagent' || s.origin === 'side') && s.parentId !== undefined && !seen[s.id]) {
        seen[s.id] = true;
        var parent = byId[s.parentId];
        if (parent === undefined) break;
        s = parent;
      }
      return s ? s.id : undefined;
    }

    function pendingRank(kind) {
      if (kind === 'approval') return 0;
      if (kind === 'question') return 1;
      if (kind === 'plan-review') return 2;
      return kind === undefined ? 9 : 3;
    }

    /**
     * Rows for the "运行置顶" block: every unarchived top-level Session with
     * live work (its own running flag, a status `running`, or any running
     * subagent / side child) or an interaction awaiting the user. Awaiting
     * rows sort first, then running rows, each by recency. Pure read.
     */
    function collectRunningRows(list, statuses, pinnedSet, archivedSet) {
      var byId = (list && list.byId) || {};
      var flags = {};
      (list && list.ids || []).forEach(function (id) {
        var s = byId[id];
        if (!s || archivedSet.has(id)) return;
        var b = statusOf(statuses, s);
        if (!b.running && b.pending === undefined) return;
        var topId = topLevelSessionId(list, id);
        if (topId === undefined) return;
        var top = byId[topId];
        if (!top || top.blank || archivedSet.has(topId)) return;
        var f = flags[topId] || (flags[topId] = { running: false, pending: undefined });
        if (b.running) f.running = true;
        if (b.pending !== undefined && f.pending === undefined) f.pending = b.pending;
      });
      var rows = Object.keys(flags).map(function (id) {
        var s = byId[id];
        var b = statusOf(statuses, s);
        var f = flags[id];
        return {
          session: s,
          status: { running: f.running, pending: f.pending, unread: b.unread, failed: b.failed },
          pinned: pinnedSet.has(id) && !s.blank && !archivedSet.has(id),
        };
      });
      rows.sort(function (a, b) {
        var pa = pendingRank(a.status.pending);
        var pb = pendingRank(b.status.pending);
        if (pa !== pb) return pa - pb;
        if (a.status.running !== b.status.running) return a.status.running ? -1 : 1;
        return byUpdatedDesc(a.session, b.session);
      });
      return rows;
    }

    function byUpdatedDesc(a, b) {
      if (b.updatedAt !== a.updatedAt) return (b.updatedAt || 0) - (a.updatedAt || 0);
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    }

    function isRowSession(s, currentId, archivedSet) {
      if (!s) return false;
      if (s.origin === 'subagent' || s.origin === 'side') return false;
      if (s.blank && s.id !== currentId) return false;
      if (archivedSet && archivedSet.has(s.id)) return false;
      return true;
    }

    /** Members of one workspace in render order: current blank, pinned, then recency. */
    function visibleMembers(ws, list, pinnedSet, archivedSet, currentId) {
      var byId = (list && list.byId) || {};
      var members = [];
      (ws.sessionIds || []).forEach(function (id) {
        var s = byId[id];
        if (isRowSession(s, currentId, archivedSet)) members.push(s);
      });
      var blanks = members.filter(function (s) { return s.blank; });
      var rest = members.filter(function (s) { return !s.blank; });
      var pinned = rest.filter(function (s) { return pinnedSet.has(s.id); }).sort(byUpdatedDesc);
      var normal = rest.filter(function (s) { return !pinnedSet.has(s.id); }).sort(byUpdatedDesc);
      return blanks.concat(pinned, normal);
    }

    /** Exact official current-row rule: the mainView-retained summary, climbing out of subagent/side children. */
    function findCurrentRowSessionId(list) {
      var byId = (list && list.byId) || {};
      var session = Object.keys(byId).map(function (k) { return byId[k]; })
        .find(function (row) { return row && row.retainedBy && (row.retainedBy.mainView || 0) > 0; });
      var seen = {};
      while (session && (session.origin === 'subagent' || session.origin === 'side') && session.parentId !== undefined && !seen[session.id]) {
        seen[session.id] = true;
        var parent = byId[session.parentId];
        if (parent === undefined) break;
        session = parent;
      }
      return session ? session.id : undefined;
    }

    function sessionDisplayTitle(summary) {
      if (!summary) return '';
      if (summary.blank) return '新会话（草稿）';
      var t = summary.title != null ? String(summary.title).trim() : '';
      return t || '未命名会话';
    }

    function formatRelative(ts, now) {
      var t = Number(ts);
      if (!isFinite(t) || t <= 0) return '';
      var diff = Math.max(0, (now || Date.now()) - t);
      var min = Math.floor(diff / 60000);
      if (min < 1) return '刚刚';
      if (min < 60) return min + ' 分钟前';
      var hours = Math.floor(min / 60);
      if (hours < 24) return hours + ' 小时前';
      var days = Math.floor(hours / 24);
      if (days < 30) return days + ' 天前';
      var d = new Date(t);
      var mm = String(d.getMonth() + 1);
      var dd = String(d.getDate());
      if (days < 365) return mm + '-' + dd;
      return d.getFullYear() + '-' + mm + '-' + dd;
    }

    /**
     * Optional display-only merge groups for duplicate registrations of one
     * workspace: [{ id, label, canonical, paths: [...] }]. The public build
     * ships none. Sessions of group members would show under one header; the
     * registry and files on disk are never rewritten.
     */
    var WORKSPACE_MERGES = [];

    function findMergeGroup(path) {
      var p = normPath(path);
      for (var i = 0; i < WORKSPACE_MERGES.length; i++) {
        var group = WORKSPACE_MERGES[i];
        if (group.paths.some(function (x) { return normPath(x) === p; })) return group;
      }
      return undefined;
    }

    /**
     * Collapse merge groups into one effective workspace: canonical identity
     * and path kept, sessionIds become the deduplicated union in
     * canonical-first, then registry order. Workspaces outside a group pass
     * through untouched.
     */
    function mergeWorkspaces(workspaces) {
      var out = [];
      var handled = {};
      workspaces.forEach(function (ws) {
        var group = findMergeGroup(ws.path);
        if (group === undefined) { out.push(ws); return; }
        if (handled[group.id]) return;
        handled[group.id] = true;
        var members = workspaces.filter(function (w) {
          var g = findMergeGroup(w.path);
          return g !== undefined && g.id === group.id;
        });
        if (members.length < 2) { out.push(ws); return; }
        var canonical = members.find(function (m) { return normPath(m.path) === normPath(group.canonical); }) || ws;
        var ordered = [canonical].concat(members.filter(function (m) { return m !== canonical; }));
        var seen = {};
        var ids = [];
        canonical.sessionIds.forEach(function (id) { if (!seen[id]) { seen[id] = true; ids.push(id); } });
        members.forEach(function (m) {
          (m.sessionIds || []).forEach(function (id) { if (!seen[id]) { seen[id] = true; ids.push(id); } });
        });
        out.push(Object.assign({}, canonical, {
          title: group.label || canonical.title,
          sessionIds: ids,
          mergedCount: members.length,
          mergedFrom: ordered.map(function (m) { return m.workspaceId; }),
          mergedPaths: ordered.map(function (m) { return m.path; }),
        }));
      });
      return out;
    }

    function workspaceTooltip(ws, expanded) {
      var lines = [];
      if (ws.mergedCount > 1) {
        lines.push(ws.title + '（已归并 ' + ws.mergedCount + ' 处注册路径，会话合并显示）');
        (ws.mergedPaths || []).forEach(function (p, i) {
          lines.push((i === 0 ? '主路径（新建会话写入这里）：' : '归并路径（仅显示历史会话）：') + p);
        });
        lines.push((expanded ? '折叠' : '展开') + '这个工作区');
      } else {
        lines.push(ws.path);
        lines.push((expanded ? '折叠' : '展开') + '工作区');
      }
      return lines.join('\n');
    }

    function defaultViewState() {
      return { pinCurrent: true, runPinned: true, recentShown: true, recentExpanded: true, collapsedDomains: {}, expandedWorkspaces: {}, archivedExpanded: false, residentLabel: '常驻', residentOrder: [], residentAliases: {}, residentHidden: [], residentAdded: [] };
    }

    function sanitizeViewState(raw) {
      var base = defaultViewState();
      if (!raw || typeof raw !== 'object') return base;
      var out = base;
      if (typeof raw.pinCurrent === 'boolean') out.pinCurrent = raw.pinCurrent;
      if (typeof raw.runPinned === 'boolean') out.runPinned = raw.runPinned;
      if (typeof raw.recentShown === 'boolean') out.recentShown = raw.recentShown;
      if (typeof raw.recentExpanded === 'boolean') out.recentExpanded = raw.recentExpanded;
      if (typeof raw.archivedExpanded === 'boolean') out.archivedExpanded = raw.archivedExpanded;
      if (typeof raw.residentLabel === 'string' && raw.residentLabel.trim() !== '') out.residentLabel = raw.residentLabel.slice(0, 24);
      if (Array.isArray(raw.residentOrder)) out.residentOrder = raw.residentOrder.filter(function (x) { return typeof x === 'string'; });
      if (raw.residentAliases && typeof raw.residentAliases === 'object' && !Array.isArray(raw.residentAliases)) {
        Object.keys(raw.residentAliases).forEach(function (k) {
          var v = raw.residentAliases[k];
          if (typeof v === 'string' && v.trim() !== '') out.residentAliases[k] = v.trim().slice(0, 24);
        });
      }
      if (Array.isArray(raw.residentHidden)) out.residentHidden = raw.residentHidden.filter(function (x) { return typeof x === 'string'; });
      if (Array.isArray(raw.residentAdded)) out.residentAdded = raw.residentAdded.filter(function (x) { return typeof x === 'string'; });
      if (raw.collapsedDomains && typeof raw.collapsedDomains === 'object') {
        Object.keys(raw.collapsedDomains).forEach(function (k) { if (raw.collapsedDomains[k] === true) out.collapsedDomains[k] = true; });
      }
      if (raw.expandedWorkspaces && typeof raw.expandedWorkspaces === 'object') {
        Object.keys(raw.expandedWorkspaces).forEach(function (k) { if (typeof raw.expandedWorkspaces[k] === 'boolean') out.expandedWorkspaces[k] = raw.expandedWorkspaces[k]; });
      }
      return out;
    }

    function loadViewState() {
      try {
        var raw = window.localStorage.getItem(STORAGE_KEY);
        return raw ? sanitizeViewState(JSON.parse(raw)) : defaultViewState();
      } catch (e) { return defaultViewState(); }
    }

    function saveViewState(view) {
      try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(view)); } catch (e) { /* storage unavailable: view state stays session-only */ }
    }

    /* ------------------------------------------------------------------ *
     * Inline icons (original geometry)
     * ------------------------------------------------------------------ */
    function svg(props, children) {
      var size = props && props.size ? props.size : 14;
      var extra = props && props.style ? { style: props.style } : {};
      return h('svg', Object.assign({
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
      }, extra), children);
    }
    function IconSearch(p) { return svg(p, [h('circle', { key: 'c', cx: 7, cy: 7, r: 4.6 }), h('path', { key: 'l', d: 'M10.5 10.5 14 14' })]); }
    function IconChevron(p) { return svg(p, h('path', { d: 'M6 3.5 10.5 8 6 12.5' })); }
    function IconPin(p) {
      return svg(p, h('path', {
        d: 'M9.2 1.8 14.2 6.8 12.8 8.2 11.6 7.8 8.9 10.5 9.2 12.6 8.1 13.7 5.5 11.1 2.2 14.4 1.6 13.8 4.9 10.5 2.3 7.9 3.4 6.8 5.5 7.1 8.2 4.4 7.8 3.2Z',
        fill: 'currentColor', stroke: 'none',
      }));
    }
    function IconPlus(p) { return svg(p, [h('path', { key: 'a', d: 'M8 3v10' }), h('path', { key: 'b', d: 'M3 8h10' })]); }
    function IconClose(p) { return svg(p, [h('path', { key: 'a', d: 'M4 4l8 8' }), h('path', { key: 'b', d: 'M12 4l-8 8' })]); }
    function IconFolder(p) {
      return svg(p, p && p.open
        ? h('path', { d: 'M2 5.2A1.6 1.6 0 0 1 3.6 3.6h2.6l1.4 1.5h4.8A1.6 1.6 0 0 1 14 6.7v.5H3.1L2 12.6Z M2 12.6 3.1 7.2H14.3l-1.2 5.4a1.2 1.2 0 0 1-1.2.9H2.6' })
        : h('path', { d: 'M2 4.6A1.6 1.6 0 0 1 3.6 3h2.7l1.4 1.5h4.7A1.6 1.6 0 0 1 14 6.1v5.3A1.6 1.6 0 0 1 12.4 13H3.6A1.6 1.6 0 0 1 2 11.4Z' }));
    }
    function IconArchive(p) {
      return svg(p, [h('rect', { key: 'b', x: 2, y: 2.8, width: 12, height: 3, rx: 1 }), h('path', { key: 'c', d: 'M3 6v6.2A1.8 1.8 0 0 0 4.8 14h6.4a1.8 1.8 0 0 0 1.8-1.8V6' }), h('path', { key: 'd', d: 'M6.2 9.2h3.6' })]);
    }
    function IconEdit(p) { return svg(p, [h('path', { key: 'a', d: 'M10.8 2.6a1.4 1.4 0 0 1 2 2L6 11.4l-2.8.8.8-2.8Z' }), h('path', { key: 'b', d: 'M9.6 3.8l2 2' })]); }
    function IconEllipsis(p) {
      return svg(p, [3.5, 8, 12.5].map(function (x, i) { return h('circle', { key: i, cx: x, cy: 8, r: 1.25, fill: 'currentColor', stroke: 'none' }); }));
    }
    function IconReturn(p) { return svg(p, [h('path', { key: 'a', d: 'M2.5 8h10' }), h('path', { key: 'b', d: 'M9 4.5 12.5 8 9 11.5' })]); }
    function IconExpand(p) {
      return svg(p, [h('rect', { key: 'a', x: 2, y: 2.5, width: 12, height: 11, rx: 2 }), h('path', { key: 'b', d: 'M6.3 2.5v11' }), h('path', { key: 'c', d: 'M9 5.6 11.4 8 9 10.4' })]);
    }

    function Dot(props) {
      var state = props.state || 'idle';
      var label = props.label || state;
      return h('span', { className: 'dso-dot dso-dot--' + state, role: 'img', 'aria-label': label, title: label });
    }

    function AggBadges(props) {
      var agg = props.agg || {};
      var parts = [];
      if (agg.waiting > 0) parts.push(h('span', { key: 'w', className: 'dso-badge dso-badge--warning', title: agg.waiting + ' 个会话等待你确认 / 回答' }, h(Dot, { state: 'warning', label: '等待确认' }), String(agg.waiting)));
      if (agg.running > 0) parts.push(h('span', { key: 'r', className: 'dso-badge dso-badge--ongoing', title: agg.running + ' 个会话正在运行' }, h(Dot, { state: 'ongoing', label: '运行中' }), String(agg.running)));
      if (agg.unread > 0) parts.push(h('span', { key: 'u', className: 'dso-badge ' + (agg.failed > 0 ? 'dso-badge--error' : 'dso-badge--done'), title: agg.unread + ' 个会话有未读结果' + (agg.failed > 0 ? '（其中 ' + agg.failed + ' 个失败）' : '') }, h(Dot, { state: agg.failed > 0 ? 'error' : 'done', label: '未读' }), String(agg.unread)));
      return parts.length === 0 ? null : h(React.Fragment, null, parts);
    }

    /* ------------------------------------------------------------------ *
     * Components
     * ------------------------------------------------------------------ */
    function CurrentCard(props) {
      var current = props.current;
      var ws = props.ws;
      var status = props.status;
      var pinned = props.pinned;
      var title = current ? sessionDisplayTitle(current) : '';
      var pinButton = current && !current.blank
        ? h('button', {
          type: 'button', className: 'dso-pinbtn' + (pinned ? ' is-on' : ''),
          'aria-pressed': pinned, title: pinned ? '取消置顶当前会话（恢复其原顺序）' : '置顶当前会话（持久保存到 DSH）',
          onClick: function (e) { e.stopPropagation(); props.onTogglePin(current.id, pinned); },
        }, h(IconPin, { size: 11 }), h('span', null, pinned ? '会话已置顶' : '置顶会话'))
        : null;
      return h('section', { className: 'dso-current', 'aria-label': '当前工作' },
        h('div', { className: 'dso-current-head' },
          h('span', { className: 'dso-current-kicker' }, h('span', { className: 'dso-current-mark', 'aria-hidden': 'true' }), '当前工作'),
          pinButton
        ),
        ws
          ? h('div', { className: 'dso-current-ws', title: ws.path },
            h('span', { className: 'dso-current-wsname' }, workspaceLabel(ws)),
            h('span', { className: 'dso-chip' }, DOMAIN_LABEL[classifyWorkspace(ws.path)] || '其他')
          )
          : h('div', { className: 'dso-current-ws' },
            h('span', { className: 'dso-current-wsname' + (current ? '' : ' is-muted') }, current ? '未归组会话' : '尚未选择会话')
          ),
        current
          ? h('button', { type: 'button', className: 'dso-current-session', onClick: props.onOpen, title: '回到当前会话' },
            h(Dot, { state: dotState(status), label: statusLabel(status) }),
            h('span', { className: 'dso-current-title' }, title),
            h('span', { className: 'dso-current-status' }, statusLabel(status)),
            h(IconReturn, { size: 12 })
          )
          : h('div', { className: 'dso-current-empty' }, '从下方工作区打开一个会话，它所属的工作区会被提到最上面。'),
        ws ? h('div', { className: 'dso-current-path', title: ws.path }, abbreviatePath(ws.path)) : null
      );
    }

    function SessionRow(props) {
      var s = props.session;
      var opener = useRef(null);
      if (opener.current === null) opener.current = 'dso-sess-' + Math.random().toString(36).slice(2, 10);
      var status = statusOf(props.statuses, s);
      var st = dotState(status);
      var handlers = {
        onClick: function () { props.onOpen(s.id); },
        onKeyDown: function (e) {
          if (e.key === 'Enter' || e.key === ' ') {
            if (e.target !== e.currentTarget) return;
            if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            e.preventDefault();
            props.onOpen(s.id);
          }
        },
      };
      var trigger = props.getTriggerProps
        ? props.getTriggerProps({ kind: 'session', value: { sessionId: s.id, displayTitle: s.title != null ? String(s.title).trim() : '' } }, handlers, opener.current)
        : handlers;
      var cls = 'dso-session' + (props.selected ? ' is-selected' : '') + (props.pinned ? ' is-pinned' : '');
      return h('div', Object.assign({ className: cls, role: 'treeitem', 'aria-selected': !!props.selected, title: statusLabel(status) }, trigger),
        h(Dot, { state: st, label: statusLabel(status) }),
        h('span', { className: 'dso-session-title' }, sessionDisplayTitle(s)),
        s.blank ? null : h('span', { className: 'dso-session-time' }, formatRelative(s.updatedAt, props.now)),
        props.pinned ? h('span', { className: 'dso-pinmark', title: '已置顶', 'aria-label': '已置顶' }, h(IconPin, { size: 11 })) : null,
        h('span', { className: 'dso-session-actions' },
          s.blank ? null : h('button', {
            type: 'button', className: 'dso-iconbtn dso-row-act', 'aria-pressed': !!props.pinned,
            title: props.pinned ? '取消置顶会话' : '置顶会话', 'aria-label': props.pinned ? '取消置顶会话' : '置顶会话',
            onClick: function (e) { e.preventDefault(); e.stopPropagation(); props.onTogglePin(s.id, !!props.pinned); },
          }, h(IconPin, { size: 12 })),
          h('button', {
            type: 'button', className: 'dso-iconbtn dso-row-act', title: '更多操作（重命名 / 分支 / 归档等，右键同样可用）', 'aria-label': '更多操作',
            onClick: function (e) { e.preventDefault(); e.stopPropagation(); props.onMenu(s, e.currentTarget); },
          }, h(IconEllipsis, { size: 14 }))
        )
      );
    }

    function WorkspaceRow(props) {
      var ws = props.ws;
      var List = props.list;
      var canCreate = props.useWorkspaceAccess(ws.workspaceId, 'session/create');
      var archivedSet = props.archivedSet;
      var pinnedSet = props.pinnedSet;
      var byId = (List && List.byId) || {};
      var allMembers = [];
      (ws.sessionIds || []).forEach(function (id) {
        var s = byId[id];
        if (s && s.origin !== 'subagent' && s.origin !== 'side' && !archivedSet.has(s.id)) allMembers.push(s);
      });
      var agg = aggregateStatus(allMembers, props.statuses);
      var sessions = props.expanded
        ? visibleMembers(ws, List, pinnedSet, archivedSet, props.currentId)
        : [];
      var isCurrent = !!props.isCurrent;
      // Right-click / ContextMenu key on a Workspace header opens the official
      // workspace menu (rename / delete / archive-all-sessions), which these
      // rows would otherwise lose by replacing the shipped browser.
      var wsOpener = useRef(null);
      if (wsOpener.current === null) wsOpener.current = 'dso-ws-' + Math.random().toString(36).slice(2, 10);
      var toggleHandlers = { onClick: props.onToggle };
      var wsTrigger = props.getTriggerProps
        ? props.getTriggerProps({ kind: 'workspace', value: { workspaceId: ws.workspaceId, path: ws.path, displayTitle: props.label } }, toggleHandlers, wsOpener.current)
        : toggleHandlers;
      var head = h('div', { className: 'dso-ws-head' },
        h('button', Object.assign({
          type: 'button', className: 'dso-ws-toggle', 'aria-expanded': !!props.expanded,
          title: workspaceTooltip(ws, props.expanded) + (typeof props.getTriggerProps === 'function' ? '\n右键：工作区菜单（重命名 / 删除 / 归档全部会话）' : ''),
        }, wsTrigger),
          h('span', { className: 'dso-chev' + (props.expanded ? ' open' : '') }, h(IconChevron, { size: 11 })),
          h('span', { className: 'dso-folder' + (isCurrent ? ' is-current' : '') }, h(IconFolder, { size: 15, open: props.expanded })),
          h('span', { className: 'dso-ws-text' },
            h('span', { className: 'dso-ws-name' }, props.label),
            props.hint ? h('span', { className: 'dso-ws-hint', title: (ws.mergedCount > 1 ? '已合并 ' + ws.mergedCount + ' 处路径，会话合并显示 → ' : '同名工作区：以路径尾段区分 → ') + (ws.mergedPaths || [ws.path]).join('\n') }, props.hint) : null
          )
        ),
        h('span', { className: 'dso-ws-meta' },
          h(AggBadges, { agg: agg }),
          h('span', { className: 'dso-count', title: '会话数（不含已归档）' }, String(allMembers.length)),
          canCreate ? h('button', {
            type: 'button', className: 'dso-iconbtn dso-ws-add', title: '在此工作区新建会话', 'aria-label': '在 ' + props.label + ' 新建会话',
            onClick: function (e) { e.stopPropagation(); props.onNew(ws.workspaceId); },
          }, h(IconPlus, { size: 13 })) : null
        )
      );
      return h('div', { className: 'dso-ws' + (isCurrent ? ' is-current' : '') + (ws.mergedCount > 1 ? ' is-merged' : ''), 'data-workspace-id': ws.workspaceId, 'data-merged-from': ws.mergedFrom ? ws.mergedFrom.join(' ') : undefined },
        head,
        props.expanded
          ? h('div', { className: 'dso-ws-body', role: 'group', 'aria-label': props.label },
            sessions.length === 0
              ? h('div', { className: 'dso-ws-empty' }, '这里还没有未归档的会话')
              : sessions.map(function (s) {
                return h(SessionRow, {
                  key: s.id, session: s, statuses: props.statuses, now: props.now,
                  selected: s.id === props.currentId, pinned: pinnedSet.has(s.id) && !s.blank,
                  onOpen: props.onOpen, onTogglePin: props.onTogglePin, getTriggerProps: props.getTriggerProps,
                  onMenu: props.onMenu,
                });
              })
          )
          : null
      );
    }

    function ArchivedRow(props) {
      var s = props.session;
      var status = statusOf(props.statuses, s);
      var wsLabel = props.workspaceLabel;
      return h('div', { className: 'dso-arch-row', role: 'treeitem', title: '已归档会话：先恢复再打开' },
        h(IconArchive, { size: 13 }),
        h('div', { className: 'dso-arch-text' },
          h('span', { className: 'dso-arch-title' }, sessionDisplayTitle(s)),
          h('span', { className: 'dso-arch-sub' }, wsLabel + ' · ' + formatRelative(s.updatedAt, props.now))
        ),
        h('button', {
          type: 'button', className: 'dso-restore', title: '从归档恢复此会话，回到它原工作区的位置',
          onClick: function (e) { e.stopPropagation(); props.onRestore(s.id); },
        }, '恢复')
      );
    }

    function SearchResults(props) {
      var query = props.query.trim();
      var list = props.list;
      var Local = props.now;
      var remote = props.remote;
      var byId = (list && list.byId) || {};
      var ql = query.toLowerCase();
      var local = useMemo(function () {
        var out = [];
        (list.ids || []).forEach(function (id) {
          var s = byId[id];
          if (!s || s.blank || s.origin === 'subagent' || s.origin === 'side') return;
          var t = String(s.title || '').toLowerCase();
          if (t !== '' && t.indexOf(ql) !== -1) out.push(s);
        });
        return out.sort(byUpdatedDesc);
      }, [list, ql]);
      var items = [];
      var seen = {};
      var remoteFresh = remote && remote.query === query;
      var snippetById = {};
      if (remoteFresh && remote.status === 'ready') {
        (remote.items || []).forEach(function (r) { if (r && r.sessionId) snippetById[r.sessionId] = r.snippet || ''; });
      }
      local.forEach(function (s) {
        if (seen[s.id]) return;
        seen[s.id] = true;
        items.push({ s: s, snippet: snippetById[s.id] || '' });
      });
      if (remoteFresh && remote.status === 'ready') {
        (remote.items || []).forEach(function (r) {
          var s = r && byId[r.sessionId];
          if (!s || seen[s.id] || s.blank || s.origin === 'subagent' || s.origin === 'side') return;
          seen[s.id] = true;
          items.push({ s: s, snippet: r.snippet || '' });
        });
      }
      var loading = !remoteFresh || remote.status === 'loading' || remote.status === 'idle';
      var error = remoteFresh && remote.status === 'error';
      var cls = 'dso-workspace-label';
      return h('div', { className: 'dso-searchlist', role: 'list', 'aria-label': '搜索结果' },
        h('div', { className: 'dso-search-head' }, '搜索结果 · ' + items.length + (loading ? ' · 正在搜索内容…' : '')),
        items.length === 0 && !loading
          ? h('div', { className: 'dso-empty' }, error ? '会话内容搜索暂不可用；标题中也没有匹配项。' : '没有找到匹配的会话。试试更短的关键词。')
          : null,
        items.map(function (item) {
          var s = item.s;
          var archived = props.archivedSet.has(s.id);
          var pinned = props.pinnedSet.has(s.id) && !archived;
          var ws = props.workspaceById[s.id];
          var status = statusOf(props.statuses, s);
          return h('div', {
            key: s.id, className: 'dso-result', role: 'listitem', tabIndex: 0, title: s.title || '',
            onClick: function () { props.onOpen(s.id); },
            onKeyDown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onOpen(s.id); } },
          },
            h('div', { className: 'dso-result-main' },
              h(Dot, { state: dotState(status), label: statusLabel(status) }),
              h('span', { className: 'dso-result-title' }, sessionDisplayTitle(s)),
              archived ? h('span', { className: 'dso-tag dso-tag--archived' }, '已归档') : null,
              pinned ? h('span', { className: 'dso-pinmark', title: '已置顶' }, h(IconPin, { size: 11 })) : null,
              h('span', { className: 'dso-result-meta' }, formatRelative(s.updatedAt, props.now))
            ),
            h('div', { className: 'dso-result-sub' },
              ws ? h('span', { className: 'dso-result-ws' }, workspaceLabel(ws) + (ws.path ? ' · ' + abbreviatePath(ws.path) : '')) : null
            ),
            item.snippet ? h('div', { className: 'dso-result-snippet' }, String(item.snippet).replace(/\s+/g, ' ').slice(0, 180)) : null
          );
        }),
        loading && items.length > 0 ? h('div', { className: 'dso-search-note' }, '正在补充会话内容匹配…') : null,
        remoteFresh && remote.status === 'ready' && remote.hasMore ? h('div', { className: 'dso-search-note' }, '结果较多，只显示前一部分；再输入一些关键词可缩小范围。') : null,
        error ? h('div', { className: 'dso-search-note' }, '会话内容搜索不可用，当前只显示标题匹配。') : null
      );
    }

    /* ------------------------------------------------------------------ *
     * Workspace rename / delete dialogs
     *
     * The official ui-workspace plugin registers the workspace context menu
     * items (rename / delete / archive all). Clicking rename or delete only
     * sets its internal workspace-action request; the official WorkspaceBrowser
     * is the component that would read that request and render the dialogs.
     * Since we shadow sidebar.workspaces, we render the dialogs ourselves from
     * the same request hook and call the official renameWorkspace /
     * deleteWorkspace / settleWorkspaceAction props.
     * ------------------------------------------------------------------ */
    function WorkspaceActionDialogs(props) {
      var request = props.request;
      var action = request.action;
      var workspaceId = request.workspaceId;
      var isRename = action === 'rename';
      var storedTitle = request.storedTitle != null ? String(request.storedTitle) : '';
      var initialDraft = request.displayTitle != null ? String(request.displayTitle) : '';
      var draftState = useState(isRename ? initialDraft : '');
      var draft = draftState[0];
      var setDraft = draftState[1];
      var busyState = useState(false);
      var busy = busyState[0];
      var setBusy = busyState[1];
      var errorState = useState(null);
      var error = errorState[0];
      var setError = errorState[1];
      var inputRef = useRef(null);
      var composingRef = useRef(false);
      useEffect(function () {
        if (isRename && inputRef.current) {
          try { inputRef.current.focus(); inputRef.current.select(); } catch (e) {}
        }
      }, []);

      var trimmed = String(draft || '').trim();
      var duplicate = isRename && trimmed !== '' && (props.workspaces || []).some(function (w) {
        return w.workspaceId !== workspaceId && workspaceLabel(w) === trimmed;
      });
      var renameBlocked = busy || trimmed === '' || trimmed === storedTitle || duplicate;

      var close = useCallback(function () {
        if (busy) return;
        setError(null);
        props.settleWorkspaceAction();
      }, [busy, props.settleWorkspaceAction]);

      var confirmRename = useCallback(function () {
        if (renameBlocked) return;
        setBusy(true);
        setError(null);
        Promise.resolve().then(function () {
          return props.renameWorkspace(workspaceId, trimmed);
        }).then(function () {
          setBusy(false);
          props.settleWorkspaceAction();
        }).catch(function (err) {
          setBusy(false);
          setError(String(err && err.message ? err.message : err));
        });
      }, [renameBlocked, workspaceId, trimmed, props.renameWorkspace, props.settleWorkspaceAction]);

      var confirmDelete = useCallback(function () {
        if (busy) return;
        setBusy(true);
        setError(null);
        Promise.resolve().then(function () {
          return props.deleteWorkspace(workspaceId);
        }).then(function () {
          setBusy(false);
          props.settleWorkspaceAction();
        }).catch(function (err) {
          setBusy(false);
          setError(String(err && err.message ? err.message : err));
        });
      }, [busy, workspaceId, props.deleteWorkspace, props.settleWorkspaceAction]);

      var onKeyDown = function (e) {
        if (e.key === 'Escape') { e.preventDefault(); close(); return; }
        if (isRename && e.key === 'Enter' && !composingRef.current) { e.preventDefault(); confirmRename(); }
      };

      var title = isRename ? '重命名工作区' : '删除工作区';
      var displayName = isRename ? initialDraft : (initialDraft || storedTitle);
      var body;
      if (isRename) {
        body = h(React.Fragment, null,
          h('input', {
            ref: inputRef, className: 'dso-dlg-input', type: 'text', value: draft, spellCheck: false, autoComplete: 'off',
            'aria-label': '工作区名称', placeholder: '工作区名称', disabled: busy,
            onChange: function (e) { setDraft(e.target.value); if (error) setError(null); },
            onCompositionStart: function () { composingRef.current = true; },
            onCompositionEnd: function () { composingRef.current = false; },
            onKeyDown: function (e) { if (e.key === 'Enter' && !composingRef.current) { e.preventDefault(); confirmRename(); } },
          }),
          duplicate ? h('div', { className: 'dso-dlg-error', role: 'alert' }, '已有同名工作区「' + trimmed + '」，请换一个名称。') : null,
          error ? h('div', { className: 'dso-dlg-error', role: 'alert' }, '重命名失败：' + error) : null
        );
      } else {
        body = h(React.Fragment, null,
          h('p', { className: 'dso-dlg-desc' }, '将把「' + displayName + '」从工作区列表中移除。磁盘上的文件夹和会话记录会保留，其会话将显示在「未分组」下。'),
          busy ? h('div', { className: 'dso-dlg-desc', role: 'status' }, '正在删除…') : null,
          error ? h('div', { className: 'dso-dlg-error', role: 'alert' }, '删除失败：' + error) : null
        );
      }

      return h('div', {
        className: 'dso-dlg-overlay', role: 'presentation',
        onMouseDown: function (e) { if (e.target === e.currentTarget) close(); },
      },
        h('div', {
          className: 'dso-dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': title,
          onKeyDown: onKeyDown,
        },
          h('div', { className: 'dso-dlg-title' }, title),
          body,
          h('div', { className: 'dso-dlg-actions' },
            h('button', { type: 'button', className: 'dso-dlg-btn', disabled: busy, onClick: close }, '取消'),
            isRename
              ? h('button', { type: 'button', className: 'dso-dlg-btn dso-dlg-btn--primary', disabled: renameBlocked, onClick: confirmRename }, '重命名')
              : h('button', { type: 'button', className: 'dso-dlg-btn dso-dlg-btn--danger', disabled: busy, onClick: confirmDelete }, '删除工作区')
          )
        )
      );
    }

    /* ------------------------------------------------------------------ *
     * Root component
     * ------------------------------------------------------------------ */
    function Organizer(props) {
      var wide = props.wide;
      var expandSidebar = props.expandSidebar;
      var useSessions = props.useSessions;
      var useWorkspaces = props.useWorkspaces;
      var useSessionStatus = props.useSessionStatus;
      var usePanelInfo = props.usePanelInfo;
      var useWorkspaceAccess = props.useWorkspaceAccess;
      var useContextMenu = props.useContextMenu;
      var dsoOpen = props.dsoOpen;
      var dsoStart = props.dsoStart;
      var dsoPin = props.dsoPin;
      var dsoUnpin = props.dsoUnpin;
      var dsoUnarchive = props.dsoUnarchive;
      var dsoSearchSessions = props.dsoSearchSessions;
      var dsoOpenMenu = props.dsoOpenMenu;
      var useWorkspaceActionRequest = props.useWorkspaceActionRequest;
      var renameWorkspace = props.dsoRenameWorkspace || props.renameWorkspace;
      var deleteWorkspace = props.dsoDeleteWorkspace || props.deleteWorkspace;
      var settleWorkspaceAction = props.dsoSettleWorkspaceAction || props.settleWorkspaceAction;
      // Official ui-workspace context menu items (rename / delete) only set an
      // internal request store; the official WorkspaceBrowser rendered the dialogs.
      // We shadow that slot, so read the same request hook here and render them.
      var wsActionRequest = typeof useWorkspaceActionRequest === 'function'
        ? useWorkspaceActionRequest(function (v) { return v; })
        : null;

      var list = useSessions(function (s) { return s; });
      var snap = useWorkspaces(function (s) { return s; });
      var statuses = useSessionStatus(function (s) { return s; });
      var panelActive = usePanelInfo(function (info) { return info.activePanelId !== null; });
      var menuBindings = typeof useContextMenu === 'function' ? useContextMenu() : undefined;
      var getTriggerProps = menuBindings ? menuBindings.getTriggerProps : undefined;

      var viewState = useState(loadViewState);
      var view = viewState[0];
      var setView = viewState[1];
      useEffect(function () { saveViewState(view); }, [view]);

      var searchState = useState(false);
      var searchOpen = searchState[0];
      var setSearchOpen = searchState[1];
      var queryState = useState('');
      var query = queryState[0];
      var setQuery = queryState[1];
      var searchInput = useRef(null);
      useEffect(function () {
        if (searchOpen && searchInput.current) searchInput.current.focus();
      }, [searchOpen]);

      var toastState = useState(null);
      var toast = toastState[0];
      var setToast = toastState[1];
      var toastTimer = useRef(null);
      var notify = useCallback(function (text, tone) {
        setToast({ text: text, tone: tone || 'info' });
        if (toastTimer.current) clearTimeout(toastTimer.current);
        toastTimer.current = setTimeout(function () { setToast(null); }, 3800);
      }, []);
      useEffect(function () { return function () { if (toastTimer.current) clearTimeout(toastTimer.current); }; }, []);

      var remoteState = useState({ query: '', status: 'idle', items: [], hasMore: false });
      var remote = remoteState[0];
      var setRemote = remoteState[1];
      var trimmedQuery = query.trim();
      useEffect(function () {
        if (trimmedQuery === '') {
          setRemote({ query: '', status: 'idle', items: [], hasMore: false });
          return undefined;
        }
        var controller = new AbortController();
        setRemote({ query: trimmedQuery, status: 'loading', items: [], hasMore: false });
        var timer = setTimeout(function () {
          Promise.resolve(dsoSearchSessions(trimmedQuery, controller.signal)).then(function (result) {
            if (controller.signal.aborted) return;
            setRemote({
              query: trimmedQuery, status: 'ready',
              items: result && result.items ? result.items : [], hasMore: !!(result && result.hasMore),
            });
          }).catch(function () {
            if (controller.signal.aborted) return;
            setRemote({ query: trimmedQuery, status: 'error', items: [], hasMore: false });
          });
        }, 250);
        return function () { clearTimeout(timer); controller.abort(); };
      }, [trimmedQuery, dsoSearchSessions]);

      var archivedSet = useMemo(function () {
        var set = new Set();
        (snap.archivedSessionIds || []).forEach(function (id) { set.add(id); });
        return set;
      }, [snap.archivedSessionIds]);
      var pinnedSet = useMemo(function () {
        var set = new Set();
        (snap.pinnedSessionIds || []).forEach(function (id) { set.add(id); });
        return set;
      }, [snap.pinnedSessionIds]);

      var rawWorkspaces = useMemo(function () { return normalizeWorkspaces(snap.items || []); }, [snap.items]);
      var workspaces = useMemo(function () { return mergeWorkspaces(rawWorkspaces); }, [rawWorkspaces]);
      var suffixes = useMemo(function () { return distinguishingSuffixes(workspaces); }, [workspaces]);
      var grouped = useMemo(function () { return orderedDomains(workspaces); }, [workspaces]);
      var wsById = useMemo(function () {
        var map = {};
        workspaces.forEach(function (ws) { map[ws.workspaceId] = ws; });
        return map;
      }, [workspaces]);
      var workspaceBySession = useMemo(function () {
        var map = {};
        workspaces.forEach(function (ws) {
          (ws.sessionIds || []).forEach(function (id) { if (!map[id]) map[id] = ws; });
        });
        return map;
      }, [workspaces]);

      var currentId = panelActive ? undefined : findCurrentRowSessionId(list);
      var currentSummary = currentId ? list.byId[currentId] : undefined;
      var currentWs = currentId ? wsById[workspaceBySession[currentId] ? workspaceBySession[currentId].workspaceId : ''] : undefined;
      if (currentWs && !(currentWs.sessionIds || []).includes(currentId)) currentWs = undefined;
      var currentStatus = currentSummary ? statusOf(statuses, currentSummary) : undefined;
      var currentPinned = !!(currentSummary && pinnedSet.has(currentId) && !archivedSet.has(currentId));
      var mapWs = workspaceBySession;

      var isExpanded = useCallback(function (wsId) {
        if (Object.prototype.hasOwnProperty.call(view.expandedWorkspaces, wsId)) return view.expandedWorkspaces[wsId] === true;
        return !!(currentWs && currentWs.workspaceId === wsId);
      }, [view.expandedWorkspaces, currentWs]);

      var toggleWorkspace = useCallback(function (wsId) {
        var next = !isExpanded(wsId);
        setView(function (v) {
          var map = Object.assign({}, v.expandedWorkspaces);
          map[wsId] = next;
          return Object.assign({}, v, { expandedWorkspaces: map });
        });
      }, [isExpanded]);

      var toggleDomain = useCallback(function (key) {
        setView(function (v) {
          var map = Object.assign({}, v.collapsedDomains);
          if (map[key]) delete map[key]; else map[key] = true;
          return Object.assign({}, v, { collapsedDomains: map });
        });
      }, []);

      var togglePinCurrent = useCallback(function () {
        setView(function (v) { return Object.assign({}, v, { pinCurrent: !v.pinCurrent }); });
      }, []);

      var toggleArchived = useCallback(function () {
        setView(function (v) { return Object.assign({}, v, { archivedExpanded: !v.archivedExpanded }); });
      }, []);

      var toggleRunPinned = useCallback(function () {
        setView(function (v) { return Object.assign({}, v, { runPinned: !v.runPinned }); });
      }, []);

      var toggleRecentShown = useCallback(function () {
        setView(function (v) { return Object.assign({}, v, { recentShown: v.recentShown === false }); });
      }, []);

      var toggleRecentExpanded = useCallback(function () {
        setView(function (v) { return Object.assign({}, v, { recentExpanded: v.recentExpanded === false }); });
      }, []);

      var runningRows = useMemo(function () {
        return collectRunningRows(list, statuses, pinnedSet, archivedSet);
      }, [list, statuses, pinnedSet, archivedSet]);

      var handleOpen = useCallback(function (id) {
        if (archivedSet.has(id)) {
          notify('已归档会话不能直接打开；请在「已归档」区恢复后再打开。', 'warning');
          return;
        }
        try { dsoOpen(id); } catch (e) {
          console.warn('sidebar-organizer: open failed', e);
          notify('打开会话失败，请重试。', 'error');
        }
      }, [archivedSet, dsoOpen, notify]);

      /*
       * 常驻行：用户在「添加常驻」里自选的快捷会话。公开版默认不按标题自动收录
       * （RESIDENT_TITLES 为空）；兼容自动识别旧的「常驻·…」前缀标题。
       * 这些会话仍是普通顶层会话，仍归各自工作区；这里只是额外提供直达、别名与排序。
       * 挂在某会话下的 subagent 技术子会话以 ↳ 缩进显示。纯读取会话列表。
       */
      var RESIDENT_TITLES = [];
      function isResidentTitle(title) {
        if (!title) return false;
        if (title.indexOf('常驻·') === 0) return true;
        return RESIDENT_TITLES.indexOf(String(title).trim()) !== -1;
      }
      // 常驻块：标题与排序是侧栏视图状态（localStorage，与折叠/置顶开关同存一处），不改会话数据。
      var residentLabel = (view.residentLabel && String(view.residentLabel).trim()) || '常驻';
      var residentOrder = Array.isArray(view.residentOrder) ? view.residentOrder : [];
      var residentAliases = (view.residentAliases && typeof view.residentAliases === 'object' && !Array.isArray(view.residentAliases)) ? view.residentAliases : {};
      // 取消常驻的 id 与提升为常驻的 id：来自视图状态，缺省/旧版本数据视为空数组。
      var residentHidden = Array.isArray(view.residentHidden) ? view.residentHidden : [];
      var residentAdded = Array.isArray(view.residentAdded) ? view.residentAdded : [];
      var residentDragId = useRef(null);
      var residentEditingRef = useRef(null);
      var residentRowsRef = useRef([]);
      var [residentDropId, setResidentDropId] = useState(null);
      var [residentLabelEditing, setResidentLabelEditing] = useState(false);
      var [residentLabelDraft, setResidentLabelDraft] = useState('');
      var [residentEditId, setResidentEditId] = useState(null);
      var [residentDraft, setResidentDraft] = useState('');
      var [residentPickerOpen, setResidentPickerOpen] = useState(false);
      var [residentPickerQuery, setResidentPickerQuery] = useState('');
      function residentDisplayName(s) {
        if (!s) return '';
        var a = residentAliases[s.id];
        return a && String(a).trim() ? String(a).trim() : sessionDisplayTitle(s);
      }
      var commitResidentLabel = useCallback(function () {
        var next = String(residentLabelDraft || '').trim().slice(0, 24);
        setResidentLabelEditing(false);
        setView(function (v) { return Object.assign({}, v, { residentLabel: next || '常驻' }); });
        notify(next ? '常驻标签已改为「' + next + '」。' : '已恢复默认标签「常驻」。', 'success');
      }, [residentLabelDraft, notify]);
      var beginEditResident = useCallback(function (id) {
        var s = list.byId[id];
        if (!s) return;
        residentEditingRef.current = id;
        setResidentDraft(residentAliases[id] || sessionDisplayTitle(s));
        setResidentEditId(id);
      }, [list.byId, residentAliases]);
      var cancelEditResident = useCallback(function (id) {
        if (residentEditingRef.current !== id) return;
        residentEditingRef.current = null;
        setResidentEditId(null);
      }, []);
      var commitResidentAlias = useCallback(function (id, raw) {
        if (residentEditingRef.current !== id) return;
        residentEditingRef.current = null;
        setResidentEditId(null);
        var s = list.byId[id];
        var orig = s ? sessionDisplayTitle(s) : '';
        var next = String(raw == null ? '' : raw).trim().slice(0, 24);
        setView(function (v) {
          var m = Object.assign({}, v.residentAliases || {});
          if (next && next !== orig) m[id] = next; else delete m[id];
          return Object.assign({}, v, { residentAliases: m });
        });
        if (!next) notify('已清除常驻显示别名，恢复原名「' + orig + '」。', 'success');
        else if (next === orig) notify('已恢复原名「' + orig + '」。', 'success');
        else notify('常驻显示名已改为「' + next + '」（只改侧栏显示，不改会话标题）。', 'success');
      }, [list.byId, notify]);
      var hideResident = useCallback(function (id) {
        var s = list.byId[id];
        var name = (residentAliases[id] && String(residentAliases[id]).trim()) || (s ? sessionDisplayTitle(s) : '');
        if (residentEditingRef.current === id) { residentEditingRef.current = null; setResidentEditId(null); }
        setView(function (v) {
          var hidden = Array.isArray(v.residentHidden) ? v.residentHidden.slice() : [];
          if (hidden.indexOf(id) === -1) hidden.push(id);
          var added = Array.isArray(v.residentAdded) ? v.residentAdded.filter(function (x) { return x !== id; }) : [];
          // 取消常驻时清掉该 id 的显示别名；**不动 residentOrder**（用户保存的排序在重新添加后原样生效）。
          var aliases = Object.assign({}, v.residentAliases || {});
          delete aliases[id];
          return Object.assign({}, v, { residentHidden: hidden, residentAdded: added, residentAliases: aliases });
        });
        notify('已取消' + residentLabel + '：' + name + '（可在 + 添加' + residentLabel + ' 里加回）', 'success');
      }, [list.byId, residentAliases, residentLabel, notify]);
      var addResident = useCallback(function (id) {
        var s = list.byId[id];
        if (!s) return;
        var name = (residentAliases[id] && String(residentAliases[id]).trim()) || sessionDisplayTitle(s);
        if (residentEditingRef.current === id) { residentEditingRef.current = null; setResidentEditId(null); }
        setView(function (v) {
          var hidden = Array.isArray(v.residentHidden) ? v.residentHidden.filter(function (x) { return x !== id; }) : [];
          var added = Array.isArray(v.residentAdded) ? v.residentAdded.slice() : [];
          if (added.indexOf(id) === -1) added.push(id);
          return Object.assign({}, v, { residentHidden: hidden, residentAdded: added });
        });
        setResidentPickerOpen(false);
        setResidentPickerQuery('');
        notify('已添加' + residentLabel + '：' + name + '（只改侧栏显示，不改会话标题或置顶；点 × 可取消）。', 'success');
      }, [list.byId, residentAliases, residentLabel, notify]);
      var moveResident = useCallback(function (fromId, toId) {
        if (!fromId || !toId || fromId === toId) return;
        setView(function (v) {
          var ids = (v.residentOrder || []).slice();
          // 将当前可见顺序作为基准并入已保存顺序，再交换位置
          var visible = (residentRowsRef.current || []).map(function (row) { return row.session.id; });
          visible.forEach(function (id) { if (ids.indexOf(id) === -1) ids.push(id); });
          var a = ids.indexOf(fromId);
          var b = ids.indexOf(toId);
          if (a === -1 || b === -1) return v;
          ids.splice(a, 1);
          ids.splice(b, 0, fromId);
          return Object.assign({}, v, { residentOrder: ids });
        });
      }, []);
      var residentRows = useMemo(function () {
        var byId = list.byId || {};
        var rows = [];
        var byResident = {};
        var hiddenMap = {};
        (view.residentHidden || []).forEach(function (id) { hiddenMap[id] = true; });
        var addedMap = {};
        (view.residentAdded || []).forEach(function (id) { addedMap[id] = true; });
        (list.ids || []).forEach(function (id) {
          var s = byId[id];
          if (!s || s.blank) return;
          if (archivedSet.has(id)) return;
          if (s.origin === 'subagent' || s.origin === 'side') {
            if (s.origin === 'subagent' && s.parentId && byResident[s.parentId]) byResident[s.parentId].children.push(s);
            return;
          }
          if (hiddenMap[id] && !addedMap[id]) return;
          var title = sessionDisplayTitle(s);
          if (isResidentTitle(title) || addedMap[id]) {
            var row = { session: s, children: [] };
            rows.push(row);
            byResident[id] = row;
          }
        });
        rows.forEach(function (row) {
          row.children.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
        });
        rows.sort(function (a, b) {
          var ao = residentOrder.indexOf(a.session.id);
          var bo = residentOrder.indexOf(b.session.id);
          var ah = ao !== -1, bh = bo !== -1;
          if (ah && bh) return ao - bo;
          if (ah !== bh) return ah ? -1 : 1;
          var ap = pinnedSet.has(a.session.id) && !a.session.archived;
          var bp = pinnedSet.has(b.session.id) && !b.session.archived;
          if (ap !== bp) return ap ? -1 : 1;
          return (b.session.updatedAt || 0) - (a.session.updatedAt || 0);
        });
        return rows;
      }, [list, pinnedSet, archivedSet, residentOrder, view.residentHidden, view.residentAdded]);
      residentRowsRef.current = residentRows;

      var residentIds = useMemo(function () {
        var set = {};
        residentRows.forEach(function (row) { set[row.session.id] = true; });
        return set;
      }, [residentRows]);

      /* 可提升为常驻的候选：未归档、非空白、非 subagent/side 的顶层普通会话（不在当前常驻块中）。 */
      var residentCandidates = useMemo(function () {
        var arr = [];
        (list.ids || []).forEach(function (id) {
          var s = (list.byId || {})[id];
          if (!s || s.blank) return;
          if (archivedSet.has(id)) return;
          if (s.origin === 'subagent' || s.origin === 'side') return;
          if (residentIds[id]) return;
          arr.push(s);
        });
        return arr.sort(byUpdatedDesc);
      }, [list, archivedSet, residentIds]);
      var residentPickerRows = useMemo(function () {
        var q = residentPickerQuery.trim().toLowerCase();
        var arr = residentCandidates;
        if (q) arr = arr.filter(function (s) {
          var ws = mapWs[s.id];
          var hay = (sessionDisplayTitle(s) + ' ' + (ws ? workspaceLabel(ws) : '') + ' ' + (ws && ws.path ? ws.path : '')).toLowerCase();
          return hay.indexOf(q) !== -1;
        });
        return arr;
      }, [residentCandidates, residentPickerQuery, mapWs]);

      /* 「最近」：跨工作区按更新时间倒序列出最近活跃的会话（只读；不含已归档、空白占位与技术子会话），最多 8 条。 */
      var recentRows = useMemo(function () {
        var arr = [];
        (list.ids || []).forEach(function (id) {
          var s = (list.byId || {})[id];
          if (!s || s.blank) return;
          if (archivedSet.has(id)) return;
          if (s.origin === 'subagent' || s.origin === 'side') return;
          arr.push(s);
        });
        return arr.sort(byUpdatedDesc).slice(0, 8);
      }, [list, archivedSet]);

      var handleTogglePin = useCallback(function (id, wasPinned) {
        Promise.resolve().then(function () {
          return wasPinned ? dsoUnpin(id) : dsoPin(id);
        }).catch(function (err) {
          console.warn('sidebar-organizer: pin toggle failed', err);
          notify(wasPinned ? '取消置顶失败，保留原状态。' : '置顶失败，保留原状态。', 'error');
        });
      }, [dsoPin, dsoUnpin, notify]);

      var handleNew = useCallback(function (wsId) {
        try { dsoStart(wsId); } catch (e) {
          console.warn('sidebar-organizer: start session failed', e);
          notify('新建会话失败，请重试。', 'error');
        }
      }, [dsoStart, notify]);

      var handleRestore = useCallback(function (id) {
        Promise.resolve().then(function () { return dsoUnarchive(id); }).then(function () {
          notify('已恢复会话。', 'success');
        }).catch(function (err) {
          console.warn('sidebar-organizer: unarchive failed', err);
          notify('恢复会话失败，请重试。', 'error');
        });
      }, [dsoUnarchive, notify]);

      var handleMenu = useCallback(function (session, button) {
        try {
          var rect = button.getBoundingClientRect();
          var x = Math.max(8, Math.min((window.innerWidth || 1280) - 240, rect.right - 220));
          var y = Math.min((window.innerHeight || 800) - 40, rect.bottom + 2);
          dsoOpenMenu({ kind: 'session', value: { sessionId: session.id, displayTitle: session.title != null ? String(session.title).trim() : '' } }, { x: x, y: y });
        } catch (e) {
          console.warn('sidebar-organizer: open menu failed', e);
          notify('打开会话菜单失败，请尝试右键。', 'error');
        }
      }, [dsoOpenMenu, notify]);

      var now = Date.now();
      var archivedSessions = useMemo(function () {
        var arr = [];
        (list.ids || []).forEach(function (id) {
          var s = list.byId[id];
          if (!s || !archivedSet.has(id)) return;
          if (s.origin === 'subagent' || s.origin === 'side') return;
          arr.push(s);
        });
        return arr.sort(byUpdatedDesc);
      }, [list, archivedSet]);

      /* ---------- rail (collapsed sidebar) ---------- */
      if (!wide) {
        return h('div', { className: 'dso-rail' },
          h('button', {
            type: 'button', className: 'dso-rail-btn', title: '展开侧栏 · 当前工作与工作区', 'aria-label': '展开侧栏',
            onClick: function () { expandSidebar(); },
          }, h(IconExpand, { size: 18 })),
          h('button', {
            type: 'button', className: 'dso-rail-btn', title: '搜索会话', 'aria-label': '搜索会话',
            onClick: function () { setSearchOpen(true); expandSidebar(); },
          }, h(IconSearch, { size: 16 }))
        );
      }

      /* ---------- body ---------- */
      var body = [];
      if (trimmedQuery !== '') {
        body.push(h(SearchResults, {
          key: 'search', query: query, list: list, statuses: statuses, now: now,
          archivedSet: archivedSet, pinnedSet: pinnedSet, workspaceById: mapWs,
          remote: remote, onOpen: handleOpen,
        }));
      } else {
        // 常驻块常显：零常驻（全部取消 / 干净初装 / 被归档）时也要保留「添加常驻」入口。
        {
          var resHead = residentLabelEditing
            ? h('span', { className: 'dso-res-head-edit' },
                h('input', {
                  className: 'dso-res-label-input', type: 'text', value: residentLabelDraft, maxLength: 24,
                  'aria-label': '常驻标签', placeholder: '标签（留空恢复「常驻」）', spellCheck: false, autoComplete: 'off',
                  autoFocus: true,
                  onChange: function (e) { setResidentLabelDraft(e.target.value); },
                  onBlur: function () { commitResidentLabel(); },
                  onKeyDown: function (e) {
                    if (e.key === 'Enter') { e.preventDefault(); commitResidentLabel(); }
                    else if (e.key === 'Escape') { e.preventDefault(); setResidentLabelEditing(false); }
                  },
                })
              )
            : h('button', {
                type: 'button', className: 'dso-res-title-btn', title: '点击修改常驻标签（只改侧栏显示名，不改会话标题；留空提交恢复「常驻」）',
                'aria-label': '常驻标签「' + residentLabel + '」，点击修改',
                onClick: function () { setResidentLabelDraft(residentLabel); setResidentLabelEditing(true); },
              }, residentLabel, h(IconEdit, { size: 10 }));
          body.push(h('section', { key: 'residents', className: 'dso-res-zone', 'aria-label': '常驻' },
            h('div', { className: 'dso-res-head' },
              resHead,
              h('span', { className: 'dso-res-count' }, String(residentRows.length)),
              h('button', {
                type: 'button', className: 'dso-res-add-btn' + (residentPickerOpen ? ' is-open' : ''),
                title: '添加常驻：把普通会话提升到本块显示（只改侧栏视图，不改会话标题、不置顶）',
                'aria-label': '添加常驻', 'aria-expanded': residentPickerOpen,
                onClick: function () {
                  setResidentPickerOpen(!residentPickerOpen);
                  setResidentPickerQuery('');
                },
              }, h(IconPlus, { size: 10 }), '添加常驻'),
              h('span', { className: 'dso-res-sub' }, '拖动排序 · 点击直达')
            ),
            residentPickerOpen ? h('div', { className: 'dso-res-picker', role: 'group', 'aria-label': '可添加为常驻的会话' },
              h('div', { className: 'dso-res-picker-head' },
                h('input', {
                  className: 'dso-res-picker-search', type: 'search', value: residentPickerQuery,
                  'aria-label': '搜索可添加的会话', placeholder: '搜索会话名或工作区…', spellCheck: false, autoComplete: 'off',
                  autoFocus: true,
                  onChange: function (e) { setResidentPickerQuery(e.target.value); },
                  onKeyDown: function (e) {
                    if (e.key === 'Escape') { e.preventDefault(); setResidentPickerOpen(false); setResidentPickerQuery(''); }
                  },
                }),
                h('button', {
                  type: 'button', className: 'dso-iconbtn dso-res-picker-close', title: '关闭添加常驻', 'aria-label': '关闭添加常驻',
                  onClick: function () { setResidentPickerOpen(false); setResidentPickerQuery(''); },
                }, h(IconClose, { size: 12 }))
              ),
              h('div', { className: 'dso-res-picker-list', role: 'list', 'aria-label': '可添加的会话' },
                residentPickerRows.length === 0
                  ? h('div', { className: 'dso-res-picker-empty' }, residentCandidates.length === 0 ? '没有可添加的会话' : '没有匹配的会话')
                  : residentPickerRows.map(function (s) {
                      var ws = mapWs[s.id];
                      var wsName = ws ? workspaceLabel(ws) : '未归组';
                      var tname = sessionDisplayTitle(s);
                      return h('button', {
                        key: 'addres:' + s.id, type: 'button', className: 'dso-res-picker-item',
                        title: '设为常驻：' + tname + '\n工作区：' + wsName + (ws && ws.path ? '（' + ws.path + '）' : '') + '\n只改侧栏显示，不改会话标题或置顶',
                        'aria-label': '添加常驻：' + tname,
                        'data-resident-candidate': s.id,
                        onClick: function () { addResident(s.id); },
                      },
                        h('span', { className: 'dso-res-picker-name' }, tname),
                        h('span', { className: 'dso-res-picker-ws' }, wsName)
                      );
                    })
              )
            ) : null,
            residentRows.map(function (row) {
              var s = row.session;
              var stx = statusOf(statuses, s);
              var pinned = pinnedSet.has(s.id);
              var dragging = residentDropId === s.id;
              var shownName = residentDisplayName(s);
              var origName = sessionDisplayTitle(s);
              var isEditingThis = residentEditId === s.id;
              var aliasOn = !!(residentAliases[s.id] && String(residentAliases[s.id]).trim());
              var editTitle = '重命名常驻行「' + shownName + '」：只改侧栏显示别名，不改会话标题；留空提交恢复原名「' + origName + '」';
              var hideTitle = '取消常驻「' + shownName + '」：只从常驻块移除，不归档、不删除、不改标题；可在 + 添加常驻 里加回';
              return h('div', {
                key: 'res:' + s.id,
                className: 'dso-res-group' + (dragging ? ' is-drop' : ''),
                draggable: true,
                onDragStart: function (e) {
                  residentDragId.current = s.id;
                  try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', s.id); } catch (err) {}
                },
                onDragOver: function (e) {
                  if (!residentDragId.current || residentDragId.current === s.id) return;
                  e.preventDefault();
                  try { e.dataTransfer.dropEffect = 'move'; } catch (err) {}
                  if (residentDropId !== s.id) setResidentDropId(s.id);
                },
                onDragLeave: function (e) { if (residentDropId === s.id) setResidentDropId(null); },
                onDrop: function (e) {
                  e.preventDefault();
                  var from = residentDragId.current;
                  residentDragId.current = null;
                  setResidentDropId(null);
                  if (from && from !== s.id) moveResident(from, s.id);
                },
                onDragEnd: function () { residentDragId.current = null; setResidentDropId(null); },
              },
                h('div', { className: 'dso-res-line' },
                isEditingThis ? h('div', { className: 'dso-res-edit-row' + (s.id === currentId ? ' is-current' : '') },
                  h('span', { className: 'dso-res-grip', title: '拖动排序', 'aria-hidden': 'true' }, '⋮⋮'),
                  h(Dot, { state: dotState(stx), label: statusLabel(stx) }),
                  h('input', {
                    className: 'dso-res-name-input', type: 'text', value: residentDraft, maxLength: 24,
                    'aria-label': '常驻名称', placeholder: '留空提交恢复原名', spellCheck: false, autoComplete: 'off',
                    autoFocus: true,
                    onChange: function (e) { setResidentDraft(e.target.value); },
                    onBlur: function (e) { commitResidentAlias(s.id, e && e.target ? e.target.value : residentDraft); },
                    onKeyDown: function (e) {
                      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitResidentAlias(s.id, e.currentTarget.value); }
                      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEditResident(s.id); }
                    },
                  })
                ) : h('button', {
                  type: 'button', className: 'dso-res-row' + (s.id === currentId ? ' is-current' : '') + (aliasOn ? ' has-alias' : ''),
                  title: '打开「' + origName + '」' + (aliasOn ? '（显示别名「' + shownName + '」）' : '') + (pinned ? '（已置顶）' : '') + '\n状态：' + statusLabel(stx) + '\n按住拖动可调整常驻顺序',
                  draggable: true,
                  'data-resident-session': s.id,
                  onClick: function () { if (residentDragId.current) return; handleOpen(s.id); },
                  onDragStart: function (e) {
                    residentDragId.current = s.id;
                    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', s.id); } catch (err) {}
                  },
                  onDragEnd: function () { residentDragId.current = null; setResidentDropId(null); },
                },
                  h('span', { className: 'dso-res-grip', title: '拖动排序', 'aria-hidden': 'true' }, '⋮⋮'),
                  h(Dot, { state: dotState(stx), label: statusLabel(stx) }),
                  h('span', { className: 'dso-res-name' }, shownName),
                  pinned ? h('span', { className: 'dso-res-pin', title: '已置顶', 'aria-label': '已置顶' }, h(IconPin, { size: 10 })) : null,
                  h('span', { className: 'dso-res-status' }, statusLabel(stx))
                ),
                h('button', {
                  type: 'button', className: 'dso-res-act', title: editTitle, 'aria-label': '重命名常驻 ' + shownName,
                  onClick: function (e) { e.stopPropagation(); beginEditResident(s.id); },
                }, h(IconEdit, { size: 11 })),
                h('button', {
                  type: 'button', className: 'dso-res-act', title: hideTitle, 'aria-label': '取消常驻 ' + shownName,
                  onClick: function (e) { e.stopPropagation(); hideResident(s.id); },
                }, h(IconClose, { size: 11 })),
                ),
                row.children.map(function (child) {
                  var cst = statusOf(statuses, child);
                  return h('button', {
                    key: 'res-child:' + child.id, type: 'button',
                    className: 'dso-res-row dso-res-child' + (child.id === currentId ? ' is-current' : ''),
                    title: '技术子会话「' + sessionDisplayTitle(child) + '」（创建时挂在 ' + sessionDisplayTitle(s) + ' 之下；岗位间平级）\n状态：' + statusLabel(cst),
                    'data-resident-child-session': child.id,
                    onClick: function () { handleOpen(child.id); },
                  },
                    h('span', { className: 'dso-res-branch', 'aria-hidden': 'true' }, '↳'),
                    h(Dot, { state: dotState(cst), label: statusLabel(cst) }),
                    h('span', { className: 'dso-res-name' }, sessionDisplayTitle(child)),
                    h('span', { className: 'dso-res-status' }, statusLabel(cst))
                  );
                })
              );
            })
          ));
        }
        if (view.runPinned) {
          if (runningRows.length === 0) {
            body.push(h('div', { key: 'running-empty', className: 'dso-run-empty', title: '运行置顶已开启：有会话开始运行或等待你确认时会自动出现在这里。可在上方「运行置顶」按钮关闭。' }, '运行置顶已开启 · 当前没有正在运行的会话'));
          } else {
            body.push(h('section', { key: 'running', className: 'dso-running-zone', 'aria-label': '正在运行' },
              h('div', { className: 'dso-run-head' },
                h('span', { className: 'dso-live-dot', 'aria-hidden': 'true' }),
                h('span', { className: 'dso-run-title' }, '正在运行'),
                h('span', { className: 'dso-run-count' }, String(runningRows.length)),
                h('span', { className: 'dso-run-sub' }, '置顶 · 点击直达')
              ),
              h('div', { className: 'dso-run-body', role: 'group', 'aria-label': '正在运行或等待你的会话' },
                runningRows.map(function (row) {
                  var s = row.session;
                  var ws = mapWs[s.id];
                  var stx = row.status;
                  var wsLabel = ws ? workspaceLabel(ws) : '未归组';
                  return h('button', {
                    key: 'run:' + s.id, type: 'button', className: 'dso-run-row' + (s.id === currentId ? ' is-current' : ''),
                    title: '打开「' + sessionDisplayTitle(s) + '」\n工作区：' + wsLabel + (ws && ws.path ? '（' + ws.path + '）' : '') + '\n状态：' + statusLabel(stx),
                    onClick: function () { handleOpen(s.id); },
                  },
                    h(Dot, { state: dotState(stx), label: statusLabel(stx) }),
                    h('span', { className: 'dso-run-s-main' },
                      h('span', { className: 'dso-run-s-title' }, sessionDisplayTitle(s)),
                      h('span', { className: 'dso-run-s-ws' }, wsLabel)
                    ),
                    h('span', { className: 'dso-run-s-status' }, statusLabel(stx))
                  );
                })
              )
            ));
          }
        }
        if (view.recentShown && recentRows.length > 0) {
          var recentOpen = view.recentExpanded !== false;
          body.push(h('section', { key: 'recent', className: 'dso-recent-zone', 'aria-label': '最近', 'data-section': 'recent' },
            h('button', {
              type: 'button', className: 'dso-recent-head', 'aria-expanded': recentOpen,
              title: recentOpen ? '折叠「最近」列表' : '展开「最近」列表',
              onClick: toggleRecentExpanded,
            },
              h('span', { className: 'dso-chev' + (recentOpen ? ' open' : '') }, h(IconChevron, { size: 11 })),
              h('span', { className: 'dso-recent-title' }, '最近'),
              h('span', { className: 'dso-recent-count' }, String(recentRows.length)),
              h('span', { className: 'dso-recent-sub' }, '按最近更新 · 点击直达')
            ),
            recentOpen ? h('div', { className: 'dso-recent-body', role: 'group', 'aria-label': '最近更新的会话' }, recentRows.map(function (s) {
              var ws = mapWs[s.id];
              var stx = statusOf(statuses, s);
              var wsLabel = ws ? workspaceLabel(ws) : '未归组';
              return h('button', {
                key: 'recent:' + s.id, type: 'button', className: 'dso-recent-row' + (s.id === currentId ? ' is-current' : ''),
                title: '打开「' + sessionDisplayTitle(s) + '」\n工作区：' + wsLabel + (ws && ws.path ? '（' + ws.path + '）' : '') + '\n状态：' + statusLabel(stx),
                'data-recent-session': s.id,
                onClick: function () { handleOpen(s.id); },
              },
                h(Dot, { state: dotState(stx), label: statusLabel(stx) }),
                h('span', { className: 'dso-recent-s-main' },
                  h('span', { className: 'dso-recent-s-title' }, sessionDisplayTitle(s)),
                  h('span', { className: 'dso-recent-s-ws' }, wsLabel)
                ),
                h('span', { className: 'dso-recent-time' }, formatRelative(s.updatedAt, now))
              );
            })) : null
          ));
        }
        var liftedWs = view.pinCurrent && currentWs ? currentWs : null;
        function renderWorkspace(ws) {
          return h(WorkspaceRow, {
            key: ws.workspaceId, ws: ws, label: workspaceLabel(ws),
            hint: ws.mergedCount > 1 ? '合并 ' + ws.mergedCount + ' 处路径' : (suffixes[ws.workspaceId] || ''),
            expanded: isExpanded(ws.workspaceId), isCurrent: !!(currentWs && currentWs.workspaceId === ws.workspaceId),
            currentId: currentId, list: list, statuses: statuses, now: now,
            pinnedSet: pinnedSet, archivedSet: archivedSet, useWorkspaceAccess: useWorkspaceAccess,
            onToggle: function () { toggleWorkspace(ws.workspaceId); },
            onOpen: handleOpen, onTogglePin: handleTogglePin, onNew: handleNew,
            getTriggerProps: getTriggerProps, onMenu: handleMenu,
          });
        }
        if (liftedWs) {
          body.push(h('div', { key: 'lifted', className: 'dso-zone' },
            h('div', { className: 'dso-zone-label' }, '当前置顶'),
            renderWorkspace(liftedWs)
          ));
        }
        grouped.forEach(function (domain) {
          var items = domain.items.filter(function (ws) { return !(liftedWs && ws.workspaceId === liftedWs.workspaceId); });
          if (items.length === 0) return;
          var collapsed = !!view.collapsedDomains[domain.key];
          var members = [];
          items.forEach(function (ws) {
            (ws.sessionIds || []).forEach(function (id) {
              var s = list.byId[id];
              if (s && s.origin !== 'subagent' && s.origin !== 'side' && !archivedSet.has(id)) members.push(s);
            });
          });
          var agg = aggregateStatus(members, statuses);
          body.push(h('section', { key: 'domain:' + domain.key, className: 'dso-domain', 'data-domain': domain.key },
            h('button', {
              type: 'button', className: 'dso-domain-head', 'aria-expanded': !collapsed,
              title: (collapsed ? '展开' : '折叠') + '「' + domain.label + '」分组',
              onClick: function () { toggleDomain(domain.key); },
            },
              h('span', { className: 'dso-chev' + (collapsed ? '' : ' open') }, h(IconChevron, { size: 11 })),
              h('span', { className: 'dso-domain-label' }, domain.label),
              h('span', { className: 'dso-domain-count' }, String(items.length)),
              h('span', { className: 'dso-domain-agg' }, h(AggBadges, { agg: agg }))
            ),
            collapsed ? null : h('div', { className: 'dso-domain-body' }, items.map(function (ws) { return renderWorkspace(ws); }))
          ));
        });
        if (workspaces.length === 0) {
          body.push(h('div', { key: 'empty', className: 'dso-empty' }, snap.phase === 'ready' ? '还没有工作区。用上方 ＋ 添加一个目录。' : '正在读取工作区…'));
        }
        if (archivedSessions.length > 0) {
          body.push(h('section', { key: 'archived', className: 'dso-domain dso-archived', 'data-domain': 'archived' },
            h('button', {
              type: 'button', className: 'dso-domain-head dso-archived-head', 'aria-expanded': !!view.archivedExpanded,
              title: view.archivedExpanded ? '收起已归档会话' : '查看并恢复已归档会话', onClick: toggleArchived,
            },
              h('span', { className: 'dso-chev' + (view.archivedExpanded ? ' open' : '') }, h(IconChevron, { size: 11 })),
              h('span', { className: 'dso-arch-icon' }, h(IconArchive, { size: 12 })),
              h('span', { className: 'dso-domain-label' }, '已归档'),
              h('span', { className: 'dso-domain-count' }, String(archivedSessions.length))
            ),
            view.archivedExpanded ? h('div', { className: 'dso-domain-body dso-arch-body' },
              archivedSessions.map(function (s) {
                var owner = mapWs[s.id];
                return h(ArchivedRow, {
                  key: s.id, session: s, statuses: statuses, now: now,
                  workspaceLabel: owner ? workspaceLabel(owner) : '未归组', onRestore: handleRestore,
                });
              })
            ) : null
          ));
        }
        if (workspaces.length > 0) {
          body.push(h('div', { key: 'note', className: 'dso-footer-note' }, '分组按目录路径自动归类（只读，不写回会话数据）'));
        }
      }

      return h('div', { className: 'dso-root', 'data-dsh-sidebar-organizer': '' },
        h(CurrentCard, {
          current: currentSummary, ws: currentWs, status: currentStatus, pinned: currentPinned,
          onOpen: function () { if (currentId) handleOpen(currentId); },
          onTogglePin: handleTogglePin,
        }),
        h('div', { className: 'dso-toolbar' },
          h('span', { className: 'dso-toolbar-title' }, '工作区'),
          h('div', { className: 'dso-toolbar-actions' },
            h('button', {
              type: 'button', className: 'dso-toggle' + (view.recentShown ? ' is-on' : ''), 'aria-pressed': !!view.recentShown,
              title: view.recentShown ? '最近：已开启。点击隐藏按最近更新时间排列的会话区。' : '最近：已关闭。点击后按最近更新时间集中列出会话，方便直达。',
              onClick: toggleRecentShown,
            }, '最近'),
            h('button', {
              type: 'button', className: 'dso-toggle' + (view.runPinned ? ' is-on' : ''), 'aria-pressed': !!view.runPinned,
              title: view.runPinned ? '运行置顶：已开启。正在运行、等待你确认或回答的会话会集中列在工作区列表最上方。点击关闭。' : '运行置顶：已关闭。点击后把正在运行或等待你的会话集中列在最上方，方便直达。',
              onClick: toggleRunPinned,
            }, '运行置顶'),
            h('button', {
              type: 'button', className: 'dso-toggle' + (view.pinCurrent ? ' is-on' : ''), 'aria-pressed': !!view.pinCurrent,
              title: view.pinCurrent ? '当前工作置顶：已开启。点击后当前工作区不再单独提到最上方。' : '当前工作置顶：已关闭。点击后把当前会话所属工作区提到最上方。',
              onClick: togglePinCurrent,
            }, '当前置顶'),
            h('button', {
              type: 'button', className: 'dso-iconbtn' + (searchOpen ? ' is-active' : ''), title: searchOpen ? '收起搜索' : '搜索会话（标题与内容）', 'aria-label': '搜索会话', 'aria-expanded': searchOpen,
              onClick: function () {
                if (searchOpen && trimmedQuery === '') { setSearchOpen(false); return; }
                setSearchOpen(!searchOpen);
              },
            }, searchOpen ? h(IconClose, { size: 13 }) : h(IconSearch, { size: 14 }))
          )
        ),
        searchOpen || trimmedQuery !== ''
          ? h('div', { className: 'dso-searchbar' },
            h(IconSearch, { size: 13 }),
            h('input', {
              ref: searchInput, className: 'dso-search-input', type: 'text', value: query, spellCheck: false, autoComplete: 'off',
              placeholder: '搜索会话标题或内容…', 'aria-label': '搜索会话标题或内容',
              onChange: function (e) { setQuery(e.target.value); },
              onKeyDown: function (e) {
                if (e.key === 'Escape') { setQuery(''); setSearchOpen(false); }
              },
            }),
            query !== '' ? h('button', {
              type: 'button', className: 'dso-iconbtn dso-search-clear', title: '清空搜索', 'aria-label': '清空搜索',
              onClick: function () { setQuery(''); if (searchInput.current) searchInput.current.focus(); },
            }, h(IconClose, { size: 12 })) : null
          )
          : null,
        h('div', { className: 'dso-scroll', role: 'tree', 'aria-label': '工作区与会话' }, body),
        toast ? h('div', { className: 'dso-toast dso-toast--' + toast.tone, role: 'status', 'aria-live': 'polite' }, toast.text) : null,
        wsActionRequest && typeof renameWorkspace === 'function' && typeof deleteWorkspace === 'function' && typeof settleWorkspaceAction === 'function'
          ? h(WorkspaceActionDialogs, {
              key: String(wsActionRequest.action) + '/' + String(wsActionRequest.workspaceId),
              request: wsActionRequest, workspaces: workspaces,
              renameWorkspace: renameWorkspace, deleteWorkspace: deleteWorkspace,
              settleWorkspaceAction: settleWorkspaceAction,
            })
          : null
      );
    }

    /* ------------------------------------------------------------------ *
     * Styles (theme tokens with neutral fallbacks for light/dark)
     * ------------------------------------------------------------------ */
    var CSS = [
      '.dso-root{--dso-brand:var(--dsw-alias-brand-primary,#4d9fff);--dso-warn:var(--dsw-alias-state-warn-primary,#d29922);--dso-ok:var(--dsw-alias-state-success-primary,#3fb950);--dso-err:var(--dsw-alias-state-error-primary,#f85149);--dso-idle:var(--dsw-alias-state-idle-primary,#8b949e);--dso-fg:var(--dsw-alias-label-primary,#e6e8ee);--dso-fg2:var(--dsw-alias-label-secondary,#a9adb8);--dso-fg3:var(--dsw-alias-label-tertiary,#8a8f9c);--dso-line:var(--dsw-alias-border-l1,rgba(128,128,128,.22));--dso-fill:var(--dsw-specific-sidebar-fill,#17181c);position:relative;display:flex;flex-direction:column;flex:none;min-height:0;max-height:100cqh;gap:6px;color:var(--dso-fg);font-size:13px;line-height:18px;}',
      '.dso-root *,.dso-rail *{box-sizing:border-box;}',
      '.dso-root button{font-family:inherit;}',
      '.dso-root button:focus-visible,.dso-rail button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dso-brand));outline-offset:-2px;}',
      '.dso-rail{display:flex;flex-direction:column;align-items:center;gap:8px;padding-top:8px;}',
      '.dso-rail-btn{width:36px;height:36px;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:10px;background:transparent;color:var(--dsw-alias-label-secondary,#a9adb8);cursor:pointer;}',
      '.dso-rail-btn:hover{background:color-mix(in srgb,currentColor 12%,transparent);color:var(--dsw-alias-label-primary,#e6e8ee);}',
      /* current work card */
      // Compact card: set explicit line-heights for every row. The card is
      // shorter than the shipped sidebar's inline box, so without this the
      // glyphs inherit a larger line box and clip vertically ("当前工作" and
      // the session row looked cut in half).
      '.dso-current{position:relative;flex:none;display:flex;flex-direction:column;gap:5px;min-height:0;height:auto;margin-top:2px;padding:10px 11px 9px 12px;border-radius:var(--dsw-radius-lg,12px);border:1px solid color-mix(in srgb,var(--dso-brand) 26%,var(--dso-line));background-color:var(--dso-fill);background-image:linear-gradient(140deg,color-mix(in srgb,var(--dso-brand) 15%,transparent),transparent 62%);overflow:hidden;line-height:1.4;}',
      '.dso-current *{min-height:0;}',
      '.dso-current::before{content:"";position:absolute;left:0;top:10px;bottom:10px;width:2px;border-radius:2px;background:linear-gradient(var(--dso-brand),color-mix(in srgb,var(--dso-brand) 25%,transparent));}',
      '.dso-current-head{display:flex;align-items:center;justify-content:space-between;gap:6px;height:24px;flex:none;overflow:visible;}',
      '.dso-current-kicker{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:600;line-height:18px;letter-spacing:.06em;color:color-mix(in srgb,var(--dso-brand) 74%,var(--dso-fg2));white-space:nowrap;}',
      '.dso-current-mark{width:5px;height:5px;border-radius:50%;background:var(--dso-brand);box-shadow:0 0 0 3px color-mix(in srgb,var(--dso-brand) 22%,transparent);}',
      '.dso-pinbtn,.dso-toggle{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 9px;border-radius:12px;border:1px solid var(--dso-line);background:transparent;color:var(--dso-fg2);font-size:11.5px;line-height:16px;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,border-color .12s ease,color .12s ease;}',
      '.dso-pinbtn svg{flex:none;display:block;}',
      '.dso-toggle{height:23px;padding:0 8px;font-size:11px;}',
      '.dso-current .dso-pinbtn{height:24px;flex:none;}',
      '.dso-pinbtn:hover,.dso-toggle:hover{background:color-mix(in srgb,currentColor 10%,transparent);color:var(--dso-fg);}',
      '.dso-pinbtn.is-on,.dso-toggle.is-on{border-color:color-mix(in srgb,var(--dso-brand) 46%,transparent);background:color-mix(in srgb,var(--dso-brand) 16%,transparent);color:color-mix(in srgb,var(--dso-brand) 80%,var(--dso-fg));}',
      '.dso-toggle::before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.4;flex:none;}',
      '.dso-toggle.is-on::before{opacity:1;background:var(--dso-brand);}',
      '.dso-current-ws{display:flex;align-items:center;gap:6px;min-width:0;flex:none;min-height:22px;overflow:visible;}',
      '.dso-current-wsname{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14.5px;font-weight:600;line-height:22px;letter-spacing:.01em;padding-bottom:1px;color:var(--dso-fg);}',
      '.dso-current-wsname.is-muted{font-weight:500;color:var(--dso-fg2);font-size:13.5px;}',
      '.dso-chip{flex:none;display:inline-flex;align-items:center;height:19px;padding:0 7px;border-radius:10px;background:color-mix(in srgb,var(--dso-brand) 13%,transparent);color:color-mix(in srgb,var(--dso-brand) 72%,var(--dso-fg));font-size:11px;line-height:19px;letter-spacing:.02em;white-space:nowrap;}',
      '.dso-current-session{display:flex;align-items:center;gap:6px;width:calc(100% + 8px);margin:0 -4px;padding:5px 4px;border:none;border-radius:6px;background:transparent;color:inherit;text-align:left;cursor:pointer;min-width:0;flex:none;min-height:28px;}',
      '.dso-current-session:hover{background:color-mix(in srgb,var(--dso-fg) 9%,transparent);}',
      '.dso-current-session .dso-dot{flex:none;display:block;}',
      '.dso-current-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px;color:var(--dso-fg);}',
      '.dso-current-status{flex:none;font-size:11.5px;line-height:18px;color:var(--dso-fg2);white-space:nowrap;}',
      '.dso-current-session>svg{flex:none;display:block;color:var(--dso-fg3);}',
      '.dso-current-empty{font-size:12px;line-height:18px;color:var(--dso-fg2);}',
      '.dso-current-path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:17px;color:var(--dso-fg3);}',
      /* toolbar */
      '.dso-toolbar{display:flex;align-items:center;gap:4px;height:32px;padding:0 2px 0 10px;flex:none;overflow:visible;}',
      '.dso-toolbar-title{flex:none;font-size:11.5px;line-height:18px;font-weight:600;letter-spacing:.06em;color:var(--dso-fg3);white-space:nowrap;}',
      '.dso-toolbar-actions{margin-left:auto;display:inline-flex;align-items:center;gap:4px;}',
      '.dso-iconbtn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dso-fg3);cursor:pointer;}',
      '.dso-iconbtn:hover,.dso-iconbtn.is-active{background:color-mix(in srgb,var(--dso-fg) 11%,transparent);color:var(--dso-fg);}',
      '.dso-searchbar{flex:none;display:flex;align-items:center;gap:6px;height:32px;padding:0 6px 0 9px;margin:0 1px 2px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dso-line);background:color-mix(in srgb,var(--dso-fg) 6%,transparent);color:var(--dso-fg3);}',
      '.dso-searchbar:focus-within{border-color:color-mix(in srgb,var(--dso-brand) 55%,var(--dso-line));background:color-mix(in srgb,var(--dso-fg) 8%,transparent);}',
      '.dso-search-input{flex:1;min-width:0;height:30px;border:none;outline:none;background:transparent;color:var(--dso-fg);font-size:12.5px;font-family:inherit;}',
      '.dso-search-input::placeholder{color:var(--dso-fg3);}',
      /* scroll region */
      '.dso-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:2px;padding:0 1px 6px 0;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dso-fg3) 40%,transparent) transparent;}',
      '.dso-scroll::-webkit-scrollbar{width:6px;height:6px;}',
      '.dso-scroll::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dso-fg3) 38%,transparent);border-radius:3px;}',
      '.dso-scroll::-webkit-scrollbar-track{background:transparent;}',
      '.dso-zone{display:flex;flex-direction:column;gap:1px;padding-bottom:4px;margin-bottom:2px;border-bottom:1px dashed color-mix(in srgb,var(--dso-brand) 26%,transparent);}',
      '.dso-zone-label{padding:1px 10px 2px;font-size:10.5px;font-weight:600;letter-spacing:.1em;color:color-mix(in srgb,var(--dso-brand) 66%,var(--dso-fg3));}',
      /* domains */
      '.dso-domain{display:flex;flex-direction:column;gap:1px;}',
      '.dso-domain-head{display:flex;align-items:center;gap:5px;width:100%;height:28px;padding:0 8px 0 6px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dso-fg2);font-size:11.5px;font-weight:600;letter-spacing:.04em;text-align:left;cursor:pointer;}',
      '.dso-domain-head:hover{background:color-mix(in srgb,var(--dso-fg) 7%,transparent);color:var(--dso-fg);}',
      '.dso-domain-label{flex:none;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dso-domain-count{flex:none;min-width:16px;padding:0 5px;height:16px;line-height:16px;text-align:center;border-radius:8px;background:color-mix(in srgb,var(--dso-fg) 9%,transparent);color:var(--dso-fg3);font-size:10.5px;font-weight:500;font-variant-numeric:tabular-nums;}',
      '.dso-domain-agg{margin-left:auto;display:inline-flex;align-items:center;gap:3px;}',
      '.dso-domain-body{display:flex;flex-direction:column;gap:1px;}',
      '.dso-archived{margin-top:4px;padding-top:4px;border-top:1px solid color-mix(in srgb,var(--dso-line) 65%,transparent);}',
      '.dso-archived-head{color:var(--dso-fg3);}',
      '.dso-arch-icon{display:inline-flex;align-items:center;}',
      '.dso-arch-body{gap:2px;}',
      /* chevron & badges */
      '.dso-chev{display:inline-flex;align-items:center;justify-content:center;flex:none;width:14px;height:16px;color:var(--dso-fg3);transition:transform .15s ease;}',
      '.dso-chev.open{transform:rotate(90deg);}',
      '.dso-badge{display:inline-flex;align-items:center;gap:3px;flex:none;height:17px;padding:0 5px;border-radius:9px;font-size:10.5px;line-height:17px;font-weight:500;font-variant-numeric:tabular-nums;background:color-mix(in srgb,var(--dso-fg) 8%,transparent);color:var(--dso-fg2);}',
      '.dso-badge--warning{background:color-mix(in srgb,var(--dso-warn) 17%,transparent);color:var(--dso-warn);}',
      '.dso-badge--ongoing{background:color-mix(in srgb,var(--dso-brand) 15%,transparent);color:color-mix(in srgb,var(--dso-brand) 82%,var(--dso-fg));}',
      '.dso-badge--done{background:color-mix(in srgb,var(--dso-ok) 16%,transparent);color:var(--dso-ok);}',
      '.dso-badge--error{background:color-mix(in srgb,var(--dso-err) 16%,transparent);color:var(--dso-err);}',
      '.dso-dot{display:inline-block;flex:none;width:7px;height:7px;border-radius:50%;background:var(--dso-idle);}',
      '.dso-dot--idle{background:var(--dso-idle);opacity:.55;}',
      '.dso-dot--done{background:var(--dso-ok);}',
      '.dso-dot--warning{background:var(--dso-warn);box-shadow:0 0 0 2px color-mix(in srgb,var(--dso-warn) 24%,transparent);}',
      '.dso-dot--error{background:var(--dso-err);}',
      '.dso-dot--ongoing{width:9px;height:9px;background:transparent;border:1.5px solid color-mix(in srgb,var(--dso-fg3) 42%,transparent);border-top-color:var(--dso-brand);animation:dso-spin .9s linear infinite;}',
      '.dso-badge .dso-dot{width:5px;height:5px;box-shadow:none;}',
      '.dso-badge .dso-dot--ongoing{width:8px;height:8px;border-width:1.3px;}',
      '@keyframes dso-spin{to{transform:rotate(360deg);}}',
      '@media (prefers-reduced-motion:reduce){.dso-dot--ongoing{animation-duration:2.4s;}.dso-chev{transition:none;}}',
      /* workspace rows */
      '.dso-ws{display:flex;flex-direction:column;min-width:0;}',
      '.dso-ws-head{display:flex;align-items:center;gap:2px;height:30px;padding:0 2px 0 0;border-radius:var(--dsw-radius-md,8px);min-width:0;}',
      '.dso-ws-head:hover{background:color-mix(in srgb,var(--dso-fg) 6%,transparent);}',
      '.dso-ws.is-current>.dso-ws-head{background:color-mix(in srgb,var(--dso-brand) 7%,transparent);}',
      '.dso-ws.is-current>.dso-ws-head:hover{background:color-mix(in srgb,var(--dso-brand) 12%,transparent);}',
      '.dso-ws-toggle{flex:1;min-width:0;display:flex;align-items:center;gap:4px;height:30px;padding:0 2px 0 4px;border:none;border-radius:6px;background:transparent;color:var(--dso-fg);font-family:inherit;font-size:13.5px;line-height:20px;text-align:left;cursor:pointer;}',
      '.dso-folder{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;color:var(--dso-fg2);}',
      '.dso-folder.is-current{color:var(--dso-brand);}',
      '.dso-ws-text{flex:1;min-width:0;display:flex;align-items:baseline;gap:5px;overflow:hidden;}',
      '.dso-ws-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dso-ws.is-current>.dso-ws-head .dso-ws-name{font-weight:600;}',
      '.dso-ws.is-merged>.dso-ws-head .dso-ws-hint{color:color-mix(in srgb,var(--dso-brand) 62%,var(--dso-fg3));}',
      '.dso-ws-hint{flex:none;max-width:52%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;line-height:15px;color:var(--dso-fg3);direction:rtl;text-align:left;unicode-bidi:plaintext;}',
      '.dso-ws-meta{flex:none;display:inline-flex;align-items:center;gap:3px;}',
      '.dso-count{flex:none;min-width:14px;text-align:right;font-size:10.5px;line-height:16px;color:var(--dso-fg3);font-variant-numeric:tabular-nums;padding:0 1px;}',
      '.dso-ws-add{opacity:0;pointer-events:none;transition:opacity .1s ease;}',
      '.dso-ws-head:hover .dso-ws-add,.dso-ws-head:focus-within .dso-ws-add{opacity:1;pointer-events:auto;}',
      '.dso-ws-body{display:flex;flex-direction:column;gap:1px;margin-top:1px;}',
      '.dso-ws-empty{padding:3px 10px 6px 34px;font-size:11.5px;color:var(--dso-fg3);}',
      /* session rows */
      '.dso-session{position:relative;display:flex;align-items:center;gap:6px;height:30px;padding:0 8px 0 27px;border-radius:var(--dsw-radius-md,8px);cursor:pointer;min-width:0;color:var(--dso-fg);}',
      '.dso-session:hover{background:color-mix(in srgb,var(--dso-fg) 7%,transparent);}',
      '.dso-session.is-selected{background:color-mix(in srgb,var(--dso-brand) 15%,transparent);}',
      '.dso-session.is-selected:hover{background:color-mix(in srgb,var(--dso-brand) 19%,transparent);}',
      '.dso-session-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px;padding-right:38px;color:var(--dso-fg);}',
      '.dso-session.is-pinned>.dso-session-title{font-weight:500;}',
      '.dso-session-time{flex:none;font-size:10.5px;line-height:16px;color:var(--dso-fg3);font-variant-numeric:tabular-nums;white-space:nowrap;}',
      '.dso-session:hover .dso-session-time,.dso-session:focus-within .dso-session-time{visibility:hidden;}',
      '.dso-session-actions{position:absolute;right:4px;top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;gap:1px;opacity:0;pointer-events:none;transition:opacity .1s ease;}',
      '.dso-session:hover .dso-session-actions,.dso-session:focus-within .dso-session-actions{opacity:1;pointer-events:auto;}',
      '.dso-row-act{width:23px;height:23px;color:var(--dso-fg2);}',
      '.dso-row-act:hover{color:var(--dso-fg);}',
      '.dso-pinmark{flex:none;display:inline-flex;align-items:center;color:color-mix(in srgb,var(--dso-brand) 72%,var(--dso-fg3));}',
      '.dso-session:hover .dso-pinmark{visibility:hidden;}',
      /* archived rows */
      '.dso-arch-row{display:flex;align-items:center;gap:6px;min-height:38px;padding:3px 4px 3px 9px;border-radius:var(--dsw-radius-md,8px);color:var(--dso-fg3);min-width:0;}',
      '.dso-arch-row:hover{background:color-mix(in srgb,var(--dso-fg) 6%,transparent);}',
      '.dso-arch-row>svg{flex:none;opacity:.8;}',
      '.dso-arch-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:0;}',
      '.dso-arch-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;line-height:17px;color:var(--dso-fg2);}',
      '.dso-arch-sub{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;line-height:14px;color:var(--dso-fg3);}',
      '.dso-restore{flex:none;height:23px;padding:0 8px;border-radius:11px;border:1px solid color-mix(in srgb,var(--dso-brand) 38%,transparent);background:color-mix(in srgb,var(--dso-brand) 12%,transparent);color:color-mix(in srgb,var(--dso-brand) 82%,var(--dso-fg));font-size:11px;line-height:21px;cursor:pointer;}',
      '.dso-restore:hover{background:color-mix(in srgb,var(--dso-brand) 22%,transparent);}',
      /* search results */
      '.dso-search-head{flex:none;padding:2px 8px 4px;font-size:10.5px;font-weight:600;letter-spacing:.05em;color:var(--dso-fg3);}',
      '.dso-searchlist{display:flex;flex-direction:column;gap:1px;min-width:0;}',
      '.dso-result{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border-radius:var(--dsw-radius-md,8px);cursor:pointer;min-width:0;}',
      '.dso-result:hover{background:color-mix(in srgb,var(--dso-fg) 7%,transparent);}',
      '.dso-result-main{display:flex;align-items:center;gap:6px;min-width:0;}',
      '.dso-result-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:19px;}',
      '.dso-result-meta{flex:none;font-size:10.5px;color:var(--dso-fg3);}',
      '.dso-result-sub{padding-left:13px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dso-result-ws{font-size:10.5px;line-height:15px;color:var(--dso-fg3);}',
      '.dso-result-snippet{padding-left:13px;font-size:11.5px;line-height:17px;color:var(--dso-fg2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;}',
      '.dso-tag{flex:none;display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:8px;font-size:10px;line-height:16px;}',
      '.dso-tag--archived{background:color-mix(in srgb,var(--dso-fg) 10%,transparent);color:var(--dso-fg2);}',
      '.dso-search-note{padding:6px 10px;font-size:11px;line-height:16px;color:var(--dso-fg3);}',
      '.dso-empty{padding:16px 10px;text-align:center;font-size:12.5px;line-height:19px;color:var(--dso-fg3);}',
      '.dso-footer-note{padding:6px 10px 8px;font-size:10px;line-height:15px;color:var(--dso-fg3);opacity:.78;}',
      /* resident coordination block: top-level 常驻·… sessions and their nested teammates */
      '.dso-res-zone{display:flex;flex-direction:column;gap:2px;margin:0 0 4px;padding:5px 5px 5px;border-radius:var(--dsw-radius-md,8px);border:1px solid color-mix(in srgb,var(--dso-brand) 22%,var(--dso-line));background:linear-gradient(180deg,color-mix(in srgb,var(--dso-brand) 7%,transparent),transparent);}',
      '.dso-res-head{display:flex;align-items:center;gap:5px;height:20px;padding:0 4px 1px;font-size:10.5px;line-height:16px;font-weight:600;letter-spacing:.06em;color:color-mix(in srgb,var(--dso-brand) 74%,var(--dso-fg2));}',
      '.dso-res-count{flex:none;min-width:16px;padding:0 5px;height:16px;line-height:16px;text-align:center;border-radius:8px;background:color-mix(in srgb,var(--dso-brand) 17%,transparent);color:color-mix(in srgb,var(--dso-brand) 84%,var(--dso-fg));font-size:10px;font-weight:600;}',
      '.dso-res-sub{margin-left:auto;font-size:10px;line-height:15px;font-weight:500;letter-spacing:.02em;color:var(--dso-fg3);}',
      '.dso-res-group{display:flex;flex-direction:column;gap:1px;min-width:0;}',
      '.dso-res-row{display:flex;align-items:center;gap:6px;width:100%;min-width:0;height:28px;padding:0 6px;border:none;border-radius:6px;background:transparent;color:var(--dso-fg);font-family:inherit;font-size:12.5px;line-height:18px;text-align:left;cursor:pointer;}',
      '.dso-res-row:hover{background:color-mix(in srgb,var(--dso-fg) 8%,transparent);}',
      '.dso-res-row.is-current{background:color-mix(in srgb,var(--dso-brand) 13%,transparent);}',
      '.dso-res-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;}',
      '.dso-res-pin{flex:none;display:inline-flex;align-items:center;color:color-mix(in srgb,var(--dso-brand) 72%,var(--dso-fg3));}',
      '.dso-res-status{flex:none;font-size:10.5px;line-height:15px;color:var(--dso-fg2);white-space:nowrap;}',
      '.dso-res-child{height:26px;padding-left:26px;font-size:12px;color:var(--dso-fg2);}',
      '.dso-res-branch{flex:none;width:10px;font-size:11px;line-height:15px;color:var(--dso-fg3);}',
      '.dso-res-child .dso-res-name{font-weight:400;}',
      '.dso-res-title-btn{display:inline-flex;align-items:center;gap:4px;height:18px;padding:0 4px;margin-left:-4px;border:none;border-radius:4px;background:transparent;color:inherit;font:inherit;letter-spacing:inherit;cursor:text;}',
      '.dso-res-title-btn:hover{background:color-mix(in srgb,var(--dso-brand) 14%,transparent);}',
      '.dso-res-title-btn svg{opacity:.55;}',
      '.dso-res-title-btn:hover svg{opacity:1;}',
      '.dso-res-head-edit{display:inline-flex;align-items:center;min-width:0;}',
      '.dso-res-label-input{width:96px;height:20px;padding:0 5px;border:1px solid color-mix(in srgb,var(--dso-brand) 55%,var(--dso-line));border-radius:4px;background:var(--dsw-alias-bg-overlay,var(--dso-bg));color:var(--dso-fg);font-family:inherit;font-size:10.5px;line-height:16px;font-weight:600;letter-spacing:.04em;outline:none;}',
      '.dso-res-grip{flex:none;display:inline-flex;align-items:center;justify-content:center;width:10px;margin-left:-4px;font-size:10px;line-height:10px;letter-spacing:-2px;color:var(--dso-fg3);opacity:.38;cursor:grab;user-select:none;}',
      '.dso-res-row:hover .dso-res-grip{opacity:.9;}',
      '.dso-res-group.is-drop{background:color-mix(in srgb,var(--dso-brand) 13%,transparent);border-radius:6px;}',
      '.dso-res-row[draggable="true"]{cursor:pointer;}',
      '.dso-res-row[draggable="true"]:active{cursor:grabbing;}',
      '.dso-res-row:has(.dso-dot--warning) .dso-res-status{color:var(--dso-warn);font-weight:500;}',
      '.dso-res-line{display:flex;align-items:center;gap:1px;min-width:0;}',
      '.dso-res-line>.dso-res-row{flex:1 1 auto;width:auto;min-width:0;}',
      '.dso-res-act{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:24px;padding:0;border:none;border-radius:5px;background:transparent;color:var(--dso-fg3);cursor:pointer;opacity:.72;}',
      '.dso-res-act:hover,.dso-res-line:focus-within .dso-res-act{opacity:1;background:color-mix(in srgb,var(--dso-fg) 10%,transparent);color:var(--dso-fg);}',
      '.dso-res-act[aria-label^="取消常驻"]:hover{color:var(--dso-err);}',
      '.dso-res-edit-row{display:flex;align-items:center;gap:6px;flex:1 1 auto;min-width:0;height:28px;padding:0 6px;border-radius:6px;background:color-mix(in srgb,var(--dso-brand) 9%,transparent);}',
      '.dso-res-name-input{flex:1 1 auto;min-width:0;width:100%;height:22px;padding:0 5px;border:1px solid color-mix(in srgb,var(--dso-brand) 60%,var(--dso-line));border-radius:4px;background:var(--dsw-alias-bg-overlay,var(--dso-bg));color:var(--dso-fg);font-family:inherit;font-size:12.5px;line-height:18px;font-weight:500;outline:none;}',
      /* Aliases keep the same upright face as original names; no italics. */
      '.dso-res-add-btn{flex:none;display:inline-flex;align-items:center;gap:2px;height:18px;padding:0 5px;margin-left:auto;border:1px dashed color-mix(in srgb,var(--dso-brand) 42%,var(--dso-line));border-radius:9px;background:transparent;color:color-mix(in srgb,var(--dso-brand) 67%,var(--dso-fg2));font-family:inherit;font-size:10px;line-height:15px;font-weight:600;letter-spacing:0;cursor:pointer;white-space:nowrap;}',
      '.dso-res-add-btn:hover,.dso-res-add-btn.is-open{background:color-mix(in srgb,var(--dso-brand) 14%,transparent);color:var(--dso-fg);}',
      '.dso-res-head:has(.dso-res-add-btn) .dso-res-sub{margin-left:0;}',
      '.dso-res-picker{display:flex;flex-direction:column;gap:3px;margin:2px 0 3px;padding:4px;border-radius:6px;border:1px solid color-mix(in srgb,var(--dso-brand) 30%,var(--dso-line));background:color-mix(in srgb,var(--dso-fg) 4%,transparent);}',
      '.dso-res-picker-head{display:flex;align-items:center;gap:3px;min-width:0;}',
      '.dso-res-picker-search{flex:1 1 auto;min-width:0;height:24px;padding:0 6px;border:1px solid var(--dso-line);border-radius:5px;background:var(--dsw-alias-bg-overlay,var(--dso-bg));color:var(--dso-fg);font-family:inherit;font-size:11.5px;line-height:16px;outline:none;}',
      '.dso-res-picker-search:focus{border-color:color-mix(in srgb,var(--dso-brand) 60%,var(--dso-line));}',
      '.dso-res-picker-list{display:flex;flex-direction:column;gap:1px;max-height:228px;overflow-y:auto;overscroll-behavior:contain;}',
      '.dso-res-picker-item{display:flex;align-items:center;gap:6px;width:100%;min-width:0;height:26px;padding:0 6px;border:none;border-radius:5px;background:transparent;color:var(--dso-fg);font-family:inherit;font-size:12px;line-height:17px;text-align:left;cursor:pointer;}',
      '.dso-res-picker-item:hover,.dso-res-picker-item:focus-visible{background:color-mix(in srgb,var(--dso-brand) 14%,transparent);}',
      '.dso-res-picker-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dso-res-picker-ws{flex:none;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;line-height:15px;color:var(--dso-fg3);}',
      '.dso-res-picker-empty{padding:5px 6px;font-size:11px;line-height:16px;color:var(--dso-fg3);}',
      /* running-pinned block (auto-appears while any session runs or awaits the user) */
      '.dso-running-zone{display:flex;flex-direction:column;gap:1px;margin:0 0 3px;padding:5px 5px 4px;border-radius:var(--dsw-radius-md,8px);border:1px solid color-mix(in srgb,var(--dso-brand) 26%,var(--dso-line));background:linear-gradient(180deg,color-mix(in srgb,var(--dso-brand) 10%,transparent),transparent);}',
      '.dso-run-head{display:flex;align-items:center;gap:5px;height:20px;padding:0 4px 2px;font-size:10.5px;font-weight:600;letter-spacing:.08em;color:color-mix(in srgb,var(--dso-brand) 74%,var(--dso-fg2));}',
      '.dso-live-dot{flex:none;width:5px;height:5px;border-radius:50%;background:var(--dso-brand);box-shadow:0 0 0 3px color-mix(in srgb,var(--dso-brand) 22%,transparent);animation:dso-pulse 1.8s ease-in-out infinite;}',
      '@keyframes dso-pulse{0%,100%{opacity:1;}50%{opacity:.45;}}',
      '.dso-run-count{flex:none;min-width:16px;padding:0 5px;height:16px;line-height:16px;text-align:center;border-radius:8px;background:color-mix(in srgb,var(--dso-brand) 17%,transparent);color:color-mix(in srgb,var(--dso-brand) 84%,var(--dso-fg));font-size:10.5px;font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:0;}',
      '.dso-run-sub{margin-left:auto;font-size:10px;font-weight:500;letter-spacing:.03em;color:var(--dso-fg3);}',
      '.dso-run-body{display:flex;flex-direction:column;gap:1px;}',
      '.dso-run-row{display:flex;align-items:center;gap:6px;width:100%;min-width:0;height:28px;padding:0 5px;border:none;border-radius:6px;background:transparent;color:var(--dso-fg);font-family:inherit;font-size:12.5px;line-height:18px;text-align:left;cursor:pointer;transition:background-color .1s ease;}',
      '.dso-run-row:hover{background:color-mix(in srgb,var(--dso-fg) 9%,transparent);}',
      '.dso-run-row.is-current{background:color-mix(in srgb,var(--dso-brand) 13%,transparent);}',
      '.dso-run-row .dso-dot--ongoing{width:8px;height:8px;}',
      '.dso-run-s-main{flex:1;min-width:0;display:flex;align-items:baseline;gap:6px;overflow:hidden;}',
      '.dso-run-s-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;}',
      '.dso-run-s-ws{flex:none;max-width:44%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;line-height:15px;color:var(--dso-fg3);}',
      '.dso-run-s-status{flex:none;font-size:10.5px;line-height:15px;color:var(--dso-fg2);white-space:nowrap;}',
      '.dso-run-row:has(.dso-dot--warning) .dso-run-s-status{color:var(--dso-warn);font-weight:500;}',
      '.dso-run-empty{flex:none;display:flex;align-items:center;gap:6px;height:22px;padding:0 10px;margin:0 1px 1px;border-radius:6px;background:color-mix(in srgb,var(--dso-fg) 4%,transparent);font-size:10.5px;line-height:15px;color:var(--dso-fg3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dso-run-empty::before{content:"";flex:none;width:5px;height:5px;border-radius:50%;background:var(--dso-fg3);opacity:.55;}',
      '@media (prefers-reduced-motion:reduce){.dso-live-dot{animation:none;}}',
      /* recent block: cross-workspace recently updated sessions, in the spirit of Codex's sidebar Recents */
      '.dso-recent-zone{display:flex;flex-direction:column;gap:1px;margin:0 0 3px;padding:4px 5px 3px;border-radius:var(--dsw-radius-md,8px);border:1px solid color-mix(in srgb,var(--dso-line) 85%,transparent);background:color-mix(in srgb,var(--dso-fg) 3%,transparent);}',
      '.dso-recent-head{display:flex;align-items:center;gap:5px;width:100%;height:22px;padding:0 3px;border:none;border-radius:5px;background:transparent;color:var(--dso-fg2);font-family:inherit;font-size:10.5px;line-height:16px;font-weight:600;letter-spacing:.06em;text-align:left;cursor:pointer;}',
      '.dso-recent-head:hover{background:color-mix(in srgb,var(--dso-fg) 7%,transparent);color:var(--dso-fg);}',
      '.dso-recent-title{flex:none;color:var(--dso-fg2);}',
      '.dso-recent-count{flex:none;min-width:16px;padding:0 5px;height:16px;line-height:16px;text-align:center;border-radius:8px;background:color-mix(in srgb,var(--dso-fg) 9%,transparent);color:var(--dso-fg3);font-size:10px;font-weight:500;letter-spacing:0;font-variant-numeric:tabular-nums;}',
      '.dso-recent-sub{margin-left:auto;font-size:10px;line-height:15px;font-weight:400;letter-spacing:.02em;color:var(--dso-fg3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.dso-recent-body{display:flex;flex-direction:column;gap:1px;margin-top:1px;}',
      '.dso-recent-row{display:flex;align-items:center;gap:6px;width:100%;min-width:0;height:28px;padding:0 5px;border:none;border-radius:6px;background:transparent;color:var(--dso-fg);font-family:inherit;font-size:12.5px;line-height:18px;text-align:left;cursor:pointer;transition:background-color .1s ease;}',
      '.dso-recent-row:hover{background:color-mix(in srgb,var(--dso-fg) 9%,transparent);}',
      '.dso-recent-row.is-current{background:color-mix(in srgb,var(--dso-brand) 13%,transparent);}',
      '.dso-recent-s-main{flex:1;min-width:0;display:flex;align-items:baseline;gap:6px;overflow:hidden;}',
      '.dso-recent-s-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;}',
      '.dso-recent-s-ws{flex:none;max-width:44%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;line-height:15px;color:var(--dso-fg3);}',
      '.dso-recent-time{flex:none;font-size:10.5px;line-height:15px;color:var(--dso-fg3);white-space:nowrap;font-variant-numeric:tabular-nums;}',
      /* toast */
      '.dso-toast{position:absolute;left:6px;right:6px;bottom:6px;z-index:8;padding:7px 10px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dso-line);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1,#2a2d35));color:var(--dso-fg);font-size:12px;line-height:18px;box-shadow:0 6px 20px rgba(0,0,0,.28);pointer-events:none;}',
      '.dso-toast--error{border-color:color-mix(in srgb,var(--dso-err) 55%,var(--dso-line));}',
      '.dso-toast--warning{border-color:color-mix(in srgb,var(--dso-warn) 55%,var(--dso-line));}',
      '.dso-toast--success{border-color:color-mix(in srgb,var(--dso-ok) 50%,var(--dso-line));}',
      /* workspace rename / delete dialogs (we shadow the slot that used to render them) */
      '.dso-dlg-overlay{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);}',
      '.dso-dlg{width:min(420px,calc(100vw - 32px));max-width:100%;padding:16px 16px 14px;border-radius:var(--dsw-radius-lg,12px);border:1px solid var(--dso-line);background:var(--dsw-alias-bg-overlay,#262a33);color:var(--dso-fg);box-shadow:0 12px 40px rgba(0,0,0,.45);display:flex;flex-direction:column;gap:10px;font-family:inherit;}',
      '.dso-dlg-title{font-size:14px;line-height:20px;font-weight:600;color:var(--dso-fg);}',
      '.dso-dlg-desc{margin:0;font-size:12.5px;line-height:19px;color:var(--dso-fg2);word-break:break-word;}',
      '.dso-dlg-input{width:100%;box-sizing:border-box;height:34px;padding:0 10px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dso-line);background:color-mix(in srgb,var(--dso-fg) 6%,transparent);color:var(--dso-fg);font-size:13px;font-family:inherit;outline:none;}',
      '.dso-dlg-input:focus{border-color:color-mix(in srgb,var(--dso-brand) 60%,var(--dso-line));}',
      '.dso-dlg-error{font-size:12px;line-height:18px;color:var(--dso-err);word-break:break-word;}',
      '.dso-dlg-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:2px;}',
      '.dso-dlg-btn{height:31px;padding:0 12px;border-radius:8px;border:1px solid var(--dso-line);background:transparent;color:var(--dso-fg);font-size:12.5px;line-height:18px;cursor:pointer;font-family:inherit;}',
      '.dso-dlg-btn:hover{background:color-mix(in srgb,var(--dso-fg) 9%,transparent);}',
      '.dso-dlg-btn:disabled{opacity:.45;cursor:default;}',
      '.dso-dlg-btn--primary{border-color:color-mix(in srgb,var(--dso-brand) 55%,var(--dso-line));background:color-mix(in srgb,var(--dso-brand) 80%,#1e5fb8);color:#fff;}',
      '.dso-dlg-btn--danger{border-color:color-mix(in srgb,var(--dso-err) 55%,var(--dso-line));color:var(--dso-err);}',
    ].join('\n');

    /* ------------------------------------------------------------------ *
     * Cordis entry
     * ------------------------------------------------------------------ */
    var inject = ['slots', 'workspaces', 'sessions', 'uiWorkspace', 'contextMenus'];

    function apply(ctx) {
      ctx.effect(function () {
        if (typeof document === 'undefined') return function () {};
        var style = document.createElement('style');
        style.setAttribute('data-dsh-sidebar-organizer', '');
        style.textContent = CSS;
        document.head.appendChild(style);
        return function () { if (style.parentNode) style.parentNode.removeChild(style); };
      }, 'dsh-sidebar-organizer: styles');

      // The official ui-workspace entry (WorkspaceBrowser) owns the workspace
      // rename/delete request store and the callbacks that settle it. Our entry
      // shadows that slot, so the renderer never runs the official inject for us;
      // read the official entry's inject face and re-expose what the dialogs need.
      // (The store is a plain snapshot store: getSnapshot / subscribe / set.)
      // Resolve fresh every time: hot reload can replace the official entry.
      function resolveOfficialWorkspaceFace() {
        try {
          var entries = ctx.slots.entries('sidebar.workspaces') || [];
          for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            if (!entry || entry.component === Organizer || typeof entry.inject !== 'function') continue;
            try {
              var face = entry.inject();
              if (face && face.hooks && face.hooks.workspaceActionRequest && typeof face.renameWorkspace === 'function' && typeof face.deleteWorkspace === 'function') return face;
            } catch (err) {}
          }
        } catch (err) {}
        return null;
      }
      function workspaceActionProxy() {
        return {
          getSnapshot: function () {
            var face = resolveOfficialWorkspaceFace();
            return face ? face.hooks.workspaceActionRequest.getSnapshot() : null;
          },
          subscribe: function (listener) {
            var face = resolveOfficialWorkspaceFace();
            if (face) return face.hooks.workspaceActionRequest.subscribe(listener);
            // Official entry not registered yet: attach once the slot changes.
            var off = function () {};
            var done = false;
            var retry = function () {
              if (done) return;
              var found = resolveOfficialWorkspaceFace();
              if (!found) return;
              done = true;
              try { off(); } catch (e) {}
              found.hooks.workspaceActionRequest.subscribe(listener);
              listener();
            };
            try { off = ctx.slots.subscribe('sidebar.workspaces', retry); } catch (e) {}
            return function () { done = true; try { off(); } catch (e) {} };
          },
        };
      }
      var dsoWorkspaceActionProxy = workspaceActionProxy();

      ctx.slots.inject('sidebar.workspaces', function () {
        return ctx.slots.register({
          name: 'sidebar.workspaces',
          priority: -1,
          inject: function () {
            return {
              hooks: { workspaceActionRequest: dsoWorkspaceActionProxy },
              dsoRenameWorkspace: function (workspaceId, title) {
                var face = resolveOfficialWorkspaceFace();
                if (face) return face.renameWorkspace(workspaceId, title);
                return ctx.workspaces.rename(workspaceId, title);
              },
              dsoDeleteWorkspace: function (workspaceId) {
                var face = resolveOfficialWorkspaceFace();
                if (face) return face.deleteWorkspace(workspaceId);
                return ctx.workspaces.delete(workspaceId);
              },
              dsoSettleWorkspaceAction: function () {
                var face = resolveOfficialWorkspaceFace();
                if (face) face.settleWorkspaceAction();
              },
              dsoOpen: function (sessionId) { ctx.uiWorkspace.openSession(sessionId); },
              dsoStart: function (workspaceId) { ctx.uiWorkspace.startSession(workspaceId); },
              dsoPin: function (sessionId) { return ctx.uiWorkspace.pinSession(sessionId); },
              dsoUnpin: function (sessionId) { return ctx.uiWorkspace.unpinSession(sessionId); },
              dsoUnarchive: function (sessionId) { return ctx.uiWorkspace.unarchiveSession(sessionId); },
              dsoOpenMenu: function (target, point) { ctx.contextMenus.open(target, point); },
              dsoSearchSessions: function (query, signal) {
                try {
                  return Promise.resolve(ctx.sessions.search(query, signal)).then(function (result) {
                    if (!result || !result.ok) return { items: [], hasMore: false };
                    return { items: result.value.items || [], hasMore: !!result.value.hasMore };
                  });
                } catch (e) {
                  return Promise.resolve({ items: [], hasMore: false });
                }
              },
            };
          },
        }, Organizer);
      });
    }

    var api = { inject: inject, apply: apply };
    api._internals = {
      classifyWorkspace: classifyWorkspace,
      orderedDomains: orderedDomains,
      distinguishingSuffixes: distinguishingSuffixes,
      statusOf: statusOf,
      dotState: dotState,
      aggregateStatus: aggregateStatus,
      visibleMembers: visibleMembers,
      findCurrentRowSessionId: findCurrentRowSessionId,
      formatRelative: formatRelative,
      sanitizeViewState: sanitizeViewState,
      workspaceLabel: workspaceLabel,
      sessionDisplayTitle: sessionDisplayTitle,
      topLevelSessionId: topLevelSessionId,
      collectRunningRows: collectRunningRows,
      mergeWorkspaces: mergeWorkspaces,
      workspaceTooltip: workspaceTooltip,
      WORKSPACE_MERGES: WORKSPACE_MERGES,
    };
    return api;
  },
});
