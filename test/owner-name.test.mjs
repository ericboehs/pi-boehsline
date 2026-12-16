import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { after, afterEach, test } from "node:test";

const { _resetOwnerNameCache, ownerName, ownerNameCapitalized } = await import("../lib/owner-name.ts");

const ENV_KEYS = ["PI_OWNER_NAME", "BOTSUN_OWNER_NAME", "USER"];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function restoreEnv() {
	for (const k of ENV_KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
}

/** Stubs the account-name lookup (`id -F` / `getent passwd`) so a test never depends on the machine. */
function stubAccountName(t, full) {
	t.mock.method(childProcess, "execFileSync", (file) => {
		if (file === "id") return `${full}\n`;
		if (file === "getent") return `x:x:1:1:${full},,,:/home/x:/bin/sh\n`;
		throw new Error(`unexpected execFileSync(${file})`);
	});
	syncBuiltinESMExports();
}

afterEach(() => {
	restoreEnv();
	_resetOwnerNameCache();
	syncBuiltinESMExports();
});
after(() => {
	restoreEnv();
	_resetOwnerNameCache();
});

test("PI_OWNER_NAME wins over everything else", (t) => {
	stubAccountName(t, "Account Name");
	process.env.PI_OWNER_NAME = "Ada";
	process.env.BOTSUN_OWNER_NAME = "Grace";
	_resetOwnerNameCache();
	assert.equal(ownerName(), "Ada");
});

test("punctuation alone is not an owner name", () => {
	process.env.PI_OWNER_NAME = "--.'";
	process.env.BOTSUN_OWNER_NAME = "Ada";
	assert.equal(ownerName(), "Ada");
});

test("quiet import does not query the account name", async (t) => {
	delete process.env.PI_OWNER_NAME;
	delete process.env.BOTSUN_OWNER_NAME;
	stubAccountName(t, "Ada");
	await import("../extensions/quiet/index.ts");
	assert.equal(childProcess.execFileSync.mock.callCount(), 0);
});

test("an override with a space is invalid and falls through, as in Botsun", (t) => {
	stubAccountName(t, "Account Name");
	process.env.PI_OWNER_NAME = "Ada Lovelace";
	process.env.BOTSUN_OWNER_NAME = "Grace Hopper";
	_resetOwnerNameCache();
	assert.equal(ownerName(), "Account");
});

test("a control character, an empty GECOS field or a missing field 4 falls back", (t) => {
	delete process.env.PI_OWNER_NAME;
	process.env.BOTSUN_OWNER_NAME = "Ada\u0007";
	t.mock.method(childProcess, "execFileSync", (file) => (file === "id" ? "\n" : "x:x:1:1\n"));
	syncBuiltinESMExports();
	_resetOwnerNameCache();
	assert.equal(ownerName(), "the user");
});

test("BOTSUN_OWNER_NAME is used when PI_OWNER_NAME is unset", (t) => {
	stubAccountName(t, "Account Name");
	delete process.env.PI_OWNER_NAME;
	process.env.BOTSUN_OWNER_NAME = "Grace";
	_resetOwnerNameCache();
	assert.equal(ownerName(), "Grace");
});

test("an invalid PI_OWNER_NAME falls through to BOTSUN_OWNER_NAME", (t) => {
	stubAccountName(t, "Account Name");
	process.env.PI_OWNER_NAME = "<script>123";
	process.env.BOTSUN_OWNER_NAME = "Pepper";
	_resetOwnerNameCache();
	assert.equal(ownerName(), "Pepper");
});

test("falls through to the account's full name, first word only", (t) => {
	stubAccountName(t, "Pepper Potts");
	delete process.env.PI_OWNER_NAME;
	delete process.env.BOTSUN_OWNER_NAME;
	_resetOwnerNameCache();
	assert.equal(ownerName(), "Pepper");
});

test("falls back to \"the user\" when nothing resolves", (t) => {
	t.mock.method(childProcess, "execFileSync", () => {
		throw new Error("no such user");
	});
	syncBuiltinESMExports();
	delete process.env.PI_OWNER_NAME;
	delete process.env.BOTSUN_OWNER_NAME;
	_resetOwnerNameCache();
	assert.equal(ownerName(), "the user");
	assert.equal(ownerNameCapitalized(), "The user");
});

test("ownerNameCapitalized leaves a real name alone", (t) => {
	stubAccountName(t, "Account Name");
	process.env.PI_OWNER_NAME = "ada";
	_resetOwnerNameCache();
	assert.equal(ownerNameCapitalized(), "ada");
});

test("caches across calls until reset", (t) => {
	stubAccountName(t, "Account Name");
	process.env.PI_OWNER_NAME = "Ada";
	_resetOwnerNameCache();
	assert.equal(ownerName(), "Ada");
	process.env.PI_OWNER_NAME = "Grace";
	assert.equal(ownerName(), "Ada", "still cached");
	_resetOwnerNameCache();
	assert.equal(ownerName(), "Grace");
});

test("a name with an apostrophe, hyphen or period is valid", (t) => {
	stubAccountName(t, "Account Name");
	process.env.PI_OWNER_NAME = "D'Arcy-Jones.";
	_resetOwnerNameCache();
	assert.equal(ownerName(), "D'Arcy-Jones.");
});

test("a name over 40 characters is invalid and falls through", (t) => {
	stubAccountName(t, "Account Name");
	process.env.PI_OWNER_NAME = "a".repeat(41);
	delete process.env.BOTSUN_OWNER_NAME;
	_resetOwnerNameCache();
	assert.equal(ownerName(), "Account");
});
