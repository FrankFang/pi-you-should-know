# pi-you-should-know

[简体中文](README.zh-CN.md)

A side observer for [pi](https://github.com/earendil-works/pi). Every few turns it asks a model, in the background, whether there is **one thing about this session you probably do not understand** — and shows it as a bordered card floating above the editor:

```
┌──────────────────────────────────────────────────────────┐
│  💡 Heads up: silent fallback to a weaker model          │
│  The agent retried with a different model after the      │
│  first one timed out, so the diff you are reviewing was  │
│  produced by a weaker model than you expect...           │
│  1 simpler  2 more  3 chat  4 known  5 dismiss · /ysk    │
└──────────────────────────────────────────────────────────┘
```

In fullscreen TUI mode the bottom row is clickable: hover highlights a button, left-click runs it (`chat` pastes the card into the editor as a quote). While the input editor is **empty**, pressing `1`–`5` picks an action (the digit is consumed before it can land in your text; typing is never affected). While `simpler`/`more` are rewriting, the row shows a spinning `re-explaining…` indicator and ignores clicks. Keyboard users can run the same actions via `/ysk` — and in regular (non-fullscreen) mode the commands are the only way, since the terminal owns the mouse.

An independent reimplementation of the idea behind Claude Code's "You should know" plugin. The observer never talks to the agent and never blocks it — checks run fire-and-forget once the agent settles.

## What it flags

The observer is prompted to surface exactly one thing, or stay silent. Every note carries one of two tags, because the two kinds are judged differently:

- **Heads up** — about what happened in this session: a decision the agent made quietly, a result that may be wrong or unverified although it was presented as finished, a number that will mislead you. The cost lands soon.
- **You should know** — about how the thing you are working on actually works: a system, a design, an edge case that changes what you should do next. The cost is slower.

To clear the bar a note needs a concrete consequence in your terms (money, an hour of work, a wrong number you would have shipped, a decision you are in the middle of); it has to still make sense a week from now with this conversation forgotten, using the real names — never "the first option" or "as we discussed"; and it has to be something the agent is not already about to say itself. Trivia, style nits, generic best practice, and anything you already explained are all rejected. Most checks end in silence — that's by design.

## Install

Requires pi **1.7.0 or newer** (the card's mouse support uses `MouseRegion`, `setEditorText`, and widget `dispose()`, all verified against 1.7.0/1.8.0).

Don't run anything yourself — **paste this prompt into pi** and let the agent install it for you:

```
Install the pi package at git:github.com/FrankFang/pi-you-should-know with
`pi install git:github.com/FrankFang/pi-you-should-know`, then reload if
needed and confirm it shows up via `pi list`.
```

No ref means the install tracks `main` — pi re-fetches and resets the checkout on every start and `/reload`, so you get updates automatically. Pin a tag (`@v0.0.3`) if you want a frozen version instead.

The agent will run the install command, reload, and confirm it is installed.

**Privacy note:** the observer receives your **entire session transcript** — code, tool output, and whatever else scrolled by — so choose an observer model whose provider you already trust with session content. The default (your session model) keeps everything on one provider; pointing `PI_YSK_MODEL` at a *different* provider sends the transcript to that provider too.

<details>
<summary>Or install manually</summary>

```bash
pi install git:github.com/FrankFang/pi-you-should-know          # install, tracks main (auto-updates)
pi install git:github.com/FrankFang/pi-you-should-know@v0.0.3   # or pin to a tag
pi -e git:github.com/FrankFang/pi-you-should-know               # try once without installing
```

Or drop `extensions/you-should-know.ts` into `~/.pi/agent/extensions/`.

Manage it afterwards with the usual package commands: `pi list` shows installed packages, `pi update` re-fetches the git source, `pi remove git:github.com/FrankFang/pi-you-should-know` uninstalls.

</details>

## Commands

| Command | Effect |
|---|---|
| `/ysk` | check now |
| `/ysk simpler` | re-explain the current card in simpler words |
| `/ysk less` | cut it down to one line: what it is, one consequence, one choice |
| `/ysk more` | re-explain with more detail and next steps |
| `/ysk chat` | discuss the current card — hides it and pastes it into the input editor as a quote so you can add your question and send |
| `/ysk known` | "I already know this" — hide it and never suggest the topic again |
| `/ysk dismiss` | hide the current card |
| `/ysk on` / `/ysk off` | enable / disable automatic checks |
| `/ysk status` | show settings (enabled state, interval, model, known-topic count) |

## Configuration

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PI_YSK_MODEL` | current model | `provider/modelId` for the observer. **Prefer the same provider as your session model** — the observer sees the full transcript. The default (current model) is already safe; to save cost pick a cheaper model on the *same* provider |
| `PI_YSK_EVERY` | `5` | automatic check once at least N turns have passed since the last check |
| `PI_YSK_DEBUG` | off | `1` to get a notification about every check |

The enabled flag and the list of topics you marked as known persist in `~/.pi/agent/you-should-know.json` (capped at 200 topics). Set `PI_YSK_CHILD` to any value in child/sub-agent sessions to suppress checks there.

## Design notes

- **Two tags, one bar**: `Heads up` (something in this session, its cost lands soon) and `You should know` (how the thing works, its cost lands later) are judged separately, so a note never ends up in the middle of both and matters in neither. The prompt also carries worked GOOD/BAD examples, word caps per rewrite style, and a ban on names that will not mean anything a week later.
- **Single display**: the card appears exactly once, as a widget floating above the editor — not duplicated into the scrollable transcript.
- **Clickable**: the action row is a mouse region with per-button hit-testing and hover highlight (`selectedBg`), implemented on top of pi-tui's mouse dispatch; every button maps 1:1 to a `/ysk` subcommand so the keyboard path never diverges.
- **Number-key shortcuts**: `1`–`5` trigger the buttons via `ctx.ui.onTerminalInput` — intercepted before the editor and only when the editor is empty, so typing digits in a prompt is untouched.
- **Character border**: the card is framed on all four sides with box-drawing characters (`┌ ─ │ └`), colored with your theme's accent color.
- **Non-blocking**: the model call is fire-and-forget after the agent settles; it never delays your next prompt. The in-flight check is aborted on session shutdown.
- **Transcript-aware**: the observer reads the current session branch (tool results truncated), asks for JSON, and stays silent unless it can ground the observation in the transcript.

## Development

Work happens on the **`dev` branch** — `main` is what installs without a ref track (pi auto-updates on every start/`/reload`), so keep it always installable. Merge `dev` → `main` only after verifying the build, then bump `version`, tag `vX.Y.Z`, and push. Full checklist lives in `AGENTS.md` (pi auto-loads it as a project context file).

## License

MIT
