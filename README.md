# pi-you-should-know

A side observer for [pi](https://github.com/earendil-works/pi). Every few turns it asks a model, in the background, whether there is **one thing about this session you probably do not understand** — and shows it as a bordered card floating above the editor:

```
┌──────────────────────────────────────────────────────────┐
│  💡 You should know: silent fallback behavior            │
│  The agent retried with a different model after the      │
│  first one timed out, so the diff you are reviewing was  │
│  produced by a weaker model than you expect...           │
│  /ysk simpler · /ysk more · /ysk known · /ysk dismiss    │
└──────────────────────────────────────────────────────────┘
```

An independent reimplementation of the idea behind Claude Code's "You should know" plugin. The observer never talks to the agent and never blocks it — checks run fire-and-forget once the agent settles.

## What it flags

The observer is prompted to surface exactly one thing, or stay silent:

- a decision or tradeoff the agent made silently that you may not agree with
- a result that is probably wrong, incomplete, or unverified although presented as done
- a risk the change introduces (data loss, security, breaking behaviour, cost)
- a concept the whole session depends on that you seem not to understand

It will not pick trivia, style nits, generic best practice, or things you clearly already know. Most checks end in silence — that's by design.

## Install

```bash
pi install git:github.com/FrankFang/pi-you-should-know
```

Or try it once without installing:

```bash
pi -e git:github.com/FrankFang/pi-you-should-know
```

Or drop `extensions/you-should-know.ts` into `~/.pi/agent/extensions/`.

## Commands

| Command | Effect |
|---|---|
| `/ysk` | check now |
| `/ysk simpler` | re-explain the current card in simpler words |
| `/ysk more` | re-explain with more detail and next steps |
| `/ysk known` | "I already know this" — hide it and never suggest the topic again |
| `/ysk dismiss` | hide the current card |
| `/ysk on` / `/ysk off` | enable / disable automatic checks |
| `/ysk status` | show settings (enabled state, interval, model, known-topic count) |

## Configuration

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PI_YSK_MODEL` | current model | `provider/modelId` for the observer — point it at a cheap/fast model if you like |
| `PI_YSK_EVERY` | `5` | automatic check once at least N turns have passed since the last check |
| `PI_YSK_DEBUG` | off | `1` to get a notification about every check |

The enabled flag and the list of topics you marked as known persist in `~/.pi/agent/you-should-know.json` (capped at 200 topics). Set `PI_YSK_CHILD` to any value in child/sub-agent sessions to suppress checks there.

## Design notes

- **Single display**: the card appears exactly once, as a widget floating above the editor — not duplicated into the scrollable transcript.
- **Character border**: the card is framed on all four sides with box-drawing characters (`┌ ─ │ └`), colored with your theme's accent color.
- **Non-blocking**: the model call is fire-and-forget after the agent settles; it never delays your next prompt. The in-flight check is aborted on session shutdown.
- **Transcript-aware**: the observer reads the current session branch (tool results truncated), asks for JSON, and stays silent unless it can ground the observation in the transcript.

## License

MIT
