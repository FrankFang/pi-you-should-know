// you-should-know: a side observer for pi.
// Every few turns it asks a model, in the background, whether there is one
// thing about this session the user probably does not understand, and shows
// it as a card above the editor. Independent reimplementation of the idea
// behind Claude Code's "You should know" plugin.
//
// Commands:
//   /ysk               check now
//   /ysk simpler|more  re-explain the current card in simpler words / more detail
//   /ysk known         "I already know this": hide it and never suggest it again
//   /ysk dismiss       hide the current card
//   /ysk on|off        enable / disable automatic checks
//   /ysk status        show settings
//
// Env:
//   PI_YSK_MODEL=provider/modelId   model for the observer (default: current model)
//   PI_YSK_EVERY=5                  check once at least N turns have passed since the last check
//   PI_YSK_DEBUG=1                  show notifications about each check

import { uuidv7 } from "@earendil-works/pi-ai";
import { getAgentDir, getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Text, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const WIDGET = "you-should-know";
const CHECK_EVERY = Math.max(1, Number(process.env.PI_YSK_EVERY) || 5);
const CLEAR_AFTER_PROMPTS = 2;
const MAX_TRANSCRIPT_CHARS = 80_000;
const MAX_KNOWN = 200;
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

Reply with JSON only, no code fence:
{"show": false}
or
{"show": true, "topic": "<3-8 word stable label>", "title": "<2-7 word headline>", "body": "<markdown explanation>"}

The body is for a smart reader who is switching context and remembers none of the details: one idea, plain words, at most ~120 words, say concretely why it matters and what they could do. Write title and body in the language the user mainly writes in.`;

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

// ---------- extension ----------

export default function (pi: ExtensionAPI) {
	let store = loadStore();
	let card: Card | null = null;
	let promptsSinceShown = 0;
	let turnsSinceCheck = 0;
	let running: AbortController | null = null;
	let lastCtx: ExtensionContext | null = null;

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
		ctx.ui.setWidget(WIDGET, (_tui: any, theme: any) => {
			const box = new Container();
			box.addChild(new Text(theme.fg("accent", theme.bold(`💡 You should know${c.title ? ": " + c.title : ""}`)), 1, 0));
			box.addChild(new Markdown(c.body, 1, 0, getMarkdownTheme()));
			box.addChild(new Text(theme.fg("dim", "/ysk simpler · /ysk more · /ysk known · /ysk dismiss"), 1, 0));
			return new BorderedBox([box], (t: string) => theme.fg("accent", t), 1, 0);
		});
	};

	const show = (ctx: ExtensionContext, c: Card | null) => {
		card = c;
		promptsSinceShown = 0;
		render(ctx);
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

	const rewrite = async (ctx: ExtensionContext, style: "simpler" | "more") => {
		if (!card) {
			if (ctx.hasUI) ctx.ui.notify("No card to re-explain", "info");
			return;
		}
		const c = card;
		try {
			const out = await ask(
				ctx,
				OBSERVER_SYSTEM,
				`${observerUser(buildTranscript(ctx), [])}\n\nYou previously flagged this to the user:\nTitle: ${c.title}\n${c.body}\n\n${REWRITE_STYLE[style]} Keep the same topic. Reply with the same JSON shape and "show": true.`,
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
	});

	pi.registerCommand("ysk", {
		description: "You should know: /ysk [simpler|more|known|dismiss|on|off|status]",
		handler: async (args, ctx) => {
			const cmd = (args ?? "").trim().toLowerCase();
			switch (cmd) {
				case "":
				case "check":
					return check(ctx, true);
				case "simpler":
				case "more":
					return rewrite(ctx, cmd);
				case "known":
					if (card) {
						store.known.push(card.topic || card.title);
						saveStore(store);
						ctx.ui.notify(`Won't suggest "${card.topic || card.title}" again`, "info");
					}
					return show(ctx, null);
				case "dismiss":
					return show(ctx, null);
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
					return ctx.ui.notify("Usage: /ysk [simpler|more|known|dismiss|on|off|status]", "warning");
			}
		},
	});
}
