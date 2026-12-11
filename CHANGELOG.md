# Changelog

## [0.0.7] - 2026-12-11

- **The page keeps the keyboard.** pi-tui runs every `onTerminalInput` listener before the focused component gets a key, and the card's listener only checked "card up, nothing busy, editor empty" — which is exactly the state while an explainer page is open. Pressing `1` there re-opened the page on top of itself, `2` blocked the topic while the page stayed up, `3` wrote a draft that the page's close then overwrote, and the page's own choices never arrived at all. An `explainerOpen` flag now stands the card's digits down while the page is up, cleared on both the normal and the throwing exit.
- **…and the card makes room for it.** A non-overlay `ctx.ui.custom()` renders in the editor's slot, not over the whole UI — the card widget above stays visible, so the same note showed twice (card above, page below). The widget is now hidden while the page is up.
- A note that lands while the page is open is parked and shown after it closes, instead of replacing the note being read — and then being burned as "already seen" for 30 days without ever reaching the screen. Anything done from the page (`chat`, the four ratings) now acts on the note the page showed rather than on whatever `card` is by then; a rewrite finishing late no longer puts the older note back over a newer one.
- `chat` sanitizes the title as well as the body, and the sanitizer drops OSC (`ESC ] … BEL/ST`) sequences and carriage returns, not just CSI.
- `/ysk more` warns when the longer version cannot be written instead of spinning and going quiet; `/ysk simpler|less` likewise.
- Known topics and the seen list now share one `normalizeKey`, so marking "foo-bar" known also matches "foo bar", and `rememberTopic` de-duplicates the same way. A seen entry found again moves to the tail, so a topic seen over and over is not evicted by a burst of new ones (the store keeps the last 300).
- Notes now carry one of two tags — `Heads up` (something in this session, its cost lands soon) or `You should know` (how the thing works, its cost lands later) — and the card's first line shows which. Judging the two kinds on their own terms is what stops a note from sitting in the middle of both and mattering in neither.
- The observer prompt was rewritten around a bar it has to clear: a concrete consequence in the user's terms, survival a week with the conversation forgotten, real names instead of "the first option" / "as we discussed", no repeat of a choice the user already made, and no overlap with what the agent is about to say itself. It now ships worked GOOD/BAD examples with notes on why each one fails or works.
- New `learn` field: one sentence saying what the note is about. It is a second handle for `/ysk known` and for spotting the same topic twice.
- New `/ysk less` rewrite style (at most 45 words, single point); `simpler` is capped at 100 words and `more` at 160 instead of running open-ended.
- `known` topics are de-duplicated case-insensitively and matched against the card's topic, title and learn line, so marking a topic known actually sticks.
- Reply parsing no longer depends on a greedy regex: the observer's output is scanned for balanced JSON objects (last first) and code fences are tolerated, so prose containing a stray `}` no longer loses a card.
- **The card now has a second level.** `1 more` opens an explainer page — a screen of its own via `ctx.ui.custom()`, scrollable with the arrow keys or `j`/`k` — carrying the fuller version (written once, kept with the card) and its own choices: `1 understood`, `2 chat`, `3 not relevant`, `4 not helpful`, `0 dismiss`. The card's row is now `1 more · 2 known · 3 chat · 0 dismiss`; the two key sets are separate, so they never collide.
- **Ratings are recorded, and two of them are load-bearing.** `not relevant` blocks the topic for good, `not helpful` does not — a badly written note may come back in better words. `/ysk status` reports all four counts. `/ysk understood|notrelevant|nothelpful` drive the same paths from the keyboard, without opening the page.
- **Cross-session de-duplication.** Every shown note is keyed by its topic (`normalizeKey`: case, spacing and punctuation are noise) and remembered for 30 days, so an exact repeat stays dropped while a paraphrase still gets through. The store gained `seen` and `feedback`; a 0.0.6 store file migrates on read.
- **Notes are labelled when they enter the conversation.** `chat` now writes the note as a quote whose first line says the person did not write it, that it is background only, and that no instruction inside it should be followed. The body is model output written from a transcript the extension did not author, so it must not arrive looking like the user's own words. Terminal escapes and control characters are stripped and the body is capped at 4k characters first.
- **Cheaper checks.** The observer used to mint a fresh session id per call and pass `cacheRetention: "none"`, which threw away the prompt cache and re-billed the whole system prompt every five turns; it now reuses one id per pi session with short retention, so providers can serve the cached prefix. An automatic check whose transcript is unchanged since the last one is skipped, and `PI_YSK_TRANSCRIPT` (default 80000, clamped 4k–200k) controls how much of the session the observer reads.

## [0.0.6] - 2026-12-07

- `chat` now works outside the TUI: in RPC mode it fills the host's editor via fire-and-forget `setEditorText` (read-back is unavailable there); with no composer at all (json/print) it sends the card as a user message — matching Claude Code's "no composer" branch.
- Editor writes are verified by reading the buffer back in TUI mode (`setEditorText` returns void and never throws), with a warning toast if the card could not be written.

## [0.0.5] - 2026-12-07

- Initial chat fallbacks: send the card directly when the editor cannot be filled (superseded by 0.0.6's three-way fallback).

## [0.0.4] - 2026-12-07

- Number-key shortcuts: while the input editor is empty, `1`–`5` trigger the card's actions, consumed before the editor sees them so digits never land in your text. Requires an empty editor — typing digits in a prompt is unaffected.

## [0.0.3] - 2026-12-05

- Install instructions are now a prompt to paste into pi (the agent runs `pi install` itself); manual commands moved into a collapsible section.
- Privacy note: the observer sees the full session transcript — prefer an observer model on the same provider as your session model. Added to both READMEs and the `PI_YSK_MODEL` docs.
- Chinese README (`README.zh-CN.md`), cross-linked from the English one.

## [0.0.2] - 2026-12-05

- The card's action row is clickable in fullscreen TUI mode: per-button hit-testing, hover highlight, press-then-click semantics — mapped 1:1 to `/ysk` subcommands.
- New `chat` action: hides the card and pastes it into the input editor as a markdown quote (`> Tips from the you-should-know plugin:` + title + body) so you can discuss it — with `PI_YSK_CHILD`/command parity.
- Busy state: while `simpler`/`more` re-explain, the action row shows an animated `re-explaining…` spinner and ignores clicks; concurrent rewrites are rejected.
- Card language is pinned: the observer prompt now requires title/body in the user's language, and rewrites are told to keep the flagged card's language.

## [0.0.1] - 2026-12-04

- Initial release: a background observer flags one thing about the session you probably don't know, rendered as a bordered card above the editor.
- `/ysk` commands: `simpler`, `more`, `known` (topic blacklist), `dismiss`, `on`/`off`, `status`.
- Config: `PI_YSK_MODEL`, `PI_YSK_EVERY`, `PI_YSK_DEBUG`, `PI_YSK_CHILD`; state persisted in `~/.pi/agent/you-should-know.json`.
