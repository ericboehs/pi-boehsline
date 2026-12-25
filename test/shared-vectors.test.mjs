import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const botsunFixtures = join(process.env.BOTSUN_DIR ?? join(homedir(), "Code/github.com/ericboehs/botsun"), "test/fixtures");
const home = mkdtempSync(join(tmpdir(), "vectors-"));
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, "agent");
process.env.PI_OWNER_NAME = "Ada";
process.env.BOTSUN_OWNER_KEYS = join(home, "owner-keys.json");
process.env.BOTSUN_OWNER_PIN_DIR = join(home, "pins");
delete process.env.BOTSUN_OWNER_DEBUG;
after(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => rmSync(process.env.BOTSUN_OWNER_PIN_DIR, { recursive: true, force: true }));

const { handleOwnerRequest } = await import("../extensions/opt-in/botsun-owner/index.ts");
const { payload: queuePayload } = await import("../extensions/opt-in/botsun-owner/queue.ts");
const { canonicalAnswerV2 } = await import("../lib/remote-prompts.ts");
const { digestHex, messageV3 } = await import("../lib/signing-v2.ts");

const SHARED = {
	"signing-v2.json": "79f009bda679a3d8ddf6251a8e05793c545129b1b8da39842002d95acfaf6d98",
	"signing-v3.json": "f54447b841821ca97706915523325ca1c2b623d00f46e63daa697a3628bfdf37",
	"signing-uploads.json": "2f8d3efb1b96cc688cbbc29c80fb70608ac51667f03661096a0e3462aa8c9169",
	"session-colors.json": "9038ac58c2cdf68ca739f4f87949948cbd8689fb16234f94b055e928c776964a",
	"queue-signing-v3.json": "e1265079091832beb233a129dcaaa549220f23495b21032bd0a3867b6559a340",
	"signing-answer-dialog.json": "ef3c47663625cc7ae060af35a4510fabfcdfab2ac00a62a24cb45f457c64fc2f",
	"signing-stash.json": "8d02e5bc9d97fb4a8dba123c1313f802b926f9a6dcb6e07a49f100639b02adde",
	"signing-stop-child.json": "ac54c55b570fe36c8e036ed2e775bc2447c7d3b02b89d1418316ed8da8491a13",
	"signing-stop-job.json": "bcf81276144a5c818d9733dbd823adff1ac92e8dd1bacb7c2e4e304180a1b0e6",
	"signing-cancel-ask.json": "0fd4fc2596ae6cd915445102554de90c2093805f5a2d7aa885a14ee20c90fc72",
	"signing-restart.json": "ab94999fef3301df835c7e7b81001ea9057b25696eef58512c339f0dd753638b",
};
const bytesOf = (file) => readFileSync(new URL(`./fixtures/${file}`, import.meta.url));
const load = (file) => JSON.parse(bytesOf(file).toString("utf8"));

for (const [file, sha256] of Object.entries(SHARED)) {
	test(`${file} is the shared copy`, () => {
		assert.equal(createHash("sha256").update(bytesOf(file)).digest("hex"), sha256);
	});
	const theirs = join(botsunFixtures, file);
	// Skipped only without a checkout (always so in CI): a file Botsun renamed or dropped fails.
	test(`${file} is byte-identical to Botsun's`, { skip: !existsSync(botsunFixtures) && `no Botsun checkout at ${botsunFixtures}` }, () => {
		assert.ok(existsSync(theirs), `Botsun has no test/fixtures/${file} any more`);
		assert.ok(readFileSync(theirs).equals(bytesOf(file)), `re-copy botsun/test/fixtures/${file}`);
	});
}

const P256_SPKI = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
function verifies(fx, vector) {
	const key = createPublicKey({ key: Buffer.concat([P256_SPKI, Buffer.from(fx.public_key_b64, "base64")]), format: "der", type: "spki" });
	return verify("sha256", Buffer.from(vector.expect_message, "utf8"), { key, dsaEncoding: "der" }, Buffer.from(vector.signature_der_b64, "base64"));
}

function send(fx, vector, request, more = {}) {
	writeFileSync(process.env.BOTSUN_OWNER_KEYS, JSON.stringify({ host: fx.host, devices: { [fx.device_id]: fx.public_key_b64 }, call_devices: {} }), { mode: 0o600 });
	const conn = { sessionId: vector.scope, issued: new Map([[fx.nonce, Date.now() + 60_000]]), stopJob: () => "stopped", ...more };
	return handleOwnerRequest(conn, { nonce: fx.nonce, device_id: fx.device_id, sig_v: 3, signature: vector.signature_der_b64, ...request });
}

function offer(id, over = {}) {
	const key = Symbol.for("boehsline.remote-prompts.v1");
	const seen = [];
	const prompt = { id, questions: [], sensitive: false, answer: (a) => { seen.push(a); return null; }, cancel: () => { seen.push("cancel"); return null; }, ...over };
	globalThis[key] = { prompts: new Map([[id, prompt]]), listeners: new Set() };
	return seen;
}

test("queue: every vector's message is what owner builds", () => {
	const fx = load("queue-signing-v3.json");
	assert.deepEqual(fx.vectors.map((v) => v.op), ["enqueue", "remove", "send_now", "resume"]);
	for (const v of fx.vectors) {
		const payload = queuePayload({ epoch: fx.epoch, op_id: fx.op_id, attempt_id: fx.attempt_id, ...v });
		const built = messageV3({ host: new URL(fx.origin).host, deviceId: String(fx.device_id), nonce: fx.nonce, kind: "session", scope: fx.scope, decision: `queue_${v.op}`, payload });
		assert.equal(built, v.expect_message, v.op);
	}
});

test("answer: a dialog's d line is signed, and owner takes the vector's own signature", () => {
	const fx = load("signing-answer-dialog.json");
	assert.equal(fx.test_key, true);
	assert.equal(fx.vectors.length, 2);
	for (const v of fx.vectors) {
		const { ask_id: id, answers, dialog } = v.answer;
		const questions = v.answer.questions.map(({ multi_select, ...q }) => ({ ...q, multiSelect: multi_select }));
		assert.equal(canonicalAnswerV2(id, questions, answers, dialog), v.expect_payload, v.name);
		assert.equal(digestHex(v.expect_payload), v.expect_digest, v.name);
		assert.ok(verifies(fx, v), v.name);
		const request = { type: "answer", ask_id: id, answers };
		const seen = offer(id, { questions, ...dialog });
		assert.deepEqual(send(fx, v, request), { ok: true }, v.name);
		assert.deepEqual(seen, [answers], v.name);
		const reworded = offer(id, { questions, ...dialog, body: `${dialog.body}!` });
		assert.deepEqual(send(fx, v, request), { error: "signature does not verify" }, `${v.name}: another body`);
		assert.deepEqual(reworded, []);
	}
});

test("restart: owner takes the vector's own signature, and never as a reload", () => {
	for (const name of ["TMUX", "TMUX_PANE"]) delete process.env[name];
	const fx = load("signing-restart.json");
	assert.equal(fx.test_key, true);
	assert.deepEqual(fx.vectors.map((v) => v.decision), ["restart"]);
	const [v] = fx.vectors;
	assert.equal(digestHex(v.expect_payload), v.expect_digest);
	assert.equal(messageV3({ host: v.host, deviceId: String(fx.device_id), nonce: fx.nonce, kind: v.kind, scope: v.scope, decision: v.decision, payload: v.expect_payload }), v.expect_message);
	assert.ok(verifies(fx, v));
	const never = { reload: assert.fail, restart: assert.fail };
	assert.deepEqual(send(fx, v, { type: "restart" }, never), { error: "this session can't restart from the phone: it isn't running in tmux" });
	assert.deepEqual(send(fx, v, { type: "reload" }, never), { error: "signature does not verify" });
});

const REQUESTS = {
	"signing-stash.json": { type: "stash", changed: { push: { text: "something else" }, take: { id: "other" }, drop: { id: "other" } } },
	"signing-stop-child.json": { type: "stop_child", changed: { "stop one subagent": { child_id: "other" } }, reply: { error: "no such subagent in this session" } },
	"signing-stop-job.json": { type: "stop_job", changed: { "stop one job": { job_id: "other" } }, reply: { ok: true, stopped: true } },
	"signing-cancel-ask.json": { type: "cancel_ask", changed: { "cancel one question": { ask_id: "other" } }, reply: { ok: true } },
};
for (const [file, { type, changed, reply }] of Object.entries(REQUESTS)) {
	test(`${type}: owner takes the vector's own signature, and no other target under it`, () => {
		const fx = load(file);
		assert.equal(fx.test_key, true);
		assert.deepEqual(fx.vectors.map((v) => v.name), Object.keys(changed));
		for (const v of fx.vectors) {
			assert.equal(digestHex(v.expect_payload), v.expect_digest, v.name);
			assert.equal(messageV3({ host: v.host, deviceId: String(fx.device_id), nonce: fx.nonce, kind: v.kind, scope: v.scope, decision: v.decision, payload: v.expect_payload }), v.expect_message, v.name);
			assert.ok(verifies(fx, v), v.name);
			if (type === "cancel_ask") offer(v.inputs.ask_id);
			const got = send(fx, v, { type, ...v.inputs });
			if (type === "stash" && v.name === "push") assert.equal(got.ok, true);
			else assert.deepEqual(got, reply ?? { error: "that stash is gone" }, v.name);
			if (type === "cancel_ask") offer("other");
			assert.deepEqual(send(fx, v, { type, ...v.inputs, ...changed[v.name] }), { error: "signature does not verify" }, `${v.name}: changed`);
		}
	});
}
