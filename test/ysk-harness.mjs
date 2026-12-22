// Runtime harness for the you-should-know extension.
// Drives the real extension through a fake pi + fake TUI context and asserts
// the card's behaviour: `01 more` expands the note in place with no model call,
// the expanded row is the ratings row, Esc/Backspace fold back (but never while
// an agent run could use Esc), a note that lands while expanded is parked, and
// chat injection is fully sanitised.
// pi packages stay external (resolved through a node_modules junction).
import ext from "./ext.mjs";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

// The extension persists to the agent dir: keep the real one untouched.
process.env.PI_CODING_AGENT_DIR = fileURLToPath(new URL("./agent/", import.meta.url));

const results = [];
const ok = (cond, name) => results.push({ pass: !!cond, name });

// --- fake pi -------------------------------------------------------------
const listeners = {};
const commands = {};
const sent = [];
const notes = [];

// --- fake context -------------------------------------------------------
let editorText = "";
let widget; // undefined = no widget, function = factory
let inputFn = null; // the onTerminalInput listener, if subscribed
let completeCalls = 0;
let customCalls = 0;
const replies = [];
const errors = [];

const theme = new Proxy({}, { get: () => (a, b) => (typeof b === "string" ? b : typeof a === "string" ? a : "") });
const fakeTui = { width: 80, height: 24, requestRender() {} };

const ctx = {
	hasUI: true,
	mode: "tui",
	model: { provider: "p", id: "m" },
	modelRegistry: {
		find: () => undefined,
		complete: async () => {
			completeCalls++;
			const text = replies.shift();
			if (text === undefined) throw new Error("no scripted reply left");
			return { stopReason: "stop", content: [{ type: "text", text }] };
		},
	},
	sessionManager: {
		getBranch: () => [{ type: "message", message: { role: "user", content: [{ type: "text", text: "hello" }] } }],
	},
	ui: {
		notify(msg, kind) {
			notes.push({ msg, kind });
		},
		setWidget(_name, value) {
			widget = value;
		},
		getEditorText: () => editorText,
		setEditorText: (t) => {
			editorText = t;
		},
		onTerminalInput(fn) {
			inputFn = fn;
			return () => {
				if (inputFn === fn) inputFn = null;
			};
		},
		// The note must never take the screen over: the editor has to stay.
		custom() {
			customCalls++;
			throw new Error("ctx.ui.custom() must not be used: it replaces the editor");
		},
	},
};

const pi = {
	on(name, fn) {
		listeners[name] = fn;
	},
	registerCommand(name, opts) {
		commands[name] = opts;
	},
	sendUserMessage(msg) {
		sent.push(msg);
	},
	sendMessage() {},
};

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 4) => {
	for (let i = 0; i < n; i++) await tick();
};
const card = (o) => JSON.stringify({ show: true, tag: "Heads up", learn: "one sentence", ...o });
/** Render whatever the card widget currently is, as the terminal would. */
const screen = () => (typeof widget === "function" ? widget(fakeTui, theme).render(80).join("\n") : "");
const store = () => JSON.parse(readFileSync(fileURLToPath(new URL("./agent/you-should-know.json", import.meta.url)), "utf8"));

try {
	ext(pi);
	await listeners.session_start({}, ctx);
	ok(typeof inputFn === "function", "session_start subscribes the digit listener");
	ok(widget === undefined, "no card at session start");

	// 1. a check shows a card; title/body carry terminal escapes on purpose
	// (written as JSON \u00XX so the parsed card holds real control characters).
	replies.push(
		card({
			topic: "Alpha Topic",
			title: "Ti\u001btle\u001b]0;evil\u0007",
			body: "BODY\u001b[31mline\r\nsecond",
			detail: "FULLER TEXT: the real key, the real file, one edge case.",
		}),
	);
	await commands.ysk.handler("", ctx);
	ok(typeof widget === "function", "check shows a card");
	ok(screen().includes("BODY") && screen().includes("second"), "the card shows the short version");

	// 2. `01 more` expands in place: no model call, no screen takeover
	const callsBefore = completeCalls;
	ok(screen().includes("01 more") && screen().includes("00 dismiss"), "short card shows two-digit shortcuts");
	for (const key of ["0", "1", "2", "3", "4", "123", "04", "9"]) {
		ok(inputFn(key) === undefined, key + " passes through on the short card");
	}
	editorText = "draft0";
	ok(inputFn("1") === undefined && editorText === "draft0", "drafts are untouched");
	editorText = "0"; // simulate the editor inserting the first digit
	ok(inputFn("5") === undefined, "05 remains ordinary input");
	const open = inputFn("1");
	ok(open && open.consume === true, "01 is handled while the card is up");
	ok(editorText === "", "the prefix is cleared");
	await settle();
	ok(completeCalls === callsBefore, "expanding calls no model (the fuller version was written up front)");
	ok(customCalls === 0, "the note never replaces the editor via ctx.ui.custom()");
	const expandedScreen = screen();
	ok(expandedScreen.includes("FULLER TEXT"), "the expanded card shows the fuller version");
	ok(!expandedScreen.includes("BODYline"), "the short version is replaced, not repeated");
	ok(expandedScreen.includes("01 understood") && expandedScreen.includes("03 not relevant") && expandedScreen.includes("04 not helpful") && expandedScreen.includes("00 dismiss"), "the row becomes the ratings row");
	ok(typeof widget === "function", "the editor keeps its card (no custom screen)");

	// 3. keys the page does not use are left alone, digits are consumed
	for (const key of ["0", "1", "2", "3", "4", "9", "123", "j", "k", "\u001b[A", "5"]) {
		ok(inputFn(key) === undefined, `key ${JSON.stringify(key)} is not swallowed`);
	}

	// 4. Esc belongs to a running agent, and only folds the note when idle
	await listeners.agent_start({}, ctx);
	ok(inputFn("\u001b") === undefined, "Esc is left to the running agent while a run is in flight");
	await listeners.agent_settled({ aborted: true }, ctx);
	const fold = inputFn("\x1b");
	ok(fold && fold.consume === true, "Esc folds the note back once the agent is idle");
	ok(screen().includes("BODY") && !screen().includes("FULLER TEXT"), "folding back restores the short version");
	ok(store().feedback.understood === 0 && store().feedback.notRelevant === 0, "folding records no rating");

	// 5. a note that lands while expanded is parked, not swapped under the reader
	inputFn("01");
	await settle();
	const widgetBefore = widget;
	replies.push(card({ topic: "Bravo Topic", title: "Bravo title", body: "Bravo body", detail: "Bravo fuller" }));
	await commands.ysk.handler("", ctx);
	ok(widget === widgetBefore, "a note found while the card is expanded waits instead of replacing it");

	// 6. chat from the expanded card quotes the fuller version, sanitised
	editorText = "";
	editorText = "0";
	const chat = inputFn("2");
	ok(chat && chat.consume === true, "02 on the ratings row starts a chat");
	await settle();
	const injected = editorText;
	ok(injected.includes("Tips from the you-should-know plugin:"), "chat wrote the note into the editor");
	ok(injected.includes("FULLER TEXT"), "chat quotes the version the person was reading");
	ok(!injected.includes("Bravo"), "chat used the note on screen, not the parked one");
	ok(!injected.includes("\u001b"), "no ESC left in the injected note");
	ok(!injected.includes("]0;evil"), "OSC sequence stripped");
	ok(!injected.includes("\r"), "carriage returns stripped");
	ok(injected.includes("Ti"), "the title is injected (and sanitized)");

	// 7. the parked note appears once the expanded card is gone
	await settle();
	ok(typeof widget === "function", "the parked note is shown after the card closes");
	ok(screen().includes("Bravo body"), "the parked note is the one that was waiting");

	// 8. a rating from the expanded row closes the card and is counted.
	// The digits only work on an empty editor, so clear the chat draft first.
	editorText = "";
	inputFn("01");
	await settle();
	ok(screen().includes("Bravo fuller"), "the parked note expands too");
	inputFn("03"); // not relevant
	await settle();
	ok(widget === undefined, "a rating closes the card");
	const after = store();
	ok(after.feedback.notRelevant === 1, "the rating is counted");
	ok(after.known.some((k) => k.toLowerCase() === "bravo topic"), "not relevant blocks the topic for good");

	// 9. a card without a fuller version still expands (falls back to the body)
	replies.push(card({ topic: "Charlie Topic", title: "Charlie", body: "Charlie body" }));
	await commands.ysk.handler("", ctx);
	inputFn("01");
	await settle();
	ok(screen().includes("Charlie body"), "a note with no detail falls back to its body");
	const region = widget(fakeTui, theme);
	const lines = region.render(80);
	const y = lines.findIndex((line) => line.includes("00 dismiss"));
	const x = lines[y].indexOf("00 dismiss") + 4;
	region.handleMouse({ type: "click", button: "left", x, y, width: 80, height: lines.length });
	await settle();
	ok(screen() === "", "clicking 00 dismiss closes the expanded card");
} catch (e) {
	errors.push(e);
}

for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
for (const e of errors) console.log(`ERROR ${e?.stack ?? e}`);
for (const n of notes) console.log(`note: ${n.kind} | ${n.msg}`);
process.exit(failed || errors.length ? 1 : 0);
