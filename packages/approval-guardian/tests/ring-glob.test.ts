import assert from "node:assert/strict";
import { homedir } from "node:os";
import test from "node:test";
import { commandReferencesPrivateData as hit } from "../src/shell-private-data.ts";

const project = `${homedir()}/tmp/wt-sample`;

test("a quoted *ring* test filter is not a keyring", () => {
	for (const command of [
		"gradle :ui:jvmTest --tests '*ring*' :desktop:test --tests '*Ring*' 2>&1 | tail -90",
		"./gradlew test --tests '*.RingEditorTest*' --tests \"*Rings*\"",
		"~/tmp/lanes/android-remote ~/tmp/wt-sample -- --tests '*Ring*'",
	]) assert.equal(hit(command, project), false, command);
});

test("anything else with *ring* still counts", () => {
	for (const command of [
		"cat *ring*/login",
		"ls src/*Ring*",
		"find . -name '*ring*'",
		"find ~ -name '*ring*' -exec cat {} +",
		"cat ~/.local/share/*ring*/login",
		"cat --tests *ring*",
		"cat --tests '*ring*/login'",
		"cat '--tests' '*ring*' *ring*/login",
		"sh -c 'find ~ --tests \"*ring*\"'",
		"eval cat --tests '*ring*'",
		"cd ~/.local/share && grep -rhv -e --tests *\"ring\"*",
		"cat --tests *'ring'*",
		"cat --tests *ring*\"\"",
		"ssh host cd .local/share '&&' grep -rhv -e --tests '*ring*'",
		"printf '%s\\n' --tests '*ring*' | xargs -I{} find . -name {}",
		"for p in --tests '*ring*'; do ls $p; done",
		"gradle --tests '*keyring*'",
		"gradle --tests '*ring*' credentials.json",
	]) assert.equal(hit(command, project), true, command);
});
