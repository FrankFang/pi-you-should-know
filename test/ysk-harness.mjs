// Runtime harness for the explainer-page / digit-shortcut fix.
// Drives the real extension through a fake pi + a fake TUI context, and asserts
// the behaviours the fix is about. pi packages stay external (resolved through a
// node_modules junction); everything else is inlined into ext.mjs.
import ext from "./ext.mjs";
import { fileURLToPath } from "node:url";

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
let pendingResolve = null;
let pageComponent = null;
let customCalls = 0;
const replies = [];
const errors = [];

const theme = new Proxy({}, { get: () => (a, b) => (typeof b === "string" ? b : typeof a === "string" ? a : "") });

const ctx = {
	hasUI: true,
	mode: "tui",
	model: { provider: "p", id: "m" },
	modelRegistry: {
		find: () => undefined,
		complete: async () => {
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
		custom(factory) {
			customCalls++;
			pageComponent = factory({ height: 24, requestRender() {} }, theme, {}, (choice) => {
				const r = pendingResolve;
				pendingResolve = null;
				r?.(choice);
			});
			return new Promise((resolve) => {
				pendingResolve = resolve;
			});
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

try {
	ext(pi);
	await listeners.session_start({}, ctx);
	ok(typeof inputFn === "function", "session_start subscribes the digit listener");
	ok(widget === undefined, "no card at session start");

	// 1. a check shows a card whose title/body are full of terminal escapes.
	// The escapes are written as JSON \u00XX / \r\n so the parsed card carries
	// real control characters (raw control chars would not be valid JSON).
	replies.push(
		card({
			topic: "Alpha Topic",
			title: "Ti\u001btle\u001b]0;evil\u0007",
			body: "BODY\u001b[31mline\r\nsecond",
		}),
	);
	await commands.ysk.handler("", ctx);
	ok(typeof widget === "function", "check shows a card");

	ok(inputFn("4") === undefined, "a digit with no action is passed through to the editor");

	// the page body is written on first open; script that reply before pressing 1
	replies.push(card({ topic: "Alpha Topic", title: "Alpha title", body: "PAGE TEXT" }));
	const open = inputFn("1");
	ok(open && open.consume === true, "digit 1 is consumed while the card is up");
	ok(editorText === "", "the digit never reaches the editor");
	await settle();
	ok(customCalls === 1, "digit 1 opened exactly one page (ctx.ui.custom called once)");
	ok(pageComponent !== null, "the page component builds without throwing");
	ok(widget === undefined, "the card widget is hidden while the page is open");

	// 2. the bug: digits and scroll keys must reach the page, not the card
	for (const key of ["1", "2", "3", "4", "0", "j", "\u001b[A"]) {
		ok(inputFn(key) === undefined, `key ${JSON.stringify(key)} is not swallowed while the page is open`);
	}
	ok(customCalls === 1, "no second page stacked on top of the first");

	// 3. a note found while the page is open must be parked, not shown
	const widgetBefore = widget;
	replies.push(card({ topic: "Bravo Topic", title: "Bravo title", body: "Bravo body" }));
	await commands.ysk.handler("", ctx);
	ok(widget === widgetBefore, "a note found while the page is open waits instead of replacing the card");

	// 4. the page's choice acts on the note the page showed, sanitized
	if (pageComponent) pageComponent.handleInput("2"); // chat
	await settle();
	const injected = editorText;
	ok(injected.includes("Tips from the you-should-know plugin:"), "chat wrote the note into the editor");
	ok(!injected.includes("\u001b"), "no ESC left in the injected note");
	ok(!injected.includes("]0;evil"), "OSC sequence stripped");
	ok(!injected.includes("\r"), "carriage returns stripped");
	ok(injected.includes("BODYline"), "CSI sequence stripped, the text around it kept");
	ok(injected.includes("Ti"), "the title is injected (and sanitized)");
	ok(!injected.includes("Bravo"), "chat used the page's note, not the newer parked one");
	ok(!(notes.at(-1)?.msg ?? "").includes("Couldn't"), "the editor write verified by read-back");

	// 5. the parked note appears once the page is gone
	await settle();
	ok(typeof widget === "function", "the parked note is shown after the page closes");
} catch (e) {
	errors.push(e);
}

for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
for (const e of errors) console.log(`ERROR ${e?.stack ?? e}`);
for (const n of notes) console.log(`note: ${n.kind} | ${n.msg}`);
process.exit(failed || errors.length ? 1 : 0);
