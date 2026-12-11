// you-should-know: a side observer for pi.
// Every few turns it asks a model, in the background, whether there is one
// thing about this session the user probably does not understand, and shows
// it as a card above the editor. Independent reimplementation of the idea
// behind Claude Code's "You should know" plugin.
//
// Commands:
//   /ysk               check now
//   /ysk simpler|more  re-explain the current card in simpler words / more detail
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
const REQUEST_TIMEOUT_MS = 120_000;
const DEBUG = ["1", "true", "yes", "on"].includes((process.env.PI_YSK_DEBUG ?? "").toLowerCase());

type Card = { topic: string; title: string; body: string };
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

const OBSERVER_SYSTEM = `You watch over a coding-agent session on behalf of the human user. You never talk to the agent and you do not do the work.

Your only job: decide whether there is ONE thing the user should be aware of but very likely is not. Good candidates:
- a decision or tradeoff the agent made silently that the user may not agree with
- a result that is probably wrong, incomplete, or unverified although it was presented as done
- a risk the change introduces (data loss, security, breaking behaviour, cost)
- a concept the whole session depends on that the user seems not to understand

Do NOT pick: things the user clearly already knows or discussed, trivia, style nits, generic best practice, or anything not grounded in this transcript. Silence is the right answer most of the time.

IMPORTANT: always write title and body in the same language the user mainly writes in (e.g. if the user writes in Chinese, write Chinese), never default to English.

Reply with JSON only, no code fence:
{"show": false}
or
{"show": true, "topic": "<3-8 word stable label>", "title": "<2-7 word headline>", "body": "<markdown explanation>"}

The body is for a smart reader who is switching context and remembers none of the details: one idea, plain words, at most ~120 words, say concretely why it matters and what they could do.`;

function observerUser(transcript: string, known: string[]): string {
	return [
		known.length ? `Topics the user said they already know (never suggest these or close variants):\n- ${known.slice(-50).join("\n- ")}\n` : "",
		"<transcript>",
		transcript,
		"</transcript>",
	].join("\n");
}

const REWRITE_STYLE: Record<string, string> = {
	simpler: "Rewrite it in simpler words, with no jargon, as if to someone outside the field.",
	more: "Explain it in more detail: what exactly happened in the session, why it matters, and concrete next steps. Up to ~300 words.",
};

// The observer model often drifts back to English; pin the card's own language.
const REWRITE_LANGUAGE = "Keep title and body in the SAME language as the version you previously flagged (e.g. if it was Chinese, reply in Chinese).";

// ---------- model call ----------

function parseCard(text: string): Card | null {
	const m = text.match(/\{[\s\S]*\}/);
	if (!m) return null;
	try {
		const j = JSON.parse(m[0]);
		if (!j.show || typeof j.body !== "string" || !j.body.trim()) return null;
		return { topic: String(j.topic ?? j.title ?? "").trim(), title: String(j.title ?? "").trim(), body: j.body.trim() };
	} catch {
		return null;
	}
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

async function ask(ctx: ExtensionContext, system: string, user: string, signal: AbortSignal): Promise<string> {
	const model = pickModel(ctx);
	if (!model) throw new Error("no model available");
	// A provider that never answers would otherwise keep its check or rewrite "running" forever.
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const res = await ctx.modelRegistry.complete(
		model,
		{ systemPrompt: system, messages: [{ role: "user", content: [{ type: "text", text: user }], timestamp: Date.now() }] as any },
		{ sessionId: uuidv7(), cacheRetention: "none", signal: AbortSignal.any([signal, timeout]) } as any,
	);
	// An aborted request resolves (stopReason "aborted") instead of rejecting; never read it as "nothing to flag".
	const stop = (res as any).stopReason;
	if (stop === "aborted" || stop === "error") {
		if (timeout.aborted && !signal.aborted) throw new Error(`no answer within ${REQUEST_TIMEOUT_MS / 1000}s`);
		throw new Error((res as any).errorMessage ?? (stop === "aborted" ? "aborted" : "model error"));
	}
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
	let rewriting: AbortController | null = null; // a rewrite (simpler/more) is in flight
	let unsubInput: (() => void) | null = null;

	const debug = (ctx: ExtensionContext, msg: string) => {
		if (DEBUG && ctx.hasUI) ctx.ui.notify(`[ysk] ${msg}`, "info");
	};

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
			actions.setBusy(rewriting !== null);
			const box = new Container();
			box.addChild(new Text(theme.fg("accent", theme.bold(`💡 You should know${c.title ? ": " + c.title : ""}`)), 1, 0));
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
		// The card an in-flight rewrite belongs to is going away (dismissed, replaced, auto-cleared).
		rewriting?.abort();
		rewriting = null;
		card = c;
		promptsSinceShown = 0;
		render(ctx);
	};

	/** Shared implementation for the card's clickable buttons and /ysk subcommands. */
	const runAction = (ctx: ExtensionContext, action: ActionId) => {
		switch (action) {
			case "simpler":
			case "more": {
				if (rewriting) {
					if (ctx.hasUI) ctx.ui.notify("Still re-explaining…", "info");
					return;
				}
				if (!card) {
					if (ctx.hasUI) ctx.ui.notify("No card to re-explain", "info");
					return;
				}
				const ac = new AbortController();
				rewriting = ac;
				render(ctx); // swap the action row for "re-explaining…"
				return rewrite(ctx, action, ac.signal)
					.finally(() => {
						if (rewriting !== ac) return; // cancelled: whoever cancelled it owns the widget now
						rewriting = null;
						render(ctx); // show the rewritten card, or restore the buttons
					})
					.catch(() => {}); // click and number-key callers drop this promise; it must never reject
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
					store.known.push(card.topic || card.title);
					saveStore(store);
					if (ctx.hasUI) ctx.ui.notify(`Won't suggest "${card.topic || card.title}" again`, "info");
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
			if (c && store.known.some((k) => k.toLowerCase() === c.topic.toLowerCase())) {
				debug(ctx, `skipped known topic: ${c.topic}`);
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

	const rewrite = async (ctx: ExtensionContext, style: "simpler" | "more", signal: AbortSignal) => {
		const c = card;
		if (!c) return;
		try {
			const out = await ask(
				ctx,
				OBSERVER_SYSTEM,
				`${observerUser(buildTranscript(ctx), [])}\n\nYou previously flagged this to the user:\nTitle: ${c.title}\n${c.body}\n\n${REWRITE_STYLE[style]} ${REWRITE_LANGUAGE} Keep the same topic. Reply with the same JSON shape and "show": true.`,
				signal,
			);
			// The answer outlived its card or its session: showing it would bring back a card the user closed.
			if (signal.aborted || card !== c) return;
			const n = parseCard(out);
			if (n) {
				card = { ...n, topic: c.topic }; // rendered by runAction once the busy state is cleared
				promptsSinceShown = 0;
			}
		} catch (e: any) {
			if (signal.aborted) return; // cancelled on purpose, and ctx may be stale after a session switch
			if (ctx.hasUI) ctx.ui.notify(`You should know failed: ${e?.message ?? e}`, "warning");
		}
	};

	pi.on("session_start", async (_e, ctx) => {
		lastCtx = ctx;
		rewriting?.abort();
		rewriting = null;
		card = null;
		turnsSinceCheck = 0;
		// Number keys pick card actions. They are consumed BEFORE the editor sees
		// them, but only while the editor is empty — a digit typed into text
		// always lands as text.
		unsubInput?.();
		unsubInput = ctx.hasUI
			? ctx.ui.onTerminalInput((data) => {
					if (!card || rewriting || data.length !== 1 || data < "1" || data > "5") return undefined;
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
		if (++promptsSinceShown >= CLEAR_AFTER_PROMPTS) show(ctx, null);
		return { action: "continue" };
	});

	pi.on("session_shutdown", async () => {
		running?.abort();
		rewriting?.abort();
		rewriting = null;
		unsubInput?.();
		unsubInput = null;
	});

	pi.registerCommand("ysk", {
		description: "You should know: /ysk [simpler|more|chat|known|dismiss|on|off|status]",
		handler: async (args, ctx) => {
			const cmd = (args ?? "").trim().toLowerCase();
			switch (cmd) {
				case "":
				case "check":
					return check(ctx, true);
				case "simpler":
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
					return ctx.ui.notify("Usage: /ysk [simpler|more|chat|known|dismiss|on|off|status]", "warning");
			}
		},
	});
}
