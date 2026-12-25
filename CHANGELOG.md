# Changelog

## 1.0.0 — 2026-12-25 (first public release)

First open-source version of the rebuilt DSH desktop sidebar.

### Added
- **当前工作** card: current session with workspace, status, pin toggle and shortened path.
- **工作区列表**: sessions grouped per workspace with counts, status dots and expand/collapse; inline new-session button; official session menu on every row.
- **运行置顶** block: sessions that are running, waiting for approval/answer, or have unread results (toggleable).
- **最近** block: up to 8 recently active top-level sessions across workspaces (toggleable, collapsible).
- **常驻** block: hand-picked shortcut rows for any ordinary top-level session. Add them from a searchable picker (title, workspace, path); rename each row's display alias without touching the real session title; drag to reorder; remove a row with × (it stays in its workspace and 最近); rename the block label. Legacy `常驻·…` titles are still recognised.
- **已归档**: expand archived sessions and restore them in place.
- **搜索会话**: title/content search via DSH's session search, results open the session.
- Workspace rename/delete dialogs drawn by the plugin while the official workspace browser is shadowed.

### Fixed before this release (development history)
- Zero resident rows (all removed, clean install or all archived) previously crashed the whole sidebar (`residentHidden is not defined`); the block now always renders its header and the 添加常驻 entry.
- Cancelling a resident added through the picker left it visible; cancelling now also clears its `residentAdded` entry and its alias while keeping its saved `residentOrder` slot.
- Alias rows no longer use italics.

### Notes
- Public build removes the author's personal grouping rules, path merge list and hard-coded resident title list; `RESIDENT_TITLES` is empty. Everything is view-only on top of DSH's snapshots; the single persisted key is `localStorage['dsh-sidebar-organizer:v1']`.
- Tested against DSH 0.3.0-rc.5 APIs on Windows. `engines.dsh` is `^0.3.0-rc.5`.
- Automated coverage is an offline Node VM smoke test (`npm test`, 6 cases); real browser rendering, keyboard/drag interaction and cold-start persistence were not part of the automated suite in this release.
