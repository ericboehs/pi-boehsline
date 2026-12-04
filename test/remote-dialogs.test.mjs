import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { denyOption, installRemoteDialogs, toolSummary } from "../lib/remote-dialogs.ts";
import { cleanBody, openPrompts } from "../lib/remote-prompts.ts";

const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function settled() {
	let resolve;
	const promise = new Promise((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function fakeUi() {
	const calls = [];
	const dialog = (kind, answer, cancelled) => (title, options, opts) => {
		const call = { kind, title, options, opts, answer, cancelled, done: settled() };
		calls.push(call);
		return new Promise((resolve) => {
			call.resolve = resolve;
			opts?.signal?.addEventListener("abort", () => resolve(cancelled), { once: true });
			call.done.resolve(call);
		});
	};
	const ui = {
		select: dialog("select", "one", undefined),
		confirm: dialog("confirm", true, false),
		input: dialog("input", "typed", undefined),
	};
	return { ui, calls };
}

const tick = () => new Promise((r) => setImmediate(r));

const options = ["Approve once", "Always", "Deny"];
const one = (label) => [{ question: "Deploy?", options: label.map((l) => ({ label: l })) }];

test("a select goes to the phone while connected, and its answer wins", async () => {
	const { ui, calls } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		const answer = ui.select("Deploy?", options);
		await tick();
		assert.equal(calls.length, 1);
		const [prompt] = openPrompts();
		assert.equal(prompt.kind, "select");
		assert.deepEqual(prompt.questions, [{ question: "Deploy?", options: options.map((label) => ({ label })) }]);
		assert.ok(prompt.cancel, "a dialog is cancellable");
		assert.equal(prompt.sensitive, true, "a select from a tool's gate takes no call key and no spoken yes");
		assert.equal(prompt.answer([{ picks: [2] }]), null);
		assert.equal(await answer, "Deny");
		assert.deepEqual(openPrompts(), []);
		assert.equal(calls[0].opts.signal.aborted, true, "the TUI dialog was dismissed");
	} finally {
		restore();
	}
});

test("the TUI's own answer wins, and clears the phone's card", async () => {
	const { ui, calls } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		const answer = ui.select("Deploy?", options);
		await tick();
		assert.equal(openPrompts().length, 1);
		calls[0].resolve("Always");
		assert.equal(await answer, "Always");
		assert.deepEqual(openPrompts(), []);
	} finally {
		restore();
	}
});

test("without a connection the dialog is the TUI's alone, untouched", async () => {
	const { ui, calls } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => false });
	try {
		const signal = new AbortController().signal;
		const answer = ui.select("Deploy?", options, { signal });
		await tick();
		assert.deepEqual(openPrompts(), []);
		assert.equal(calls[0].opts.signal, signal);
		calls[0].resolve("Approve once");
		assert.equal(await answer, "Approve once");
	} finally {
		restore();
	}
});

test("the phone's Cancel dismisses the dialog as Esc does", async () => {
	const { ui, calls } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		const picked = ui.select("Deploy?", options);
		await tick();
		assert.equal(openPrompts()[0].cancel(), null);
		assert.equal(await picked, undefined);
		assert.equal(calls[0].opts.signal.aborted, true);
		assert.deepEqual(openPrompts(), []);
		const confirmed = ui.confirm("Deploy?", "to production");
		await tick();
		assert.equal(openPrompts()[0].cancel(), null);
		assert.equal(await confirmed, false);
		assert.equal(calls[1].opts.signal.aborted, true);
		assert.deepEqual(openPrompts(), []);
	} finally {
		restore();
	}
});

test("a confirm is Yes and No, and its message is the card's body", async () => {
	const { ui } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		const answer = ui.confirm("Run it?", "rm -rf build");
		await tick();
		const [prompt] = openPrompts();
		assert.equal(prompt.kind, "confirm");
		assert.equal(prompt.body, "rm -rf build");
		assert.equal(prompt.sensitive, true, "every dialog routed to the phone is sensitive");
		assert.deepEqual(prompt.questions[0].options, [{ label: "Yes" }, { label: "No" }]);
		assert.equal(prompt.answer([{ picks: [1] }]), null);
		assert.equal(await answer, false);
	} finally {
		restore();
	}
});

test("an input takes a typed answer", async () => {
	const { ui } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		const answer = ui.input("Branch name?", "feature/");
		await tick();
		const [prompt] = openPrompts();
		assert.equal(prompt.kind, "input");
		assert.equal(prompt.sensitive, true);
		assert.deepEqual(prompt.questions[0].options, []);
		assert.equal(prompt.answer([{ picks: [], text: "dialogs" }]), null);
		assert.equal(await answer, "dialogs");
	} finally {
		restore();
	}
});

test("a dialog raised by a tool is a sensitive approval, with the call in its body", async () => {
	const { ui } = fakeUi();
	const tool = { name: "bash", input: { command: "git  push  origin dialogs" } };
	const restore = installRemoteDialogs(ui, { live: () => true, tools: () => [tool] });
	try {
		const answer = ui.select("Allow this command?", options);
		await tick();
		const [prompt] = openPrompts();
		assert.equal(prompt.kind, "approval");
		assert.equal(prompt.body, "bash git push origin dialogs");
		assert.equal(prompt.destructive, 2);
		assert.equal(prompt.sensitive, true, "no call key, no spoken yes, no lock screen");
		assert.equal(prompt.answer([{ picks: [0] }]), null);
		assert.equal(await answer, "Approve once");
	} finally {
		restore();
	}
});

test("two calls in flight are still a sensitive approval, and its body names both", async () => {
	const { ui } = fakeUi();
	const tools = [
		{ name: "bash", input: { command: "ls" } },
		{ name: "bash", input: { command: "rm -rf build" } },
	];
	const restore = installRemoteDialogs(ui, { live: () => true, tools: () => tools });
	try {
		const answer = ui.select("Allow which one?", ["Approve", "Deny"]);
		await tick();
		const [prompt] = openPrompts();
		assert.equal(prompt.kind, "approval", "a call is in flight, so it gates one");
		assert.equal(prompt.body, "bash ls\nbash rm -rf build");
		assert.equal(prompt.destructive, 1);
		assert.equal(prompt.sensitive, true, "no call key, no spoken yes");
		assert.equal(prompt.answer([{ picks: [1] }]), null);
		assert.equal(await answer, "Deny");
	} finally {
		restore();
	}
});

test("a confirm's own message comes after the call it gates still in the body", async () => {
	const { ui } = fakeUi();
	const tool = { name: "bash", input: { command: "git push origin dialogs" } };
	const restore = installRemoteDialogs(ui, { live: () => true, tools: () => [tool] });
	try {
		const answer = ui.confirm("Run it?", "x".repeat(2000));
		await tick();
		const [prompt] = openPrompts();
		assert.equal(prompt.kind, "approval");
		assert.ok(prompt.body.startsWith("bash git push origin dialogs\n"), "the call is never the part cut off");
		prompt.answer([{ picks: [1] }]);
		assert.equal(await answer, false);
	} finally {
		restore();
	}
});

test("a tool's summary is one line, cleaned of controls and bidi marks", async () => {
	const { ui } = fakeUi();
	const tool = { name: "bash", input: { command: "rm \u202E-x\u200B \u0000/tmp\u009B\u2066\nsecond line" } };
	const restore = installRemoteDialogs(ui, { live: () => true, tools: () => [tool] });
	try {
		ui.select("Allow this command?", options);
		await tick();
		assert.equal(openPrompts()[0].body, "bash rm -x /tmp second line", "no bidi, no controls, no newline");
		openPrompts()[0].cancel();
	} finally {
		restore();
	}
});

test("only an option that says it refuses is the deny", async () => {
	const { ui } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true, tools: () => [{ name: "bash", input: { command: "ls" } }] });
	try {
		const answer = ui.select("Allow?", ["Allow", "Allow always"]);
		await tick();
		const [prompt] = openPrompts();
		assert.equal(prompt.kind, "approval");
		assert.equal("destructive" in prompt, false, "nothing here refuses, so nothing is painted as the deny");
		prompt.answer([{ picks: [0] }]);
		assert.equal(await answer, "Allow");
	} finally {
		restore();
	}
});

test("a caller that is already aborted isn't offered a card", async () => {
	const { ui, calls } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		const ctl = new AbortController();
		ctl.abort();
		const answer = ui.select("Deploy?", options, { signal: ctl.signal });
		assert.deepEqual(openPrompts(), []);
		assert.equal(calls[0].opts.signal, ctl.signal);
		calls[0].resolve(undefined);
		assert.equal(await answer, undefined);
	} finally {
		restore();
	}
});

test("a dialog's body is bound by the answer's signature, and nothing else moves", async () => {
	const { canonicalAnswerV2 } = await import("../lib/remote-prompts.ts");
	const questions = [{ question: "Deploy?", options: [{ label: "Yes" }, { label: "No" }] }];
	const answers = [{ picks: [0] }];
	const plain = canonicalAnswerV2("q-1", questions, answers);
	assert.equal(plain, ["botsun-answer-v2", "q-1", `q0 ${sha(questions[0].question)} 0`, `o0.0 ${sha("Yes")} ${sha("")}`, `o0.1 ${sha("No")} ${sha("")}`, `a0 0 ${sha("")}`].join("\n"));
	const withBody = canonicalAnswerV2("q-1", questions, answers, { kind: "approval", body: "bash git push" });
	assert.equal(withBody, plain.replace("q-1\n", `q-1\nd approval ${sha("bash git push")}\n`), "the d line, right under the id");
	assert.notEqual(canonicalAnswerV2("q-1", questions, answers, { kind: "approval", body: "bash git push --force" }), withBody);
	assert.equal(canonicalAnswerV2("q-1", questions, answers, {}), plain, "no body: the payload it always was");
});

test("a dialog raised inside another one stays in the TUI", async () => {
	const { ui, calls } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		const outer = ui.select("Deploy?", options);
		await tick();
		const inner = ui.input("Custom answer:");
		await tick();
		assert.equal(openPrompts().length, 1);
		assert.equal(openPrompts()[0].questions[0].question, "Deploy?");
		calls[1].resolve("typed");
		assert.equal(await inner, "typed");
		calls[0].resolve("Deny");
		assert.equal(await outer, "Deny");
	} finally {
		restore();
	}
});

test("the caller's abort still dismisses the dialog, and the card goes", async () => {
	const { ui, calls } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		const ctl = new AbortController();
		const answer = ui.select("Deploy?", options, { signal: ctl.signal });
		await tick();
		ctl.abort();
		assert.equal(await answer, undefined);
		assert.equal(calls[0].opts.signal.aborted, true);
		assert.deepEqual(openPrompts(), []);
	} finally {
		restore();
	}
});

test("restore puts the TUI's own dialogs back", async () => {
	const { ui } = fakeUi();
	const select = ui.select;
	const restore = installRemoteDialogs(ui, { live: () => true });
	installRemoteDialogs(ui, { live: () => false });
	assert.notEqual(ui.select, select, "the newest install replaced the last");
	restore();
	assert.equal(ui.select, select);
});

test("a question's bidi and a label's newline are cleaned before the card", async () => {
	const { ui } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true, tools: () => [{ name: "bash", input: { command: "git push" } }] });
	try {
		const picked = ui.select("Deploy \u202Eto prod\nnow?\u2028", ["Once\r", "Al\u200Bways\n", "Deny\u0007"]);
		await tick();
		const [prompt] = openPrompts();
		assert.equal(prompt.questions[0].question, "Deploy to prod now?", "no bidi override, no newline, no line separator");
		assert.deepEqual(prompt.questions[0].options, [{ label: "Once" }, { label: "Always" }, { label: "Deny" }]);
		assert.equal(prompt.destructive, 2, "the deny is still the deny once its control is gone");
		assert.equal(prompt.answer([{ picks: [0] }]), null);
		assert.equal(await picked, "Once\r", "the TUI's own labels are untouched");
	} finally {
		restore();
	}
});

test("a body's tab and lone CR are spacing, CRLF is a newline, and invisible marks are dropped", () => {
	assert.equal(cleanBody("rm\t-rf\t/tmp\rx"), "rm -rf /tmp x");
	assert.equal(cleanBody("one\r\ntwo"), "one\ntwo");
	assert.equal(cleanBody("a\u2028b\u2029c"), "a b c");
	assert.equal(cleanBody("a\u200Bb\u202Ec"), "abc", "no space where a mark was deleted");
});

test("a cleaned question and label sign the same on the card as in the session", async () => {
	const { canonicalAnswerV2 } = await import("../lib/remote-prompts.ts");
	const { ui } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		ui.select("Deploy \u202Eto prod\nnow?", ["Approve\n", "Deny"]);
		await tick();
		const [prompt] = openPrompts();
		const answers = [{ picks: [0] }];
		assert.deepEqual(prompt.questions, [{ question: "Deploy to prod now?", options: [{ label: "Approve" }, { label: "Deny" }] }],
			"the card carries the cleaned text");
		const signed = canonicalAnswerV2(prompt.id, prompt.questions, answers);
		assert.deepEqual(signed.split("\n").slice(2, 4), [`q0 ${sha("Deploy to prod now?")} 0`, `o0.0 ${sha("Approve")} ${sha("")}`],
			"and signs the cleaned text");
		const raw = canonicalAnswerV2(prompt.id, [{ question: "Deploy \u202Eto prod\nnow?", options: [{ label: "Approve\n" }, { label: "Deny" }] }], answers);
		assert.notEqual(raw, signed, "the uncleaned text is not what was signed");
		prompt.cancel();
	} finally {
		restore();
	}
});

test("a tool's args summary: one line of it, cut with an ellipsis, and the deny option", () => {
	assert.equal(toolSummary({ name: "bash", input: { command: "ls -la" } }), "bash ls -la");
	assert.equal(toolSummary({ name: "read", input: { path: "/tmp/x" } }), "read /tmp/x");
	assert.equal(toolSummary({ name: "custom", input: { a: 1 } }), 'custom {"a":1}');
	assert.equal(toolSummary({ name: "edit", input: { path: "/x/a.rb", oldText: "a", newText: "b" } }),
		'edit /x/a.rb {"oldText":"a","newText":"b"}', "the arguments after the first key are shown too");
	assert.equal(toolSummary({ name: "", input: { command: "ls" } }), "tool ls", "a nameless tool still names itself");
	assert.equal(toolSummary({ name: "" }), "tool");
	assert.equal(toolSummary({ name: "custom" }), "custom");
	const ring = {};
	ring.self = ring;
	assert.equal(toolSummary({ name: "custom", input: ring }), "custom <unserializable arguments>",
		"a circular input is named, not silently dropped");
	assert.equal(toolSummary({ name: "bash", input: { command: "ls", n: 1n } }), "bash ls <unserializable arguments>",
		"a BigInt in the rest still shows the command and says the rest could not be shown");
	const longEdit = toolSummary({ name: "edit", input: { path: "/x/a.rb", oldText: "a", newText: "b".repeat(1000) } });
	assert.equal(longEdit.length, 400, "the rest of the arguments are cut too");
	assert.ok(longEdit.endsWith("\u2026"));
	const long = toolSummary({ name: "bash", input: { command: "x".repeat(1000) } });
	assert.equal(long.length, 400);
	assert.ok(long.endsWith("\u2026"), "a cut summary says so");
	assert.equal(denyOption(options), 2);
	assert.equal(denyOption(["\u200BDeny", "Approve"]), 0, "a zero-width mark before Deny is cleaned first, so it is still the deny");
	assert.equal(denyOption(["Yes", "No"]), 1);
	assert.equal(denyOption(["Approve", "Always"]), undefined);
	assert.equal(denyOption(["Skip", "Stop"]), undefined, "words that may approve aren't the deny");
	assert.deepEqual(one(["Deny"]), [{ question: "Deploy?", options: [{ label: "Deny" }] }]);
});
