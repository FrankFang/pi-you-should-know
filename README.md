# pi-you-should-know

A side observer extension for [pi](https://pi.dev). Every few turns it asks a model, in the background, whether there is **one thing** about the current session you should know but probably don't (a silent tradeoff, an unverified result, a risky change, a key concept) and shows it as a card above the editor. Most of the time it stays silent.

Inspired by the "You should know" plugin in Claude Code; this is an independent implementation.

## Install

```bash
pi install git:github.com/FrankFang/pi-you-should-know
```

Or copy `extensions/you-should-know.ts` to `~/.pi/agent/extensions/`.

## Commands

| Command | What it does |
| --- | --- |
| `/ysk` | Check now |
| `/ysk simpler` / `/ysk more` | Re-explain the current card in simpler words / more detail |
| `/ysk known` | "I already know this": hide it and never suggest the topic again |
| `/ysk dismiss` | Hide the current card |
| `/ysk on` / `/ysk off` | Enable / disable automatic checks |
| `/ysk status` | Show current settings |

Cards clear themselves after you send 2 more messages, and are also kept in the transcript.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `PI_YSK_MODEL` | current model | Observer model as `provider/modelId` (a fast, cheap model works well) |
| `PI_YSK_EVERY` | `5` | Check once at least N turns have passed since the last check |
| `PI_YSK_DEBUG` | off | Notify on every check |

Known topics and the on/off state are stored in `~/.pi/agent/you-should-know.json`.

Each check sends the session transcript (up to ~80k chars) to the observer model, so it costs extra tokens.

## License

MIT
