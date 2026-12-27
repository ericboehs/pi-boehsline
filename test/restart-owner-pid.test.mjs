import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const SCRIPT = fileURLToPath(new URL("../bin/pi-restart-all", import.meta.url));
const REFUSED = /isn't running that idle pi any more: nothing restarted/;
const which = (name) => spawnSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const TOOLS = { tmux: which("tmux"), jq: which("jq") };
const noTmux = Object.values(TOOLS).some((found) => !found) && "needs tmux and jq";
if (process.env.CI) test("CI has tmux and jq, so nothing below is skipped", () => assert.equal(noTmux, false));

function executable(file, text) {
	writeFileSync(file, text, { mode: 0o755 });
	chmodSync(file, 0o755);
}

async function until(check, what, ms = 20_000) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (check()) return;
	assert.fail(`timed out: ${what}`);
}

/** One live "pi" (an orphan sleep, so SIGUSR2 ends it) with its record, and a fake tmux and ps that know its pane. */
async function fake(t, { tmux = "" } = {}) {
	const root = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-owner-pid-")));
	const state = path.join(root, "state");
	const live = path.join(state, "pi-restart", "live");
	mkdirSync(live, { recursive: true, mode: 0o700 });
	chmodSync(live, 0o700);
	const socket = path.join(root, "tmux.sock");
	const server = createServer(() => {});
	await new Promise((done) => server.listen(socket, done));
	const pid = Number(spawnSync("/bin/bash", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout);
	const session = path.join(root, "session.jsonl");
	writeFileSync(session, "{}\n");
	const bin = path.join(root, "bin");
	mkdirSync(bin);
	const log = path.join(root, "tmux.log");
	const file = path.join(live, `${pid}.json`);
	executable(path.join(bin, "tmux"), `#!/bin/bash
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *run-shell*) [ ! -e '${root}/no-server' ] ;;
  *'#{pid}'*) ! kill -0 ${pid} 2>/dev/null && [ -e '${root}/after' ] && cat '${root}/after' && exit 0; echo "$(cat '${root}/server' 2>/dev/null || echo 77) %12 /dev/ttys999" ;;
  *pane_tty*) echo /dev/ttys999 ;;
  *session_name*) ${tmux || ":"}; printf 'code\\tbotsun\\n' ;;
  *) exit 1 ;;
esac
`);
	executable(path.join(bin, "ps"), `#!/bin/bash
case "$*" in
  *args=*) cat '${root}/title' 2>/dev/null || echo pi ;;
  *tty=*) echo ttys999 ;;
  *lstart=*) cat '${root}/start' 2>/dev/null || echo 'Thu Dec 24 23:00:00 2026' ;;
  *) exit 1 ;;
esac
`);
	const base = { pid, sessionFile: session, cwd: root, pane: "%12", socket, bypass: false, idle: true, at: "" };
	const record = (over = {}) => writeFileSync(file, JSON.stringify({ ...base, ...over }), { mode: 0o600 });
	record();
	const env = { HOME: root, PATH: `${bin}:${path.dirname(TOOLS.jq || "/usr/bin/jq")}:/usr/bin:/bin`, XDG_STATE_HOME: state, SHELL: "/bin/bash" };
	const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
	t.after(async () => {
		if (alive()) process.kill(pid, "SIGKILL");
		await new Promise((done) => server.close(done));
		rmSync(root, { recursive: true, force: true });
	});
	return {
		root, state, live, socket, pid, session, file, record, alive, env, log,
		tmuxCalls: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
		run: (args, more = {}) => spawnSync(SCRIPT, args, { encoding: "utf8", timeout: 30_000, env: { ...env, ...more } }),
		narrow: (args = [], more) => spawnSync(SCRIPT, ["--only", "%12", "--owner-pid", String(pid), ...args], { encoding: "utf8", timeout: 30_000, env: { ...env, ...more } }),
	};
}

test("--owner-pid takes a pid, needs --only, and goes with nothing that redirects a restart", async (t) => {
	const f = await fake(t);
	const refused = (args, why) => {
		const { status, stderr } = f.run(args);
		assert.notEqual(status, 0, args.join(" "));
		assert.match(stderr, why, args.join(" "));
	};
	for (const bad of ["x", "0", "-1", "1 2", "12345678901", "%12"]) refused(["--only", "%12", "--owner-pid", bad], /takes a process id/);
	refused(["--only", "%12", "--owner-pid", ""], /needs a process id/);
	refused(["--only", "%12", "--owner-pid"], /needs a process id/);
	refused(["--owner-pid", String(f.pid)], /needs --only/);
	for (const extra of [["--session", f.session], ["--session", f.session, "--cd", f.root], ["--reload-old"]]) {
		refused(["--only", "%12", "--owner-pid", String(f.pid), ...extra], /can't be combined/);
	}
	assert.equal(f.tmuxCalls(), "", "no tmux call");
	assert.equal(f.alive(), true);
});

test("temporary owner argv selects its own server when pane numbers coincide", async t => {
	const f = await fake(t);
	const other = await fake(t);
	copyFileSync(other.file, path.join(f.live, `${other.pid}.json`));
	const source = readFileSync(new URL("../extensions/opt-in/botsun-owner/index.ts", import.meta.url), "utf8");
	const body = source.match(/function spawnRestartAll[^\{]+\{([\s\S]+?)\n\}/)[1];
	let args;
	Function("spawn", "RESTART_ALL", "process", "pane", body)((_, argv) => { args = argv; return { on() {}, unref() {} }; }, SCRIPT, { pid: f.pid }, "%12");
	const { stdout } = f.run([...args, "--dry-run"], { TMUX: `${f.socket},77,0` });
	assert.match(stdout, new RegExp(`would restart pid ${f.pid},`));
	assert.doesNotMatch(stdout, /more than one record/);
	assert.ok(!f.tmuxCalls().includes(other.socket));
});

test("--owner-pid --dry-run names that pi's session", async (t) => {
	const f = await fake(t);
	const { status, stdout, stderr } = f.narrow(["--dry-run"]);
	assert.equal(status, 0, stdout + stderr);
	assert.match(stdout, new RegExp(`would restart pid ${f.pid}, resume session\\.jsonl`));
	assert.equal(f.alive(), true);
});

const RECORDS = {
	"another pane": (f) => f.record({ pane: "%13" }),
	"another pid": (f) => f.record({ pid: f.pid + 1 }),
	"no socket there": (f) => f.record({ socket: path.join(f.root, "gone.sock") }),
	"on its way out": (f) => f.record({ exiting: true }),
	"running a turn": (f) => f.record({ idle: false }),
	"no word on idle": (f) => f.record({ idle: undefined }),
	"no session file": (f) => rmSync(f.session),
	"a session path that isn't absolute": (f) => f.record({ sessionFile: "session.jsonl" }),
	"a session path with a newline": (f) => { writeFileSync(path.join(f.root, "a\nb"), ""); f.record({ sessionFile: path.join(f.root, "a\nb") }); },
	"no record": (f) => rmSync(f.file),
	"a record behind a symlink": (f) => { copyFileSync(f.file, path.join(f.root, "real.json")); rmSync(f.file); symlinkSync(path.join(f.root, "real.json"), f.file); },
	"a record others can write": (f) => chmodSync(f.file, 0o620),
	"a folder others can write": (f) => chmodSync(f.live, 0o722),
	"a record too long": (f) => f.record({ at: "x".repeat(70_000) }),
	"another process under that pid": (f) => writeFileSync(path.join(f.root, "title"), "vim\n"),
};
for (const [name, change] of Object.entries(RECORDS)) {
	test(`--owner-pid refuses: ${name}`, async (t) => {
		const f = await fake(t);
		change(f);
		for (const args of [["--foreground"], ["--dry-run"], []]) {
			const { status, stdout, stderr } = f.narrow(args);
			assert.equal(status, 1, stdout + stderr);
			assert.match(stdout + stderr, REFUSED);
		}
		assert.doesNotMatch(f.tmuxCalls(), /run-shell|send-keys|new-window|respawn/);
		assert.equal(f.alive(), true);
	});
}

test("--owner-pid refuses a pi whose tmux isn't the one it is asked from", async (t) => {
	const f = await fake(t);
	const { status, stderr } = f.narrow([], { TMUX: "/tmp/other.sock,1,0" });
	assert.equal(status, 1);
	assert.match(stderr, REFUSED);
	assert.equal(f.narrow([], { TMUX: `${f.socket},1,0` }).status, 0);
});

test("two pis in one pane: --only alone skips, --owner-pid never picks the other", async (t) => {
	const f = await fake(t);
	const other = Number(spawnSync("/bin/bash", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout);
	t.after(() => { try { process.kill(other, "SIGKILL"); } catch {} });
	writeFileSync(path.join(f.live, `${other}.json`), JSON.stringify({ ...JSON.parse(readFileSync(f.file, "utf8")), pid: other }), { mode: 0o600 });
	assert.match(f.run(["--dry-run", "--only", "%12"]).stdout, /more than one record, skipped/);
	const { stdout } = f.narrow(["--dry-run"]);
	assert.match(stdout, new RegExp(`would restart pid ${f.pid},`));
	assert.doesNotMatch(stdout, new RegExp(String(other)));
	rmSync(f.file);
	assert.match(f.narrow(["--dry-run"]).stderr, REFUSED);
	assert.ok(existsSync(path.join(f.live, `${other}.json`)));
});

test("--owner-pid hands over to that pi's own tmux server, bound to what it checked, and only there", async (t) => {
	const f = await fake(t);
	assert.equal(f.narrow([], { BASH_ENV: "/nonexistent" }).status, 0);
	const call = f.tmuxCalls().split("\n").find((line) => line.includes("run-shell"));
	assert.ok(call.startsWith(`-S ${f.socket} run-shell -b env -i `), call);
	assert.match(call, new RegExp(`--foreground --only %12 --owner-pid ${f.pid} `));
	assert.match(call, /PI_RESTART_BOUND=\d+:/);
	assert.doesNotMatch(call, /BASH_ENV/);
	writeFileSync(path.join(f.root, "no-server"), "");
	const { status, stderr } = f.narrow();
	assert.equal(status, 1);
	assert.match(stderr, /couldn't hand the restart to tmux/);
	await sleep(300);
	assert.equal(f.alive(), true, "no other way is tried");
});

async function bound(f) {
	assert.equal(f.narrow().status, 0);
	return /PI_RESTART_BOUND=(\S+)/.exec(f.tmuxCalls())[1].replaceAll("\\", "");
}
const CHANGES = {
	"another conversation": (f) => { const next = path.join(f.root, "next.jsonl"); writeFileSync(next, "{}\n"); f.record({ sessionFile: next }); },
	"the pid was given to a new process": (f) => writeFileSync(path.join(f.root, "start"), "Thu Dec 24 23:59:00 2026\n"),
	"the tmux server was replaced": (f) => writeFileSync(path.join(f.root, "server"), "78\n"),
};
for (const [name, change] of Object.entries(CHANGES)) {
	test(`--owner-pid gives up between the check and the act: ${name}`, async (t) => {
		const f = await fake(t);
		const env = { PI_RESTART_BOUND: await bound(f) };
		change(f);
		const { status, stdout } = f.narrow(["--foreground"], env);
		assert.equal(status, 1, stdout);
		assert.match(stdout, REFUSED);
		assert.equal(f.alive(), true);
	});
}

test("--owner-pid never acts late, nor on words it didn't write", async (t) => {
	const f = await fake(t);
	const text = await bound(f);
	const old = text.replace(/^\d+/, (at) => String(Number(at) - 60));
	for (const value of [old, "", "x", "9:9", text.replace(/^\d+/, "")]) {
		const { status, stdout } = f.narrow(["--foreground"], { PI_RESTART_BOUND: value });
		assert.equal(status, 1, `${value}: ${stdout}`);
		assert.match(stdout, REFUSED);
	}
});

test("--owner-pid looks once more right before the signal", async (t) => {
	const f = await fake(t, { tmux: 'for r in "$XDG_STATE_HOME"/pi-restart/live/*.json; do /usr/bin/sed -i.bak \'s/"idle":true/"idle":false/\' "$r"; rm -f "$r.bak"; done' });
	const { stdout } = f.narrow(["--foreground", "--wait", "3"]);
	assert.match(stdout, REFUSED);
	assert.doesNotMatch(stdout, /asking pid/);
	assert.equal(f.alive(), true);
});

test("--owner-pid counts its fifteen seconds from its own start, and again right before the signal", async (t) => {
	const f = await fake(t, { tmux: 'touch "$HOME/late"' });
	executable(path.join(f.root, "bin", "date"), `#!/bin/bash
case "$*" in
  +%s) echo $((1800000000 + $(cat '${f.log}' 2>/dev/null | wc -l) + $([ -e '${f.root}/late' ] && echo 60 || echo 0))) ;;
  *) exec /bin/date "$@" ;;
esac
`);
	const env = { PI_RESTART_BOUND: await bound(f) };
	assert.match(env.PI_RESTART_BOUND, /^1800000000:/);
	writeFileSync(f.log, "");
	const { stdout } = f.narrow(["--foreground", "--wait", "3"], env);
	assert.match(stdout, REFUSED);
	assert.doesNotMatch(stdout, /asking pid/);
	assert.equal(f.alive(), true);
});

test("--owner-pid waits a day for a pi that was asked, --only alone fifteen minutes as before", async (t) => {
	const f = await fake(t);
	assert.equal(f.narrow().status, 0);
	assert.match(f.tmuxCalls(), / --wait 86400 /);
	assert.equal(f.narrow(["--wait", "5"]).status, 0);
	assert.match(f.tmuxCalls(), / --wait 5 /);
	assert.equal(f.run(["--only", "%12"]).status, 0);
	assert.match(f.tmuxCalls(), / --foreground --wait 900 --only %12 /);
});

test("--owner-pid leaves its reason in the log when it refuses before tmux has it", async (t) => {
	const f = await fake(t);
	const log = path.join(f.state, "pi-restart", "last.log");
	f.record({ idle: false });
	assert.equal(f.narrow(["--dry-run"]).status, 1);
	assert.equal(existsSync(log), false);
	assert.equal(f.narrow().status, 1);
	assert.match(readFileSync(log, "utf8"), REFUSED);
	f.record();
	writeFileSync(path.join(f.root, "no-server"), "");
	assert.equal(f.narrow().status, 1);
	assert.match(readFileSync(log, "utf8"), /couldn't hand the restart to tmux/);
});

test("--owner-pid types nothing into a tmux server that replaced the one it checked", async (t) => {
	const f = await fake(t);
	writeFileSync(path.join(f.root, "after"), "78\n");
	const { stdout } = f.narrow(["--foreground", "--wait", "10"]);
	assert.match(stdout, /asking pid/);
	assert.match(stdout, /another tmux server runs there now, not resumed \(pi --session .*session\.jsonl\)/);
	assert.equal(f.alive(), false);
	assert.doesNotMatch(f.tmuxCalls(), /send-keys|respawn|new-window|new-session/);
});

test("--only alone hands over exactly as before", async (t) => {
	const f = await fake(t);
	assert.equal(f.run(["--only", "%12"]).status, 0);
	const q = (value) => spawnSync("bash", ["-c", 'printf "%q" "$1"', "_", value], { encoding: "utf8" }).stdout;
	assert.equal(f.tmuxCalls().trim(), `run-shell -b env ${q(`PATH=${f.env.PATH}`)} SHELL=/bin/bash ${q(`XDG_STATE_HOME=${f.state}`)} ${q(SCRIPT)} ` +
		`--foreground --wait 900 --only %12  >${q(path.join(f.state, "pi-restart", "last.log"))} 2>&1 </dev/null`);
});

test("--help says all of the header, --owner-pid and where the log is included", async (t) => {
	const f = await fake(t);
	const { status, stdout } = f.run(["--help"]);
	assert.equal(status, 0);
	assert.match(stdout, /^pi-restart-all: restart every pi/);
	assert.match(stdout, /--only PANE --owner-pid PID/);
	assert.match(stdout, /pi-restart\/last\.log\.\n$/);
	assert.doesNotMatch(stdout, /set -u|^#/m);
});

test("--owner-pid knows its pi by its start time whatever the locale and time zone it was asked in", async (t) => {
	const f = await fake(t);
	const ps = path.join(f.root, "bin", "ps");
	executable(ps, readFileSync(ps, "utf8").replace("echo 'Thu Dec 24 23:00:00 2026'", 'echo "$LC_ALL $TZ"'));
	assert.equal(f.narrow([], { TZ: "Asia/Tokyo", LC_ALL: "de_DE.UTF-8" }).status, 0);
	const env = { PI_RESTART_BOUND: /PI_RESTART_BOUND=(\S+)/.exec(f.tmuxCalls())[1].replaceAll("\\", "") };
	assert.match(f.narrow(["--foreground", "--dry-run"], env).stdout, /would restart pid/);
});

const ALREADY = /already restarting \(another pi-restart-all has it\): left to that one/;
const FAKE_START = "Thu Dec 24 23:00:00 2026";
const claimOf = (f) => path.join(f.state, "pi-restart", `claim-${f.pid}`);
const claimed = (file) => { try { return readlinkSync(file); } catch { return null; } };

for (const conflict of ["claimed", "appeared", "changed start", "changed server", "missing binding", "stopped", "background", "unknown job", "copy mode", "changed foreground"]) {
	test(`temporary --reload-old leaves a ${conflict} pi alone`, async t => {
		const f = await fake(t);
		const peers = path.join(f.root, ".claude", "sessions");
		mkdirSync(peers, { recursive: true });
		writeFileSync(path.join(peers, `${f.pid}.json`), '{"status":"idle"}');
		if (conflict === "claimed") symlinkSync(`${process.pid} ${FAKE_START}`, claimOf(f));
		else rmSync(f.file);
		executable(path.join(f.root, "bin", "ps"), `#!/bin/bash
case "$*" in
  -ax*) echo '${f.pid} 22 pi' ;;
  *args=*) echo pi ;;
  *tty=*) echo ttys999 ;;
  *tpgid=*) ${conflict === 'changed foreground' ? `if [ -e '${f.root}/job' ]; then echo '22 33 S'; else touch '${f.root}/job'; echo '22 22 S+'; fi` : `echo '${({ stopped: '22 22 T+', background: '22 33 S', 'unknown job': '-1 -1 S' })[conflict] ?? '22 22 S+'}'`} ;;
  *lstart=*) if [ -e '${f.root}/new-start' ]; then echo different; else echo '${FAKE_START}'; fi ;;
esac`);
		executable(path.join(f.root, "bin", "tmux"), `#!/bin/bash
printf '%s\\n' "$*" >> '${f.log}'
case "$*" in
  list-panes*) echo '%12 22 test'; ${conflict === "appeared" ? `touch '${f.file}'` : ":"} ;;
  *socket_path*) echo '${f.socket}' ;;
  *'#{pid}'*) ${conflict === 'missing binding' ? 'exit 1' : `echo '77 %12 /dev/ttys999 0 ${conflict === 'copy mode' ? 1 : 0}'`}
    ${conflict === "changed start" ? `touch '${f.root}/new-start'` : conflict === "changed server" ? `if [ -e '${f.root}/once' ]; then echo changed; fi\n    touch '${f.root}/once'` : ":"} ;;
  *pane_tty*) echo /dev/ttys999 ;;
esac`);
		const result = f.run(["--reload-old", "--foreground"]);
		assert.equal(result.status, 0);
		assert.doesNotMatch(f.tmuxCalls(), /send-keys/);
		assert.doesNotMatch(result.stdout, /sent \/reload/);
		if (conflict === 'missing binding') assert.match(result.stdout, /test \(%12\): .*left alone/);
		if (conflict.startsWith('changed')) assert.match(result.stdout, /test \(%12\): .*could not confirm \/reload/);
	});
}

test("a pi another run is restarting is left to that one, and that run's log is added to, not replaced", async (t) => {
	const f = await fake(t);
	const log = path.join(f.state, "pi-restart", "last.log");
	writeFileSync(log, "the first run's words\n");
	symlinkSync(`${process.pid} ${FAKE_START}`, claimOf(f));
	const asked = f.narrow();
	assert.equal(asked.status, 1);
	assert.match(asked.stderr, ALREADY);
	assert.match(readFileSync(log, "utf8"), new RegExp(`^the first run's words\\n.*${ALREADY.source}\\n$`));
	assert.doesNotMatch(f.tmuxCalls(), /run-shell/);
	for (const args of [["--only", "%12", "--owner-pid", String(f.pid)], ["--only", "%12"], []]) {
		const { stdout } = f.run([...args, "--foreground", "--wait", "3"]);
		assert.match(stdout, ALREADY, args.join(" "));
		assert.doesNotMatch(stdout, /asking pid/);
	}
	assert.equal(f.alive(), true);
	assert.equal(claimed(claimOf(f)), `${process.pid} ${FAKE_START}`, "not the loser's to remove");
});

test("the record of a pi that just left stays for the run that has it", async (t) => {
	const f = await fake(t);
	symlinkSync(`${process.pid} ${FAKE_START}`, claimOf(f));
	process.kill(f.pid, "SIGKILL");
	await until(() => !f.alive(), "it is gone");
	f.run(["--foreground"]);
	assert.ok(existsSync(f.file));
	rmSync(claimOf(f));
	f.run(["--foreground"]);
	assert.equal(existsSync(f.file), false, "nobody's: swept");
});

for (const [name, left] of Object.entries({
	"its run was killed": () => `${spawnSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim()} ${FAKE_START}`,
	"its pid is another process's now": () => `${process.pid} Thu Dec 24 01:00:00 2026`,
	"it says nothing": () => "x",
})) {
	test(`a claim left behind doesn't keep a pi from restarting: ${name}`, async (t) => {
		const f = await fake(t);
		symlinkSync(left(), claimOf(f));
		const { stdout } = f.narrow(["--foreground", "--wait", "3"]);
		assert.match(stdout, /asking pid/);
		assert.equal(f.alive(), false);
		assert.equal(claimed(claimOf(f)), null, "its own claim goes with it");
		assert.equal(existsSync(`${claimOf(f)}.reap`), false);
	});
}

test("a run that gives the pi up leaves it to one that waited", async (t) => {
	const f = await fake(t);
	symlinkSync(`${process.pid} ${FAKE_START}`, claimOf(f));
	const asked = spawn(SCRIPT, ["--only", "%12", "--owner-pid", String(f.pid)], { env: f.env, stdio: "ignore" });
	const left = new Promise((done) => asked.on("exit", done));
	await sleep(500);
	rmSync(claimOf(f));
	assert.equal(await left, 0);
	assert.match(f.tmuxCalls(), /run-shell/);
});

/** Throwaway tmux servers on sockets of their own, each with a stand-in "pi" in its first pane. */
async function servers(t, count) {
	const root = realpathSync(mkdtempSync("/tmp/p6e-"));
	const bin = path.join(root, "bin");
	mkdirSync(bin);
	mkdirSync(path.join(root, "t"), { mode: 0o700 });
	for (const [name, file] of Object.entries({ ...TOOLS, node: process.execPath })) symlinkSync(realpathSync(file), path.join(bin, name));
	const live = path.join(root, "state", "pi-restart", "live");
	mkdirSync(live, { recursive: true, mode: 0o700 });
	writeFileSync(path.join(root, "pi.mjs"), `
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
process.title = "pi";
const file = process.argv[process.argv.indexOf("--session") + 1];
const record = { pid: process.pid, sessionFile: file, cwd: process.cwd(), pane: process.env.TMUX_PANE, socket: process.env.TMUX.split(",")[0], bypass: false, idle: true, at: "" };
const write = () => writeFileSync(${JSON.stringify(live)} + "/" + process.pid + ".json", JSON.stringify(record), { mode: 0o600 });
process.on("SIGUSR2", () => {
	if (existsSync(${JSON.stringify(path.join(root, "sync-on-exit"))})) execFileSync(${JSON.stringify(path.join(bin, "tmux"))}, ["-S", record.socket, "set-option", "-w", "-t", record.pane, "synchronize-panes", "on"]);
	record.exiting = true; write(); process.exit(0);
});
appendFileSync(${JSON.stringify(root)} + "/starts", process.pid + " " + file + "\\n");
write();
setInterval(() => {}, 1000);
`);
	executable(path.join(bin, "pi"), `#!/bin/sh\nexec '${path.join(bin, "node")}' '${path.join(root, "pi.mjs")}' "$@"\n`);
	const env = { HOME: root, PATH: `${bin}:/usr/bin:/bin`, XDG_STATE_HOME: path.join(root, "state"), TMUX_TMPDIR: path.join(root, "t"), SHELL: "/bin/bash", TERM: "xterm", LANG: "en_US.UTF-8" };
	const starts = () => (existsSync(path.join(root, "starts")) ? readFileSync(path.join(root, "starts"), "utf8").trim().split("\n") : []);
	const all = [];
	t.after(async () => {
		for (const { name } of all) spawnSync(TOOLS.tmux, ["-L", name, "kill-server"], { env });
		for (let left = 40; ; left--) {
			try {
				rmSync(root, { recursive: true, force: true });
				break;
			} catch (error) {
				if (!left || error.code !== "ENOTEMPTY") throw error;
				await new Promise((done) => setTimeout(done, 250)); // its shells may still be leaving, and writing
			}
		}
	});
	for (let i = 0; i < count; i++) {
		const name = `p6e-${process.pid}-${i}`;
		const session = path.join(root, `session ${i}.jsonl`);
		writeFileSync(session, "{}\n");
		const tmux = (...args) => spawnSync(TOOLS.tmux, ["-L", name, "-f", "/dev/null", ...args], { env, encoding: "utf8" });
		all.push({ name, session, tmux });
		const made = tmux("new-session", "-d", "-s", `s${i}`, "-x", "120", "-y", "30", "/bin/bash --norc --noprofile");
		assert.equal(made.status, 0, made.stderr);
		tmux("send-keys", "-t", "%0", "-l", `pi --session '${session}'`);
		tmux("send-keys", "-t", "%0", "Enter");
		await until(() => starts().filter((line) => line.endsWith(session)).length === 1, `stand-in ${i}`);
		all[i].pid = Number(starts().at(-1).split(" ")[0]);
		await until(() => existsSync(path.join(live, `${all[i].pid}.json`)), `record ${i}`);
	}
	return { root, env, live, starts, all };
}

for (const [name, first, second] of [
	["two Restarts from the phone", "owner", "owner"],
	["a Restart from the phone and pi-restart-all on the computer", "owner", "plain"],
]) {
	test(`one pi asked for twice at once comes back once, in its own pane: ${name}`, { skip: noTmux, timeout: 90_000 }, async (t) => {
		const { root, env, starts, all: [a] } = await servers(t, 1);
		const args = { owner: ["--only", "%0", "--owner-pid", String(a.pid)], plain: ["--only", "%0"] };
		const run = (which) => new Promise((done) => {
			let said = "";
			const child = spawn(SCRIPT, [...args[which], "--foreground"], { env, stdio: ["ignore", "pipe", "pipe"] });
			for (const out of [child.stdout, child.stderr]) out.on("data", (d) => { said += d; });
			child.on("close", () => done(said));
		});
		const said = await Promise.all([run(first), run(second)]);
		assert.equal(said.filter((text) => /asking pid/.test(text)).length, 1, said.join("---\n"));
		assert.equal(said.filter((text) => /resumed as pid/.test(text)).length, 1, said.join("---\n"));
		assert.equal(starts().length, 2, "the first pi and the one that came back");
		assert.equal(a.tmux("list-panes", "-a").stdout.trim().split("\n").length, 1, "no second window");
		assert.deepEqual(readdirSync(path.join(root, "state", "pi-restart")).filter((name) => name.startsWith("claim")), []);
	});
}

test("a pane left scrolled back still gets its pi again", { skip: noTmux, timeout: 90_000 }, async (t) => {
	const { root, env, starts, all: [a] } = await servers(t, 1);
	a.tmux("copy-mode", "-t", "%0");
	assert.equal(a.tmux("display-message", "-p", "-t", "%0", "#{pane_in_mode}").stdout.trim(), "1");
	assert.equal(spawnSync(SCRIPT, ["--only", "%0", "--owner-pid", String(a.pid)], { encoding: "utf8", timeout: 20_000, env }).status, 0);
	await until(() => starts().length === 2, "pi is back", 15_000);
	const log = path.join(root, "state", "pi-restart", "last.log");
	await until(() => /resumed as pid/.test(readFileSync(log, "utf8")), "the log says so");
	assert.equal(a.tmux("list-panes", "-a").stdout.trim().split("\n").length, 1);
});

test("a pane whose keys go to its neighbours too is never restarted", { skip: noTmux, timeout: 90_000 }, async (t) => {
	const { env, starts, all: [a] } = await servers(t, 1);
	a.tmux("split-window", "-d", "-t", "%0", "/bin/bash --norc --noprofile");
	a.tmux("set-option", "-w", "-t", "%0", "synchronize-panes", "on");
	const run = () => spawnSync(SCRIPT, ["--only", "%0", "--owner-pid", String(a.pid)], { encoding: "utf8", timeout: 20_000, env });
	const { status, stderr } = run();
	assert.equal(status, 1);
	assert.match(stderr, REFUSED);
	process.kill(a.pid, 0);
	a.tmux("set-option", "-w", "-t", "%0", "synchronize-panes", "off");
	assert.equal(run().status, 0);
	await until(() => starts().length === 2, "pi is back");
});

/** Every way the script is asked without --owner-pid: everything, one pane (the old owner's Restart), and /cd's. */
const PLAIN = {
	"every pi": () => [],
	"--only": () => ["--only", "%0"],
	"--session and --cd, as /cd asks": (root) => ["--only", "%0", "--session", path.join(root, "forked.jsonl"), "--cd", path.join(root, "other dir")],
};
const SHARED = /%0 \(.+\): keys typed there go to other panes too \(synchronize-panes\): left running/;

/** One stand-in pi, with what /cd's arguments name, and the script run on it. */
async function plain(t) {
	const s = await servers(t, 1);
	writeFileSync(path.join(s.root, "forked.jsonl"), "{}\n");
	mkdirSync(path.join(s.root, "other dir"));
	const [a] = s.all;
	return {
		...s, a,
		log: path.join(s.root, "state", "pi-restart", "last.log"),
		run: (args, more = {}) => spawnSync(SCRIPT, args, { encoding: "utf8", timeout: 60_000, env: { ...s.env, ...more } }),
		async neighbour() {
			assert.equal(a.tmux("split-window", "-d", "-t", "%0", "/bin/bash --norc --noprofile").status, 0);
			await until(() => /\$/.test(a.tmux("capture-pane", "-p", "-t", "%1").stdout.trimEnd().split("\n").at(-1)), "its prompt");
		},
		share: () => a.tmux("set-option", "-w", "-t", "%0", "synchronize-panes", "on"),
		screen: (pane) => a.tmux("capture-pane", "-p", "-t", pane).stdout,
	};
}

for (const [name, args] of Object.entries(PLAIN)) {
	test(`a pane left scrolled back gets its pi again: ${name}`, { skip: noTmux, timeout: 90_000 }, async (t) => {
		const p = await plain(t);
		p.a.tmux("copy-mode", "-t", "%0");
		assert.equal(p.a.tmux("display-message", "-p", "-t", "%0", "#{pane_in_mode}").stdout.trim(), "1");
		assert.equal(p.run(args(p.root)).status, 0);
		await until(() => p.starts().length === 2, "pi is back", 15_000);
		await until(() => /resumed as pid/.test(readFileSync(p.log, "utf8")), "the log says so");
		assert.match(p.starts()[1], name.startsWith("--session") ? /forked\.jsonl$/ : /session 0\.jsonl$/);
		assert.equal(p.a.tmux("list-panes", "-a").stdout.trim().split("\n").length, 1, "in its own pane");
	});

	test(`a pi whose pane shares its keys is left alone, and that is said: ${name}`, { skip: noTmux, timeout: 90_000 }, async (t) => {
		const p = await plain(t);
		await p.neighbour();
		p.share();
		const before = p.screen("%1");
		for (const extra of [["--foreground"], ["--dry-run"]]) {
			const { status, stdout } = p.run([...args(p.root), ...extra]);
			assert.equal(status, 0);
			assert.match(stdout, SHARED);
			assert.doesNotMatch(stdout, /would restart|asking pid/);
		}
		assert.equal(p.run(args(p.root)).status, 0);
		await until(() => existsSync(p.log) && /done/.test(readFileSync(p.log, "utf8")), "the background run ends");
		assert.match(readFileSync(p.log, "utf8"), SHARED);
		process.kill(p.a.pid, 0);
		assert.ok(existsSync(path.join(p.live, `${p.a.pid}.json`)));
		assert.equal(p.starts().length, 1);
		assert.equal(p.screen("%1"), before, "nothing typed next door");
	});
}

test("keys shared while pi was still leaving: pi comes back in a window of its own, nothing typed", { skip: noTmux, timeout: 90_000 }, async (t) => {
	const p = await plain(t);
	await p.neighbour();
	writeFileSync(path.join(p.root, "sync-on-exit"), "");
	const before = p.screen("%1");
	const { stdout } = p.run(["--only", "%0", "--foreground"]);
	assert.match(stdout, /keys typed there go to other panes too now: resuming in a new window/);
	assert.match(stdout, /resumed as pid/);
	assert.equal(p.starts().length, 2);
	assert.equal(p.screen("%1"), before);
	assert.equal(p.a.tmux("list-windows", "-a").stdout.trim().split("\n").length, 2);
});

test("--reload-old types nothing into a pane that shares its keys", { skip: noTmux, timeout: 90_000 }, async (t) => {
	const p = await plain(t);
	const { socket } = JSON.parse(readFileSync(path.join(p.live, `${p.a.pid}.json`), "utf8"));
	rmSync(path.join(p.live, `${p.a.pid}.json`));
	mkdirSync(path.join(p.root, ".claude", "sessions"), { recursive: true });
	writeFileSync(path.join(p.root, ".claude", "sessions", `${p.a.pid}.json`), '{"status":"idle"}');
	await p.neighbour();
	p.share();
	const { stdout } = p.run(["--reload-old", "--foreground"], { TMUX: `${socket},1,0` });
	assert.match(stdout, /\(%0\): no restart extension yet, and keys typed there go to other panes too \(synchronize-panes\): \/reload it yourself/);
	for (const pane of ["%0", "%1"]) assert.doesNotMatch(p.screen(pane), /\/reload/);
});

test("two sockets one pane and pid replacement: only the named pi restarts, in its own pane", { skip: noTmux, timeout: 90_000 }, async (t) => {
	const { root, env, live, starts, all: [a, b] } = await servers(t, 2);
	const socket = JSON.parse(readFileSync(path.join(live, `${a.pid}.json`), "utf8")).socket;
	const run = (pid) => spawnSync(SCRIPT, ["--only", "%0", "--owner-pid", String(pid)], { encoding: "utf8", timeout: 20_000, env: { ...env, TMUX: `${socket},1,0`, TMUX_PANE: "%0" } });
	assert.equal(run(b.pid).status, 1, "the other server's pi, asked from this one");
	const done = run(a.pid);
	assert.equal(done.status, 0, done.stdout + done.stderr);
	const log = path.join(root, "state", "pi-restart", "last.log");
	await until(() => existsSync(log) && /done/.test(readFileSync(log, "utf8")), "the log says done", 60_000);
	const said = readFileSync(log, "utf8");
	assert.match(said, new RegExp(`asking pid ${a.pid} to stop`));
	const next = Number(starts().at(-1).split(" ")[0]);
	assert.match(said, new RegExp(`resumed as pid ${next}`));
	assert.deepEqual(starts().map((line) => line.replace(/^\d+ /, "")), [a.session, b.session, a.session]);
	assert.equal(JSON.parse(readFileSync(path.join(live, `${next}.json`), "utf8")).pane, "%0");
	assert.equal(a.tmux("list-panes", "-a").stdout.trim().split("\n").length, 1, "no new window");
	process.kill(b.pid, 0);
	assert.ok(existsSync(path.join(live, `${b.pid}.json`)));
	const again = run(a.pid);
	assert.equal(again.status, 1, "the old pid is gone");
	assert.match(again.stderr, REFUSED);
	assert.equal(starts().length, 3);
	process.kill(next, 0);
	assert.deepEqual(readdirSync(live).length, 2);
	assert.equal(statSync(log).isFile(), true);
});
