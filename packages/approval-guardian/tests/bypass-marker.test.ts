import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	bypassMarkerDir,
	bypassMarkerPath,
	bypassedDir,
	consumeMatchingBypassMarker,
	forgetBypassMarker,
	readBypassMarkers,
	rememberBypassMarker,
} from "../src/bypass-marker.ts";

const MODULE = pathToFileURL(fileURLToPath(new URL("../src/bypass-marker.ts", import.meta.url))).href;

/** A temp agent dir for one test, restored and removed after. */
function withAgentDir(run: (root: string, agentDir: string) => unknown) {
	const root = mkdtempSync(join(tmpdir(), "guardian-marker-"));
	const agentDir = join(root, "agent");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const finish = () => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	};
	try {
		const result = run(root, agentDir);
		return result instanceof Promise ? result.finally(finish) : (finish(), result);
	} catch (error) {
		finish();
		throw error;
	}
}

const nameOf = (sessionId: string) =>
	`${createHash("sha256").update(sessionId, "utf8").digest("hex")}.json`;

const sessionFile = (root: string, name: string) => {
	const path = join(root, `${name}.jsonl`);
	writeFileSync(path, "");
	return path;
};

const markerNames = () => {
	try {
		return readdirSync(bypassedDir()).filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
	} catch {
		return [];
	}
};

test("one 0600 file per session, named after its sha256, in a 0700 folder", () => {
	withAgentDir((root) => {
		const file = sessionFile(root, "session-a");
		rememberBypassMarker("session-a", file, new Date("2026-01-01T00:00:00.000Z"));
		rememberBypassMarker("session-b", sessionFile(root, "session-b"));

		assert.equal(bypassMarkerPath("session-a"), join(bypassedDir(), nameOf("session-a")));
		assert.deepEqual(markerNames().sort(), [nameOf("session-a"), nameOf("session-b")].sort());
		assert.equal(statSync(bypassMarkerPath("session-a")).mode & 0o777, 0o600);
		assert.equal(statSync(bypassedDir()).mode & 0o777, 0o700);
		const row = JSON.parse(readFileSync(bypassMarkerPath("session-a"), "utf8"));
		assert.deepEqual(row, { sessionId: "session-a", sessionFile: file, at: "2026-01-01T00:00:00.000Z" });
	});
});

test("forgetting or consuming one session leaves every other marker alone", () => {
	withAgentDir((root) => {
		const first = sessionFile(root, "first");
		const second = sessionFile(root, "second");
		rememberBypassMarker("session-a", first);
		rememberBypassMarker("session-b", second);

		assert.equal(consumeMatchingBypassMarker("session-a", first), true);
		assert.equal(existsSync(bypassMarkerPath("session-a")), false, "the consumed marker is gone");
		assert.equal(existsSync(bypassMarkerPath("session-b")), true, "the other session's marker stays");
		assert.deepEqual(Object.keys(readBypassMarkers()), ["session-b"]);

		forgetBypassMarker("session-b");
		assert.deepEqual(readBypassMarkers(), {});
	});
});

test("simultaneous remembers keep every session's marker", async () => {
	await withAgentDir(async (root, agentDir) => {
		const ids = Array.from({ length: 8 }, (_, index) => `parallel-${index}`);
		const script = join(root, "remember.mjs");
		writeFileSync(
			script,
			[
				`import { rememberBypassMarker } from ${JSON.stringify(MODULE)};`,
				"rememberBypassMarker(process.argv[2], process.argv[3]);",
			].join("\n"),
		);
		const files = ids.map((id) => sessionFile(root, id));
		await Promise.all(
			ids.map(
				(id, index) =>
					new Promise<void>((done, fail) => {
						const child = spawn(process.execPath, [script, id, files[index]], {
							env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
							stdio: "ignore",
						});
						child.on("error", fail);
						child.on("exit", (code) =>
							code === 0 ? done() : fail(new Error(`remember exited ${code}`)),
						);
					}),
			),
		);
		assert.deepEqual(Object.keys(readBypassMarkers()).sort(), [...ids].sort(), "none is lost");
	});
});

test("a session file that changed is not consumed, and its marker stays for the right one", () => {
	withAgentDir((root) => {
		const file = sessionFile(root, "session");
		const other = sessionFile(root, "other");
		rememberBypassMarker("session-a", file);

		assert.equal(consumeMatchingBypassMarker("session-a", other), false, "fail closed");
		assert.equal(existsSync(bypassMarkerPath("session-a")), true, "the marker is kept");
		assert.equal(consumeMatchingBypassMarker("session-a", file), true);
	});
});

test("a row moved under another session's name is never that session's marker", () => {
	withAgentDir((root) => {
		const file = sessionFile(root, "session");
		mkdirSync(bypassedDir(), { recursive: true, mode: 0o700 });
		writeFileSync(
			bypassMarkerPath("session-b"),
			`${JSON.stringify({ sessionId: "session-a", sessionFile: file, at: "2026-01-01T00:00:00.000Z" })}\n`,
			{ mode: 0o600 },
		);

		assert.deepEqual(readBypassMarkers(), {}, "the name and the row disagree");
		assert.equal(consumeMatchingBypassMarker("session-b", file), false);
		assert.equal(consumeMatchingBypassMarker("session-a", file), false, "the file is not session-a's either");
	});
});

test("the old one-file marker is removed on the first run", () => {
	withAgentDir(() => {
		mkdirSync(bypassMarkerDir(), { recursive: true, mode: 0o700 });
		const legacy = join(bypassMarkerDir(), "bypassed-sessions.json");
		writeFileSync(legacy, `${JSON.stringify({ "session-a": { sessionFile: "/tmp/a.jsonl", at: "2026-01-01T00:00:00.000Z" } })}\n`);

		assert.deepEqual(readBypassMarkers(), {}, "the old file restores nothing");
		assert.equal(existsSync(legacy), false, "and it is deleted, not left behind");
		assert.doesNotThrow(() => readBypassMarkers(), "a second run with nothing to remove is fine");
	});
});

test("a symlinked marker is never read or followed", () => {
	withAgentDir((root) => {
		const file = sessionFile(root, "session");
		const real = join(root, "real.json");
		writeFileSync(
			real,
			`${JSON.stringify({ sessionId: "session-a", sessionFile: file, at: "2026-01-01T00:00:00.000Z" })}\n`,
		);
		mkdirSync(bypassedDir(), { recursive: true, mode: 0o700 });
		symlinkSync(real, bypassMarkerPath("session-a"));

		assert.deepEqual(readBypassMarkers(), {});
		assert.equal(consumeMatchingBypassMarker("session-a", file), false);
		assert.equal(readFileSync(real, "utf8").length > 0, true, "the link's target is untouched");
	});
});

test("a marker that only fails to open for now is kept, not deleted", () => {
	withAgentDir((root) => {
		const path = bypassMarkerPath("session-a");
		rememberBypassMarker("session-a", sessionFile(root, "first"));
		chmodSync(path, 0o000);
		try {
			// The prune that every remember runs lists the markers again: this one cannot be
			// opened (EACCES), which may only be for as long as the pressure lasts.
			rememberBypassMarker("session-b", sessionFile(root, "second"));
			assert.equal(existsSync(path), true, "a temporary open failure never drops a marker");
		} finally {
			chmodSync(path, 0o600);
		}
	});
});

test("a file that can never be a marker is dropped", () => {
	withAgentDir((root) => {
		const path = bypassMarkerPath("session-a");
		rememberBypassMarker("session-a", sessionFile(root, "first"));
		writeFileSync(path, "not json\n", { mode: 0o600 });
		rememberBypassMarker("session-b", sessionFile(root, "second"));
		assert.equal(existsSync(path), false, "a parse failure is definite: the file goes");
	});
});

test("at most 200 markers are kept, the oldest rows going first", () => {
	withAgentDir((root) => {
		for (let index = 0; index < 205; index++) {
			const id = `old-${String(index).padStart(3, "0")}`;
			rememberBypassMarker(id, sessionFile(root, id), new Date(Date.UTC(2026, 0, 1, 0, 0, index)));
		}
		rememberBypassMarker("newest", sessionFile(root, "newest"), new Date("2026-01-02T00:00:00.000Z"));

		const kept = Object.keys(readBypassMarkers());
		assert.equal(kept.length, 200);
		assert.equal(kept.includes("old-000"), false, "the oldest is dropped");
		assert.equal(kept.includes("old-204"), true);
		assert.equal(kept.includes("newest"), true);
	});
});
