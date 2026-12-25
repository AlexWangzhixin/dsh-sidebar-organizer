# dsh-sidebar-organizer

**A rebuilt sidebar for the DeepSeek Harness desktop Web GUI.**  
当前工作卡、运行/待审批状态、最近会话、自定义常驻行（别名、排序、添加/取消）、归档区，都放回左侧一列。

> Community plugin. Not affiliated with or endorsed by DeepSeek. MIT-licensed.  
> Tested only on DSH **0.3.0-rc.5** (Windows). Other versions: see [Version support](#version-support).

| Before you read on |
|---|
| **What it changes**: the sidebar's `sidebar.workspaces` slot only. It reads DSH's session/workspace snapshots and calls the official UI actions (open, pin, archive/restore…). |
| **What it does not touch**: session logs, conversation content, `workspace.json`, roster or host configuration. View preferences live in `localStorage` under `dsh-sidebar-organizer:v1`. |
| **Status**: 1.0.0, single-author alpha-tested. Expect issues on stock DSH versions you do not match; report with your DSH version. |

## Features (in the current 1.0.0 code)

- **当前工作 card**: the session currently open, with workspace and status; one-click pin/unpin, plus a one-line path.
- **工作区列表**: grouped under one neutral "全部工作区" header in the public build, with per-workspace session counts and status dots, expand/collapse, inline "new session" and the official session menu (rename / branch / archive / copy ID…).
- **运行置顶**: a block that surfaces sessions that are running, waiting for your approval/answer, or have unread results. Toggleable.
- **最近**: up to 8 recent non-archived top-level sessions, across all workspaces. Toggleable and collapsible.
- **常驻**: your hand-picked shortcut rows. Add any ordinary top-level session from the "+ 添加常驻" picker (search by title, workspace or path), rename each row's **display alias** without changing the real title, drag to reorder, or × to take a row out of this block only. Right-click a workspace row to rename/delete a workspace via the official dialogs. You can also rename the block header itself.
- **已归档**: expand archived sessions and restore them in place.
- **搜索会话**: searches session titles and content through the official session search; results open the session.
- Full keyboard/assistive labels on the action buttons (`aria-label`, `title`). Native DSH theme tokens for light/dark.

## Install

Requirements: a running **DSH desktop** profile (the profile is managed by the app; do not edit `workspace.json`). The plugin has **no build step and no npm dependencies at runtime**; the client factory only uses the `react` provided by DSH's browser module table.

### A. Local directory (recommended for now; no GitHub/npm needed)

1. Clone or download this repository into a folder you own, e.g. `D:\plugins\dsh-sidebar-organizer`. Keep `package.json`, `cordis.patch.yml`, `icon.svg`, `locale/` and `lib/` together.
2. In DSH open **插件 / Plugins → 添加插件 (Add plugin)** and choose that local directory (or install the bundle directory through the same mechanism your DSH version exposes). This is what the installed DSH docs call a local bundle install: DSH adds the package to the current profile and loads its `cordis.patch.yml`.
3. If the row is not live immediately, toggle it in the plugin list or reload the window. Do not copy `lib/client.js` into DSH's `app.asar` or into another profile by hand.

> DSH is moving fast. If your DSH refuses the package with `incompatible-version`, see below; do not force version exemptions unless you accept the breakage risk.

### B. Tarball / GitHub Release (planned for the first tagged release)

Each tag will publish a `.tgz` built from this tree (no private files; see `files` in `package.json`) and release notes stating the DSH version it was verified on. Install that tarball through **Plugins → Add plugin** (local package). If no tarball is attached yet, use A.

### C. npm (not yet published)

Reserve `dsh-sidebar-organizer` on npm only once a release is stable; until then, do not rely on `npm install dsh-sidebar-organizer`. A published release will stay optional and additive.

### Uninstall / rollback

Remove or disable the plugin in DSH's plugin manager, then reload/restart DSH as it asks. Your session data is untouched. To clear its view preferences, delete the single key `dsh-sidebar-organizer:v1` from the WebView's `localStorage` (or let a newer version reset the listed fields); this only resets sidebar layout, aliases, pinned rows and toggles, never conversations.

## First run

1. Open any session; the sidebar should show the **当前工作** card and your workspaces under **全部工作区**.
2. The public build does **not** auto-enrol any title. Use **+ 添加常驻** to add whichever sessions you want kept at hand. Rows beginning with `常驻·` are the only ones auto-matched (legacy compatibility).
3. Try a small reversible flow before trusting it with a big workspace set: add a row → rename its alias → clear it (returns the original title) → drag it → × it out → add it back. Order is restored because taking a row out does not erase its saved position.
4. Optional: hide blocks you do not use with the **最近**, **运行置顶**, **当前置顶** toggles.

Drag sorting is mouse-oriented and has no keyboard reorder yet. A row's × only removes it from the 常驻 block; it does not archive or delete the session. Clearing an alias never renames the real conversation. Removing a row also drops its alias, so re-adding restores the original title but not a custom alias.

## Version support

- Public `package.json` declares `"engines": { "dsh": "^0.3.0-rc.5" }` — the version this build was actually inspected against. DSH prereleases take part in matching; edit the range only when you have tested another version.
- The code reaches into DSH's sidebar slot (`sidebar.workspaces`), browser module loader and the official `ui-workspace` services. DSH may change those between releases without notice; treat each DSH upgrade as needing a re-check (see `ROADMAP.md`).
- The private author's daily setup is not the same as the public build: the public tree removes personal grouping rules, personal path merges and the hardcoded resident-title list. If you need custom grouping, see ROADMAP (planned, not in 1.0.0).

## Development & tests

No runtime dependencies; `tests/` uses only Node's built-in `vm` and `assert` (Node ≥ 18; developed on Node 24).

```powershell
# from the plugin root
node --check lib/client.js
npm test          # offline: loads the real lib/client.js in a Node VM with fake React hooks,
                  # in-memory localStorage and fake session snapshots — no browser, no real profile data
```

`tests/smoke.cjs` is deliberately small: it checks that zero-resident state renders without crashing and keeps the "add" entry, that generic titles aren't auto-enrolled while the legacy `常驻·` prefix is, that the picker filters, aliases set/clear without touching real titles, and that state stays on the 12 original keys in one `localStorage` entry. It is a **layout/logic** smoke test; it does not render pixels or click a real browser. It embeds a tiny fake React hooks runtime, a fake session/workspace snapshot and in-memory `localStorage`; no DSH process is started and no real profile data is read.

Bug reports: include DSH version, Windows/macOS, what you clicked, and the browser console error from DSH's Web GUI. Do not paste API keys, tokens or private conversation text into issues.

## Privacy & data

- Only DSH session and workspace metadata already present in the GUI is read (titles, ids, paths, status, timestamps, workspace registration). Session contents are never copied out by this plugin.
- The only write is to your own `localStorage` key `dsh-sidebar-organizer:v1` (sidebar layout, block labels, aliases, hidden/added ids, ordering). No network requests, telemetry, analytics or remote code loading. No server-side component (`lib/index.js` is an empty host shim).
- The path shown in tooltips comes from DSH's workspace registry; that is local UI text, not sent anywhere.
- The public repository intentionally contains no user paths, no personal grouping rules, no resident title lists and no screenshots from the author's real workspace.

## License

[MIT](./LICENSE) © 2026 Alex Wang. Third-party names (DeepSeek, DSH) belong to their owners; this is an independent community plugin.
