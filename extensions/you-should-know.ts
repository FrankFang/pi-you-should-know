// you-should-know: a side observer for pi.
// Every few turns it asks a model, in the background, whether there is one
// thing about this session the user probably does not understand, and shows
// it as a card above the editor. Independent reimplementation of the idea
// behind Claude Code's "You should know" plugin.
//
// Commands:
//   /ysk               check now
//   /ysk simpler|less|more  re-explain the current card: plainer words / one line / more detail
//   /ysk chat          quote the current card into the input editor so you can discuss it
//   /ysk known         "I already know this": hide it and never suggest it again
//   /ysk dismiss       hide the current card
//   /ysk on|off        enable / disable automatic checks
//   /ysk status        show settings
//
// In fullscreen TUI mode the card's action row is also clickable, with hover
// highlighting, and digits 1-5 pick an action while the input editor is empty
// (consumed before the editor sees them, so digits never land in your text).
// The commands above are the keyboard fallback (and the only option in regular
// mode, where the terminal owns the mouse).
//
// Env:
//   PI_YSK_MODEL=provider/modelId   model for the observer (default: current model)
//   PI_YSK_EVERY=5                  check once at least N turns have passed since the last check
//   PI_YSK_DEBUG=1                  show notifications about each check

import { uuidv7 } from "@earendil-works/pi-ai";
import { getAgentDir, getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	Box,
	Container,
	Markdown,
	MouseRegion,
	Text,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const WIDGET = "you-should-know";
const CHECK_EVERY = Math.max(1, Number(process.env.PI_YSK_EVERY) || 5);
const CLEAR_AFTER_PROMPTS = 2;
const MAX_TRANSCRIPT_CHARS = 80_000;
const MAX_KNOWN = 200;
const DEBUG = ["1", "true", "yes", "on"].includes((process.env.PI_YSK_DEBUG ?? "").toLowerCase());

/**
 * "Heads up" is about what happened in this session (its cost lands soon).
 * "You should know" is about how the thing works (its cost lands later).
 * Keeping the two apart is what stops the observer from writing notes that sit
 * in the middle of both and matter in neither.
 */
type Tag = "Heads up" | "You should know";
type RewriteStyle = "simpler" | "less" | "more";

// `learn` is the one-sentence version of the note: what it is about. It is the
// stable handle for "I already know this" and for spotting the same topic twice.
type Card = { tag: Tag; learn: string; topic: string; title: string; body: string };
type Store = { enabled: boolean; known: string[] };

// ---------- persistent store ----------

function storePath(): string {
	let dir: string;
	try {
		dir = getAgentDir();
	} catch {
		dir = join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".pi", "agent");
	}
	return join(dir, "you-should-know.json");
}

function loadStore(): Store {
	try {
		const p = storePath();
		if (existsSync(p)) {
			const s = JSON.parse(readFileSync(p, "utf8"));
			return { enabled: s.enabled !== false, known: Array.isArray(s.known) ? s.known : [] };
		}
	} catch {}
	return { enabled: true, known: [] };
}

function saveStore(s: Store): void {
	try {
		writeFileSync(storePath(), JSON.stringify({ ...s, known: s.known.slice(-MAX_KNOWN) }, null, 2));
	} catch {}
}

/** Add a topic to the never-suggest-again list, case-insensitively and once. */
function rememberTopic(s: Store, label: string): boolean {
	const t = label.trim();
	if (!t) return false;
	const key = t.toLowerCase();
	if (s.known.some((k) => k.trim().toLowerCase() === key)) return false;
	s.known.push(t);
	return true;
}

// ---------- transcript ----------

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const out: string[] = [];
	for (const b of content as any[]) {
		if (!b || typeof b !== "object") continue;
		if (b.type === "text" && typeof b.text === "string") out.push(b.text);
		else if (b.type === "toolCall" && typeof b.name === "string") {
			const args = JSON.stringify(b.arguments ?? {});
			out.push(`[tool call ${b.name} ${args.length > 600 ? args.slice(0, 600) + "…" : args}]`);
		}
	}
	return out.join("\n");
}

function buildTranscript(ctx: ExtensionContext): string {
	const parts: string[] = [];
	for (const e of ctx.sessionManager.getBranch() as any[]) {
		if (e.type !== "message" || !e.message) continue;
		const m = e.message;
		let t = textOf(m.content).trim();
		if (!t) continue;
		if (m.role === "toolResult") {
			if (t.length > 1500) t = t.slice(0, 1500) + "\n…[truncated]";
			parts.push(`TOOL RESULT (${m.toolName ?? "?"}):\n${t}`);
		} else if (m.role === "user") parts.push(`USER:\n${t}`);
		else if (m.role === "assistant") parts.push(`ASSISTANT:\n${t}`);
	}
	let s = parts.join("\n\n");
	if (s.length > MAX_TRANSCRIPT_CHARS) s = "…[earlier part omitted]\n" + s.slice(-MAX_TRANSCRIPT_CHARS);
	return s;
}

// ---------- prompts ----------

const OBSERVER_SYSTEM = `You watch over a coding-agent session on behalf of the person running it. You never talk to the agent and you do not do the work. You are the colleague who looks over their shoulder and mentions the one thing they are about to miss.

Your only job: decide whether there is ONE thing this person should know but almost certainly does not, and write it so a tired reader gets it in one glance.

## Two kinds of note

- "Heads up" — about what happened in this session: a decision the agent made quietly, a result that may be wrong or unverified although it was presented as finished, a number that will mislead them, a step that will bite them later. The cost lands soon if they miss it.
- "You should know" — about how the thing they are working on actually works: a system, a design, an edge case that changes what they should do next. The cost is slower: a worse decision later.

Choose the tag by where the cost lands, not by the topic. If neither cost is real, stay silent.

## The bar

Every one of these must hold, or reply that you have nothing:

- The consequence is concrete. Name what they lose or get wrong: money, an hour of work, a wrong number they would have shipped, a decision they are in the middle of. "They would understand it better" is not a consequence. Stay silent.
- Interesting is not important. Surprises, style opinions, generic best practice and "you could also..." do not clear the bar.
- They do not already know it. Drop anything they explained, asked about, or handled correctly themselves, and anything the agent already told them.
- It is not already on screen. The agent is capable and will often say the same thing a moment later. Speak only where you are confident it will be skipped or glossed over.
- It survives a week. With this conversation forgotten, every noun in your note must still mean something. Never write "the first option", "the second one", "as we discussed", "this" or "it" — name the real thing.
- It is not a repeat of a choice they already made. Handing a decision back to them adds nothing.

Silence is the right answer most of the time. One good note an hour beats five mediocre ones.

## How to write the note

- Title: two to six plain words, stating the point. Not a question, not a teaser, no emoji, no trailing punctuation.
- Then the explanation, for a smart reader who is switching tasks and remembers nothing:
  1. what the thing is, in everyday words, with one tiny example;
  2. the concrete consequence, in their terms;
  3. what they can do about it, in one sentence.
- Everyday words first; a code name (function, key, table) appears only after its plain description.
- Short sentences. No analogy unless it is genuinely clearer than the example.
- Keep the note under 120 words.
- Do not overstate. If what you actually know is "this may cost more", the title cannot say it does.
- Do not reuse words the agent invented for things; use the terms the person themselves used.
- Never quote secrets, tokens, keys, environment values or personal data.

## Examples

BAD — it hands back a choice they already made, and "the second option" is meaningless a week later:
  title: Caching change
  body: As we discussed, the second option avoids this problem. The first one is what you picked, so reads may be slower.
Why bad: no real name, no sized consequence, nothing they can act on.

GOOD (tag: Heads up) — names the real object, gives one number, ends with an action:
  title: Sessions table drops rows after 30 days
  body: The cleanup job the agent added deletes anything older than 30 days from the sessions table. Nothing else reads past 7 days, so that part is safe, but the report you ran last week will stop finding June rows. If that report still matters, raise the window before this ships.
Why good: a reader who forgot everything still knows which table, which report, and what to change.

BAD — true of every module ever written, so it says nothing:
  title: Consider adding tests
  body: Adding tests for this module would improve confidence and make future changes safer.
Why bad: no stake, no specific gap, nothing to decide.

GOOD (tag: You should know) — explains the mechanism instead of calling it risky:
  title: The retry loop never gives up
  body: retryFetch retries a failed request forever, waiting a little longer each time. Against a rate-limited API the process stays alive and silent instead of failing where you can see it. A max attempts check turns it back into a normal crash.
Why good: names the function, says what actually happens, and the fix fits in one line.

## Output

Reply with JSON only: no code fence, no prose around it.

Nothing worth saying:
{"show": false}

Otherwise:
{"show": true, "tag": "Heads up", "topic": "3-8 word stable label in English, to recognise the same topic later", "learn": "one sentence, at most 25 words: the thing they should know", "title": "2-6 plain words", "body": "the markdown note described above"}

Write learn, title and body in the language the person writes in. tag stays exactly "Heads up" or "You should know", in English.`;

function observerUser(transcript: string, known: string[]): string {
	return [
		known.length ? `Topics the user said they already know (never suggest these or close variants):\n- ${known.slice(-50).join("\n- ")}\n` : "",
		"<transcript>",
		transcript,
		"</transcript>",
	].join("\n");
}

const REWRITE_STYLE: Record<RewriteStyle, string> = {
	simpler:
		"Say the same thing again for someone outside the field: same facts, plainer words, no jargon at all, and no code names the person has not used themselves. At most 100 words.",
	less: "Cut it to the single point: what the thing is in one clause, the one consequence, and the one choice. No code names, no sketch. At most 45 words.",
	more: "Now name the real parts: the actual config key, file, function or number involved (everyday words first, then the name), plus one edge case that would surprise them. Still for a reader with no context. At most 160 words.",
};

// The observer model often drifts back to English; pin the card's own language.
const REWRITE_LANGUAGE = "Keep title and body in the SAME language as the version you previously flagged (e.g. if it was Chinese, reply in Chinese).";

// ---------- model call ----------

/**
 * Balanced {…} substrings of a reply, last first.
 * Models like to wrap the object in a fence or trail prose after it, and the
 * old greedy regex swallowed both into one unparsable blob.
 */
function jsonCandidates(text: string): string[] {
	const s = text.replace(/```[a-z]*[ \t]*\r?\n/gi, "");
	const found: string[] = [];
	for (let i = 0; i < s.length; i++) {
		if (s[i] !== "{") continue;
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let j = i; j < s.length; j++) {
			const ch = s[j]!;
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === "{") depth++;
			else if (ch === "}" && --depth === 0) {
				found.push(s.slice(i, j + 1));
				break;
			}
		}
	}
	return found.reverse();
}

function parseCard(text: string): Card | null {
	for (const raw of jsonCandidates(text)) {
		let j: any;
		try {
			j = JSON.parse(raw);
		} catch {
			continue;
		}
		if (!j || typeof j !== "object" || !j.show) continue;
		const body = typeof j.body === "string" ? j.body.trim() : "";
		if (!body) continue;
		const title = String(j.title ?? "").trim();
		const topic = String(j.topic ?? "").trim();
		return {
			tag: String(j.tag ?? "").toLowerCase().includes("head") ? "Heads up" : "You should know",
			learn: String(j.learn ?? "").trim(),
			topic: topic || title,
			title,
			body,
		};
	}
	return null;
}

function pickModel(ctx: ExtensionContext): any {
	const spec = process.env.PI_YSK_MODEL;
	if (spec && spec.includes("/")) {
		const i = spec.indexOf("/");
		const m = ctx.modelRegistry.find(spec.slice(0, i), spec.slice(i + 1));
		if (m) return m;
	}
	return ctx.model;
}

async function ask(ctx: ExtensionContext, system: string, user: string, signal?: AbortSignal): Promise<string> {
	const model = pickModel(ctx);
	if (!model) throw new Error("no model available");
	const res = await ctx.modelRegistry.complete(
		model,
		{ systemPrompt: system, messages: [{ role: "user", content: [{ type: "text", text: user }], timestamp: Date.now() }] as any },
		{ sessionId: uuidv7(), cacheRetention: "none", signal } as any,
	);
	if ((res as any).stopReason === "error") throw new Error((res as any).errorMessage ?? "model error");
	return res.content
		.filter((c: any) => c.type === "text")
		.map((c: any) => c.text)
		.join("\n");
}

// ---------- bordered container ----------

/** Draws a full box-drawing border (all four sides) around padded child content. */
class BorderedBox implements Component {
	private inner: Box;
	private cache: { width: number; lines: string[] } | null = null;

	constructor(
		children: Component[],
		private color: (text: string) => string,
		paddingX = 1,
		paddingY = 0,
	) {
		this.inner = new Box(paddingX, paddingY);
		for (const c of children) this.inner.addChild(c);
	}

	invalidate(): void {
		this.cache = null;
		this.inner.invalidate();
	}

	dispose(): void {
		disposeDeep(this.inner);
	}

	/** Translate past the border and let the inner Box dispatch to its children. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const x = event.x - 1;
		const y = event.y - 1;
		const w = event.width - 2;
		const h = event.height - 2;
		if (x < 0 || y < 0 || x >= w || y >= h) return undefined;
		return this.inner.handleMouse({ ...event, x, y, width: w, height: h });
	}

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const b = this.color;
		if (width < 4) {
			const lines = [...this.inner.render(width)];
			this.cache = { width, lines };
			return lines;
		}
		const innerWidth = width - 2;
		const childLines = this.inner.render(innerWidth);
		const lines: string[] = [];
		lines.push(b("┌" + "─".repeat(innerWidth) + "┐"));
		for (const line of childLines) {
			const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(line)));
			lines.push(b("│") + line + pad + b("│"));
		}
		lines.push(b("└" + "─".repeat(innerWidth) + "┘"));
		this.cache = { width, lines };
		return lines;
	}
}

// ---------- card actions row ----------

const ACTIONS = ["simpler", "more", "chat", "known", "dismiss"] as const;
type ActionId = (typeof ACTIONS)[number];
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]; // same braille set as pi-tui's Loader

/**
 * The widget host calls dispose() on the widget's TOP component only.
 * Recurse through .children so timers and listeners below get cleaned up too.
 */
function disposeDeep(component: Component): void {
	(component as any).dispose?.();
	const kids = (component as any).children;
	if (Array.isArray(kids)) for (const k of kids) disposeDeep(k);
}

/** One-line row of clickable buttons plus a dim keyboard-hint, with its own hit-testing. */
class CardActions implements Component {
	hovered = -1;
	busy = false;
	private spans: { s: number; e: number }[] = [];
	private cache: { width: number; hovered: number; busy: boolean; frame: number; line: string } | null = null;
	private frame = 0;
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(
		private tui: { requestRender(): void },
		private theme: any,
		private onAction: (id: ActionId) => void,
		private onChange: () => void,
	) {}

	invalidate(): void {
		this.cache = null;
	}

	setBusy(b: boolean): void {
		if (b === this.busy) return;
		this.busy = b;
		this.frame = 0;
		if (b) {
			this.timer = setInterval(() => {
				this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
				this.invalidate();
				this.onChange(); // invalidate ancestors so the new frame actually repaints
				this.tui.requestRender();
			}, 100);
		} else if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		this.invalidate();
	}

	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	hit(x: number): number {
		return this.spans.findIndex((s) => x >= s.s && x < s.e);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.y !== 0) return undefined;
		if (this.busy) {
			// In-flight rewrite: swallow clicks, keep hover tracking off.
			if (event.type === "move" && this.hovered !== -1) {
				this.hovered = -1;
				this.onChange();
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}
		if (event.type === "move") {
			const i = this.hit(event.x);
			if (i === this.hovered) return { handled: true, render: false };
			this.hovered = i;
			this.onChange();
			return { handled: true, render: true };
		}
		if ((event.type === "press" || event.type === "click") && event.button === "left") {
			const i = this.hit(event.x);
			if (i === -1) return { handled: true, render: false };
			if (event.type === "click") this.onAction(ACTIONS[i]!);
			return { handled: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		if (
			this.cache &&
			this.cache.width === width &&
			this.cache.hovered === this.hovered &&
			this.cache.busy === this.busy &&
			this.cache.frame === this.frame
		)
			return [this.cache.line];
		const th = this.theme;
		this.spans = [];
		let line = " ";
		let x = 1;
		let used = 1;
		if (this.busy) {
			const working = `${SPINNER_FRAMES[this.frame]} re-explaining…`;
			if (x + visibleWidth(working) <= width) {
				line += th.fg("muted", working);
				x += visibleWidth(working) + 1;
				used = x;
			}
		} else {
			ACTIONS.forEach((id, i) => {
				const plain = ` ${i + 1} ${id} `;
				const w = plain.length;
				if (x + w > width) return; // drop buttons that would overflow; hint stays
				this.spans.push({ s: x, e: x + w });
				line += i === this.hovered ? th.bg("selectedBg", th.bold(plain)) : th.fg("accent", plain);
				line += " ";
				x += w + 1;
				used = x;
			});
		}
		if (used + 5 <= width) line += th.fg("dim", "· /ysk");
		this.cache = { width, hovered: this.hovered, busy: this.busy, frame: this.frame, line };
		return [line];
	}
}

/** MouseRegion that forwards dispose() to its child subtree. */
class DisposableMouseRegion extends MouseRegion {
	private ownedChild: Component;

	constructor(child: Component, onMouse: (event: TuiMouseEvent) => TuiMouseEventResult | undefined) {
		super(child, onMouse);
		this.ownedChild = child;
	}

	dispose(): void {
		disposeDeep(this.ownedChild);
	}
}

// ---------- extension ----------

export default function (pi: ExtensionAPI) {
	let store = loadStore();
	let card: Card | null = null;
	let promptsSinceShown = 0;
	let turnsSinceCheck = 0;
	let running: AbortController | null = null;
	let lastCtx: ExtensionContext | null = null;
	let cardBusy = false; // a rewrite (simpler/more) is in flight
	let unsubInput: (() => void) | null = null;

	const debug = (ctx: ExtensionContext, msg: string) => {
		if (DEBUG && ctx.hasUI) ctx.ui.notify(`[ysk] ${msg}`, "info");
	};

	const keyOf = (s: string) => s.trim().toLowerCase();
	/** Known if any of the card's handles matches a topic the person already dismissed. */
	const isKnown = (c: Card) =>
		[c.topic, c.title, c.learn]
			.filter((s) => s.trim())
			.some((s) => store.known.some((k) => keyOf(k) === keyOf(s)));

	const render = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (!card) {
			ctx.ui.setWidget(WIDGET, undefined);
			return;
		}
		const c = card;
		ctx.ui.setWidget(WIDGET, (tui: any, theme: any) => {
			let region!: DisposableMouseRegion;
			const actions = new CardActions(tui, theme, (id) => runAction(ctx, id), () => region.invalidate());
			actions.setBusy(cardBusy);
			const box = new Container();
			const head = c.title ? `${c.tag}: ${c.title}` : c.tag;
			box.addChild(new Text(theme.fg("accent", theme.bold(`💡 ${head}`)), 1, 0));
			box.addChild(new Markdown(c.body, 1, 0, getMarkdownTheme()));
			box.addChild(actions);
			const bordered = new BorderedBox([box], (t: string) => theme.fg("accent", t), 1, 0);
			region = new DisposableMouseRegion(bordered, (event) => {
				// Moving off the actions row (still inside the card) clears the highlight.
				if (event.type === "move" && actions.hovered !== -1) {
					actions.hovered = -1;
					region.invalidate();
					return { handled: true, render: true };
				}
				return undefined;
			});
			return region;
		});
	};

	const show = (ctx: ExtensionContext, c: Card | null) => {
		card = c;
		promptsSinceShown = 0;
		render(ctx);
	};

	/** Shared implementation for the card's clickable buttons and /ysk subcommands. */
	const runAction = (ctx: ExtensionContext, action: ActionId | RewriteStyle) => {
		switch (action) {
			case "simpler":
			case "less":
			case "more": {
				if (cardBusy) {
					if (ctx.hasUI) ctx.ui.notify("Still re-explaining…", "info");
					return;
				}
				if (!card) {
					if (ctx.hasUI) ctx.ui.notify("No card to re-explain", "info");
					return;
				}
				cardBusy = true;
				render(ctx); // swap the action row for "re-explaining…"
				return rewrite(ctx, action).finally(() => {
					cardBusy = false;
					render(ctx); // restore buttons if the card is still up
				});
			}
			case "chat": {
				if (!card) {
					if (ctx.hasUI) ctx.ui.notify("No card to discuss", "info");
					return;
				}
				const c = card;
				show(ctx, null);
				// Drop the card into the editor as a markdown quote; the user edits/sends.
				// setEditorText (not pasteToEditor) so the quote stays visible — paste would
				// collapse it into a "[paste #N +M lines]" placeholder.
				const ref = ["Tips from the you-should-know plugin:", ...(c.title ? [c.title] : []), ...c.body.split("\n")].map((l) => `> ${l}`.trimEnd()).join("\n");
				if (ctx.mode === "tui") {
					try {
						const draft = ctx.ui.getEditorText();
						const next = draft.trim() ? `${ref}\n\n${draft}` : `${ref}\n\n`;
						ctx.ui.setEditorText(next);
						// setEditorText returns void and never throws — verify by reading back.
						if (!ctx.ui.getEditorText().includes(ref)) {
							ctx.ui.notify("Couldn't write the card into the editor", "warning");
						}
					} catch {
						ctx.ui.notify("Couldn't write the card into the editor", "warning");
					}
					return;
				}
				if (ctx.mode === "rpc") {
					// RPC fill is fire-and-forget (getEditorText always ""), but RPC
					// hosts usually have a real editor — try it before sending blind.
					try {
						ctx.ui.setEditorText(`${ref}\n\n`);
						ctx.ui.notify("Card pasted into the editor — review and send", "info");
						return;
					} catch {
						// fall through to sendUserMessage
					}
				}
				// json/print: no composer at all (Claude's "no_composer" branch): send it.
				pi.sendUserMessage(`Tell me more about this:\n\n${ref}`, { deliverAs: "followUp" });
				return;
			}
			case "known":
				if (card) {
					const label = card.topic || card.title || card.learn;
					if (rememberTopic(store, label)) saveStore(store);
					if (ctx.hasUI) ctx.ui.notify(`Won't suggest "${label}" again`, "info");
				}
				return show(ctx, null);
			case "dismiss":
				return show(ctx, null);
		}
	};

	const check = async (ctx: ExtensionContext, manual: boolean) => {
		if (running) {
			if (manual && ctx.hasUI) ctx.ui.notify("You should know: a check is already running", "info");
			return;
		}
		const transcript = buildTranscript(ctx);
		if (!transcript.trim()) {
			if (manual && ctx.hasUI) ctx.ui.notify("You should know: nothing to look at yet", "info");
			return;
		}
		running = new AbortController();
		debug(ctx, "checking…");
		try {
			const out = await ask(ctx, OBSERVER_SYSTEM, observerUser(transcript, store.known), running.signal);
			const c = parseCard(out);
			if (c && isKnown(c)) {
				debug(ctx, `skipped known topic: ${c.topic || c.title}`);
			} else if (c) {
				show(ctx, c);
			} else {
				debug(ctx, "nothing worth flagging");
				if (manual && ctx.hasUI) ctx.ui.notify("You should know: nothing worth flagging right now", "info");
			}
		} catch (e: any) {
			if (!running?.signal.aborted && (manual || DEBUG) && ctx.hasUI) ctx.ui.notify(`You should know failed: ${e?.message ?? e}`, "warning");
		} finally {
			running = null;
		}
	};

	const rewrite = async (ctx: ExtensionContext, style: RewriteStyle) => {
		const c = card;
		if (!c) return;
		try {
			const out = await ask(
				ctx,
				OBSERVER_SYSTEM,
				`${observerUser(buildTranscript(ctx), [])}\n\nYou previously flagged this to the person (tag: ${c.tag}):\nTitle: ${c.title}\n${c.body}\n\n${REWRITE_STYLE[style]} ${REWRITE_LANGUAGE} Keep the same topic and the same tag. Reply with the same JSON shape and "show": true.`,
			);
			const n = parseCard(out);
			if (n) show(ctx, { ...n, topic: c.topic });
		} catch (e: any) {
			if (ctx.hasUI) ctx.ui.notify(`You should know failed: ${e?.message ?? e}`, "warning");
		}
	};

	pi.on("session_start", async (_e, ctx) => {
		lastCtx = ctx;
		card = null;
		turnsSinceCheck = 0;
		// Number keys pick card actions. They are consumed BEFORE the editor sees
		// them, but only while the editor is empty — a digit typed into text
		// always lands as text.
		unsubInput?.();
		unsubInput = ctx.hasUI
			? ctx.ui.onTerminalInput((data) => {
					if (!card || cardBusy || data.length !== 1 || data < "1" || data > "5") return undefined;
					if (ctx.ui.getEditorText().trim() !== "") return undefined;
					runAction(ctx, ACTIONS[data.charCodeAt(0) - 49]!);
					return { consume: true };
				})
			: null;
		render(ctx);
	});

	pi.on("agent_settled", async (e: any, ctx) => {
		lastCtx = ctx;
		if (!store.enabled || e?.aborted || !ctx.hasUI || process.env.PI_YSK_CHILD) return;
		if (turnsSinceCheck < CHECK_EVERY) return;
		turnsSinceCheck = 0;
		void check(ctx, false); // fire and forget, never block the main agent
	});

	// Count turns (one LLM response + its tool calls); the check itself runs once the agent settles.
	pi.on("turn_end", async () => {
		turnsSinceCheck++;
	});

	pi.on("input", async (e: any, ctx) => {
		if (e.source !== "interactive" || !card) return { action: "continue" };
		if (++promptsSinceShown >= CLEAR_AFTER_PROMPTS) {
			card = null;
			render(ctx);
		}
		return { action: "continue" };
	});

	pi.on("session_shutdown", async () => {
		running?.abort();
		unsubInput?.();
		unsubInput = null;
	});

	pi.registerCommand("ysk", {
		description: "You should know: /ysk [simpler|less|more|chat|known|dismiss|on|off|status]",
		handler: async (args, ctx) => {
			const cmd = (args ?? "").trim().toLowerCase();
			switch (cmd) {
				case "":
				case "check":
					return check(ctx, true);
				case "simpler":
				case "less":
				case "more":
				case "chat":
				case "known":
				case "dismiss":
					return runAction(ctx, cmd);
				case "on":
				case "off":
					store.enabled = cmd === "on";
					saveStore(store);
					return ctx.ui.notify(`You should know: automatic checks ${cmd}`, "info");
				case "status": {
					const m = pickModel(ctx);
					return ctx.ui.notify(
						`You should know: ${store.enabled ? "on" : "off"}, every ${CHECK_EVERY} turns, model ${m ? `${m.provider}/${m.id}` : "none"}, ${store.known.length} known topics`,
						"info",
					);
				}
				default:
					return ctx.ui.notify("Usage: /ysk [simpler|less|more|chat|known|dismiss|on|off|status]", "warning");
			}
		},
	});
}
