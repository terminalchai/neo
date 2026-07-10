# Spike: SharedWorker sharing constraints inside Electron (#14786)

Empirical verification for the Electron shell architecture ADR (#14786, epic #13377): under which
origin classes and window-creation paths do two Electron-hosted pages reach **one** SharedWorker
instance — the load-bearing prerequisite for Neo's one-heap multi-window architecture (ADR 0020 §3).

**This branch never merges.** It exists so any maintainer can reproduce the constraint set the ADR
asserts. Run: `npm install && npm start` (all windows are `show: false` — nothing appears on screen;
results print to stdout).

## Method

`worker.js` counts `onconnect` events per instance and echoes the count to each connecting page.
Two pages reporting `{1, 2}` reached the SAME instance (**SHARED**); `{1, 1}` means each got its own
(**ISOLATED**). Pages report via a `contextBridge` preload; `window.open()` popups (which carry no
preload) relay through their same-origin opener. SharedWorker identity is `(origin, URL)`, so each
phase uses a phase-scoped worker URL — no cross-phase bleed. All windows use Electron's default
secure flags: `contextIsolation: true`, sandbox on, `nodeIntegration: false`.

## Results — Electron v43.1.0 (Node v22 class runtime), macOS (darwin 25.5.0), 2026-07-10

| Phase | Origin | Window pair | Verdict |
|---|---|---|---|
| `file2win` | `file://` | two `BrowserWindow`s | **ISOLATED** (1, 1) |
| `filepopup` | `file://` | `BrowserWindow` + `window.open()` popup | **ISOLATED** (1, 1) |
| `app2win` | `app://` (privileged standard scheme) | two `BrowserWindow`s | **SHARED** (1, 2) |
| `apppopup` | `app://` | `BrowserWindow` + `window.open()` popup | **SHARED** (1, 2) |
| `http2win` | `http://127.0.0.1` | two `BrowserWindow`s | **SHARED** (1, 2) |
| `httppopup` | `http://127.0.0.1` | `BrowserWindow` + `window.open()` popup | **SHARED** (1, 2) |
| `partition` | `file://`, window B on `persist:other` | two `BrowserWindow`s, different partitions | **no cross-partition join** (control) |

Raw output: `SPIKE_RESULTS_JSON` block printed by `npm start`.

## The findings the ADR binds

1. **`file://` loading breaks the shared heap.** File pages are opaque origins in Chromium: every
   window gets a private SharedWorker instance — silently. A naively packaged Electron app that
   `loadFile()`s the harness would boot, render, and have NO cross-window shared state. This is the
   single most load-bearing packaging constraint.
2. **A real origin restores sharing.** Both a custom privileged standard scheme
   (`protocol.registerSchemesAsPrivileged([{scheme, privileges: {standard: true, secure: true}}])`
   + `protocol.handle`) and localhost HTTP share correctly.
3. **The Neo popup pattern works under real origins.** `window.open()` from a renderer — the
   `Neo.manager.Window` multi-window pattern — joins the same heap when allowed via
   `setWindowOpenHandler({action: 'allow'})`, with the popup materialized as an Electron-managed
   `BrowserWindow`. The opener relationship (and same-origin `window.opener` access) survives.
4. **Default secure flags cost nothing.** Sharing works with `contextIsolation: true` + sandbox on;
   the security posture question is decoupled from worker topology.
5. **Sharing is partition-scoped.** All harness windows must live in ONE session partition.

## Electron-runner gotcha (recorded for the next spike author)

Electron's default `window-all-closed` behavior quits the app the first time a test phase destroys
its windows — a multi-phase harness must subscribe `app.on('window-all-closed', () => {})` to stay
alive, or every phase after the first silently never runs (exit code 0, no output).
