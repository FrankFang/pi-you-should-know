# ysk-harness: runtime test for the you-should-know extension

Drives the real extension through a fake pi + fake TUI context and renders the
card the way the terminal would, then asserts what it does: `01 more` expands the
note in place with no model call and no `ctx.ui.custom()` (the editor must never
be replaced), the expanded row is the ratings row, Esc/Backspace fold the note
back but never steal Esc from a running agent, a note that lands while expanded
is parked and shown after, a rating is recorded, and `chat` quotes the version on
screen with terminal escapes sanitised.

## Run it

```powershell
pwsh test/run.ps1
```

`run.ps1` does three things:

1. **Bundles** `extensions/you-should-know.ts` → `test/ext.mjs` with esbuild,
   keeping `@earendil-works/*` external.
2. **Resolves the external imports** by junctioning `test/node_modules` at the
   newest pi install's `node_modules`
   (`%USERPROFILE%\.pi\agent\install\releases\<ver>\node_modules`). A junction is
   needed because Node's ESM resolver does not honour `NODE_PATH`. Recreate it
   whenever the repo moves machines or pi updates its install layout.
3. **Runs** `node test/ysk-harness.mjs`. The harness sets
   `PI_CODING_AGENT_DIR=test/agent/` so the extension's persistent store lands
   in the repo's throwaway dir, never in the real `~/.pi/agent/you-should-know.json`.
   `run.ps1` wipes that dir first: `seen`/`known` entries persist between runs
   and a stale entry would silently suppress the scripted notes.

Expected: `36/36 passed`. All artifacts (`test/ext.mjs`, `test/node_modules`,
`test/agent/`) are git-ignored.
