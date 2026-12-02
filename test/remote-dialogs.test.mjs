import assert from "node:assert/strict";
import { test } from "node:test";
import { denyOption, installRemoteDialogs, toolSummary } from "../lib/remote-dialogs.ts";
import { openPrompts } from "../lib/remote-prompts.ts";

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

test("a confirm is Yes and No", async () => {
	const { ui } = fakeUi();
	const restore = installRemoteDialogs(ui, { live: () => true });
	try {
		const answer = ui.confirm("Run it?", "rm -rf build");
		await tick();
		const [prompt] = openPrompts();
		assert.equal(prompt.kind, "confirm");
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
		assert.deepEqual(prompt.questions[0].options, []);
		assert.equal(prompt.answer([{ picks: [], text: "dialogs" }]), null);
		assert.equal(await answer, "dialogs");
	} finally {
		restore();
	}
});

test("a dialog raised by a tool is an approval, with the call in its body", async () => {
	const { ui } = fakeUi();
	const tool = { name: "bash", input: { command: "git  push  origin dialogs" } };
	const restore = installRemoteDialogs(ui, { live: () => true, currentTool: () => tool });
	try {
		const answer = ui.select("Allow this command?", options);
		await tick();
		const [prompt] = openPrompts();
		assert.equal(prompt.kind, "approval");
		assert.equal(prompt.body, "bash git push origin dialogs");
		assert.equal(prompt.destructive, 2);
		assert.equal(prompt.answer([{ picks: [0] }]), null);
		assert.equal(await answer, "Approve once");
	} finally {
		restore();
	}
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

test("a tool's args summary and the deny option", () => {
	assert.equal(toolSummary({ name: "bash", input: { command: "ls -la" } }), "bash ls -la");
	assert.equal(toolSummary({ name: "read", input: { path: "/tmp/x" } }), "read /tmp/x");
	assert.equal(toolSummary({ name: "custom", input: { a: 1 } }), 'custom {"a":1}');
	assert.equal(toolSummary({ name: "custom" }), "custom");
	assert.equal(denyOption(options), 2);
	assert.equal(denyOption(["Yes", "No"]), 1);
	assert.equal(denyOption(["Approve", "Always"]), undefined);
	assert.deepEqual(one(["Deny"]), [{ question: "Deploy?", options: [{ label: "Deny" }] }]);
});
