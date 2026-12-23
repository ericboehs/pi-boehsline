import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CombinedAutocompleteProvider, Editor } from "@earendil-works/pi-tui";
import boehsline, { completions } from "../extensions/boehsline/index.ts";
import { optIns } from "../lib/config.ts";
import { closestName } from "../lib/text.ts";

const MADE_UP = "botsun-owner/reload";

/** The registered command with its own opt-ins and boehsline.json. `run` answers what the user would see. */
function setup(t, { on = [], off = [], file } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "boehsline-command-"));
	const path = join(dir, "boehsline.json");
	if (file !== undefined) writeFileSync(path, typeof file === "string" ? file : JSON.stringify(file));
	const before = { config: process.env.BOEHSLINE_CONFIG, enable: process.env.BOEHSLINE_ENABLE, optIns: [...optIns()] };
	process.env.BOEHSLINE_CONFIG = path;
	delete process.env.BOEHSLINE_ENABLE;
	optIns().clear();
	for (const name of [...on, ...off]) optIns().set(name, { name, description: name, on: on.includes(name) });
	t.after(() => {
		for (const [key, value] of [["BOEHSLINE_CONFIG", before.config], ["BOEHSLINE_ENABLE", before.enable]])
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		optIns().clear();
		for (const [name, record] of before.optIns) optIns().set(name, record);
		rmSync(dir, { recursive: true, force: true });
	});
	let command;
	boehsline({ on: () => {}, getCommands: () => [], registerCommand: (_name, options) => (command = options) });
	return {
		command,
		read: () => {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return undefined;
			}
		},
		run: async (args) => {
			const seen = { text: "", level: "", reloads: 0 };
			await command.handler(args, {
				hasUI: false,
				ui: { notify: (text, level) => Object.assign(seen, { text, level }) },
				reload: async () => void seen.reloads++,
			});
			return seen;
		},
	};
}

const labels = (prefix) => completions(prefix).map((item) => item.label);

test("completions: a complete name gets none, a partial one its matches", (t) => {
	setup(t, { on: ["memory"], off: ["botsun-owner", "omlx"] });
	assert.deepEqual(labels("enable bot"), ["botsun-owner"]);
	assert.deepEqual(labels("enable "), ["botsun-owner", "omlx"]);
	assert.deepEqual(labels("enable botsun-owner"), []);
	assert.deepEqual(labels("disable mem"), ["memory"]);
	assert.deepEqual(labels("disable memory"), []);
});

test("completions: a complete name that starts a longer one gets none, whether it is on or off", (t) => {
	setup(t, { off: ["watch", "watchers"] });
	assert.deepEqual(labels("enable watc"), ["watch", "watchers"]);
	assert.deepEqual(labels("enable watch"), []);
	assert.deepEqual(labels("enable watche"), ["watchers"]);
	optIns().get("watch").on = true;
	assert.deepEqual(labels("enable watch"), [], "Enter must not turn watch into watchers");
});

test("completions: config and defaults run as typed, and --force isn't replaced", (t) => {
	setup(t);
	assert.deepEqual(labels("conf"), ["config"]);
	assert.deepEqual(labels("enable"), ["enable"], "still needs a name");
	for (const typed of ["config", "config ", "defaults", "defaults --force"]) assert.deepEqual(labels(typed), [], typed);
});

test("pi's editor: a typed-out command is submitted by the first Enter", async (t) => {
	const { command } = setup(t, { on: ["memory"], off: ["watch", "watchers"] });
	const plain = (text) => text;
	const selectList = { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain };
	for (const line of ["/boehsline enable watch", "/boehsline disable memory", "/boehsline config", "/boehsline defaults --force"]) {
		const editor = new Editor({ requestRender() {}, terminal: { rows: 40, columns: 80 } }, { borderColor: plain, selectList });
		editor.setAutocompleteProvider(new CombinedAutocompleteProvider([{ name: "boehsline", ...command }], tmpdir()));
		const submitted = [];
		editor.onSubmit = (text) => submitted.push(text);
		let listed = false;
		for (const char of line) {
			editor.handleInput(char);
			await new Promise((resolve) => setTimeout(resolve, 2));
			listed ||= editor.isShowingAutocomplete();
		}
		assert.ok(listed, "the list was up while typing");
		editor.handleInput("\r");
		assert.deepEqual(submitted, [line]);
	}
});

test("enable: a known name is written, then pi reloads", async (t) => {
	const { run, read } = setup(t, { off: ["botsun-owner"], file: { enable: [MADE_UP] } });
	const seen = await run("enable botsun-owner");
	assert.equal(seen.reloads, 1);
	assert.deepEqual(JSON.parse(read()).enable, ["botsun-owner", MADE_UP], "a made-up name already there is no obstacle");
});

test("enable: an unknown name writes nothing, doesn't reload, and suggests the closest", async (t) => {
	const { run, read } = setup(t, { off: ["botsun-owner", "omlx"] });
	for (const typed of [MADE_UP, "botsun-owner /reload", "botsun-ownr", "Botsun-Owner"]) {
		const seen = await run(`enable ${typed}`);
		assert.equal(seen.reloads, 0, typed);
		assert.equal(seen.level, "warning");
		assert.ok(seen.text.includes(`"${typed}"`), seen.text);
		assert.match(seen.text, /Did you mean botsun-owner\?/);
		assert.equal(read(), undefined, "no file made");
	}
	assert.doesNotMatch((await run("enable zzzzzzzz")).text, /Did you mean/);
});

test("a made-up name already in the file: enable refuses it, disable removes it", async (t) => {
	const file = `{\n  // mine\n  "enable": ["memory", "${MADE_UP}"]\n}\n`;
	const { run, read } = setup(t, { on: ["memory"], off: ["botsun-owner"], file });
	assert.match((await run("")).text, /Enabled but not found: botsun-owner\/reload \(\/boehsline disable/);
	const refused = await run(`enable ${MADE_UP}`);
	assert.equal(refused.reloads, 0);
	assert.match(refused.text, /disable botsun-owner\/reload removes it/);
	assert.equal(read(), file);
	assert.deepEqual(labels("disable "), ["memory", MADE_UP]);
	assert.deepEqual(labels(`disable ${MADE_UP}`), []);
	const removed = await run(`disable ${MADE_UP}`);
	assert.match(removed.text, /^Removed "botsun-owner\/reload"/);
	assert.equal(removed.reloads, 0);
	assert.equal(read(), '{\n  // mine\n  "enable": ["memory"]\n}\n');
});

test("disable: an unknown name that isn't in the file changes nothing", async (t) => {
	const file = '{"enable":["memory"]}';
	const { run, read } = setup(t, { on: ["memory"], file });
	const seen = await run("disable memry");
	assert.match(seen.text, /Did you mean memory\?/);
	assert.equal(seen.reloads, 0);
	assert.equal(read(), file, "not even reformatted");
});

test("disable: a config that doesn't parse is reported, not called an unknown name", async (t) => {
	const { run, read } = setup(t, { file: "{ nope" });
	const seen = await run(`disable ${MADE_UP}`);
	assert.equal(seen.level, "error");
	assert.match(seen.text, /broken config/);
	assert.equal(read(), "{ nope");
});

test("closestName: nearest wins, nothing near is undefined", () => {
	assert.equal(closestName("watchrs", ["watch", "watchers"]), "watchers");
	assert.equal(closestName("wach", ["watchers", "watch"]), "watch");
	assert.equal(closestName("meeting", ["omlx", "update"]), undefined);
	assert.equal(closestName("x", []), undefined);
	// A short name: no prefix rule, and at most one edit.
	assert.equal(closestName("w", ["watch"]), undefined);
	assert.equal(closestName("ab", ["xy"]), undefined);
	assert.equal(closestName("abcd", ["abxy"]), undefined);
	assert.equal(closestName("wat", ["watch"]), "watch");
	assert.equal(closestName("watchers-extra", ["watchers"]), "watchers");
	assert.equal(closestName("x", ["xy"]), "xy");
});
