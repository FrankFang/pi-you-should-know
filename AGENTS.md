# Development workflow

- **Develop on the `dev` branch.** `main` is what colleagues' installs track (`pi install git:...` without a ref follows `main` and auto-updates on every pi start/reload) — keep it always installable.
- Merge `dev` → `main` only when the state is verified (tsc clean, card renders, buttons work).

## Release checklist

When cutting a release:

1. Merge `dev` into `main`.
2. Bump `version` in `package.json`, commit `chore: version X.Y.Z`.
3. `git tag -a vX.Y.Z -m "vX.Y.Z: <summary>"` and push `main` + tag.
4. Tags stay as rollback anchors (`@vX.Y.Z` pins a frozen install); README install prompts stay unpinned so users track `main`.

## Docs

- `README.md` is English (default), `README.zh-CN.md` is the Chinese mirror — **keep them in sync** (install prompts, command tables, env vars, privacy notes). They link to each other at the top.
- Install instructions are written as a prompt users paste into pi so the agent runs the commands, not as manual steps.
