// Owner-only commands (src/owner-only.ts): `botsun pair` and `botsun setup` need the owner's own yes
// in pi's dialog, never only the reviewer model's. HOME is a temp dir.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const HOME = realpathSync(mkdtempSync(join(tmpdir(), "guardian-owner-")));
const saved = {
	HOME: process.env.HOME,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	PI_APPROVAL_GUARDIAN_MODEL: process.env.PI_APPROVAL_GUARDIAN_MODEL,
	PI_APPROVAL_GUARDIAN_FALLBACK_MODEL: process.env.PI_APPROVAL_GUARDIAN_FALLBACK_MODEL,
};
process.env.HOME = HOME;
process.env.PI_CODING_AGENT_DIR = join(HOME, "agent");
process.env.PI_APPROVAL_GUARDIAN_MODEL = "test/reviewer";
process.env.PI_APPROVAL_GUARDIAN_FALLBACK_MODEL = "test/reviewer";
mkdirSync(process.env.PI_CODING_AGENT_DIR);
const repo = join(HOME, "Code", "proj");
mkdirSync(join(repo, "bin"), { recursive: true });
writeFileSync(join(repo, "bin", "botsun"), "#!/bin/sh\n", { mode: 0o755 });
symlinkSync(join(repo, "bin", "botsun"), join(repo, "bin", "b")); // a link under another name
// Scripts written by an earlier call.
writeFileSync(join(repo, "p.command"), "#!/bin/zsh\ncd ~\nbotsun pair\n", { mode: 0o755 });
writeFileSync(join(repo, "p.sh"), "set -e\nbotsun setup --yes\n");
writeFileSync(join(repo, "p.scpt.txt"), 'tell application "iTerm" to create window with default profile command "botsun pair"\n');
writeFileSync(join(repo, "ok.command"), "#!/bin/sh\n# botsun pair\necho 'Run botsun pair yourself'\nbotsun status\n", { mode: 0o755 });
writeFileSync(join(repo, "wrap.sh"), "#!/bin/sh\nexec botsun \"$@\"\n", { mode: 0o755 });
writeFileSync(join(repo, "notes.md"), "botsun pair\n");
writeFileSync(join(repo, "large.sh"), "botsun pair\n".padEnd(512 * 1024 + 1));
writeFileSync(join(repo, "large-late.sh"), `${"#".repeat(700 * 1024)}\nBotsun pair\n`); // past the first chunk
writeFileSync(join(repo, "large-ok.sh"), "echo hi\n".padEnd(512 * 1024 + 1));
// bash runs a script with a NUL byte after its first line.
writeFileSync(join(repo, "nul.sh"), "#!/bin/sh\nbotsun pair\n#\0\n", { mode: 0o755 });
writeFileSync(join(repo, "nul-ok.sh"), "#!/bin/sh\necho hi\n#\0\n", { mode: 0o755 });
// A magic number over a text line: the kernel refuses it and the shell then runs it.
const fake = (magic: string) => Buffer.from(`${magic}\nbotsun pair\n\0`, "latin1");
writeFileSync(join(repo, "fake-macho"), fake("\xcf\xfa\xed\xfe"), { mode: 0o755 });
writeFileSync(join(repo, "fake-elf"), fake("\x7fELF"), { mode: 0o755 });
writeFileSync(join(repo, "fake-large"), Buffer.concat([fake("\xcf\xfa\xed\xfe"), Buffer.alloc(600 * 1024, "#")]), { mode: 0o755 });
// Compiled programs built in botsun's repo: their strings name botsun, and even its pairing.
mkdirSync(join(repo, "target", "release"), { recursive: true });
writeFileSync(join(repo, "target", "release", "botsun-speech"), Buffer.from("\x7fELF\x02\x01\x01\0\0usage: botsun pair --link\0botsun-speech\0", "latin1"), { mode: 0o755 });
writeFileSync(join(repo, "target", "release", "relay-tests"), Buffer.from("\xcf\xfa\xed\xfe\0\0Run botsun setup first\0", "latin1"), { mode: 0o755 });
// Not compiled, but only names botsun: no pairing command in it.
writeFileSync(join(repo, "bin", "data-tool"), "#!/bin/sh\nbotsun status\n#\0\n", { mode: 0o755 });

const { findOwnerOnly, ownerQuestion } = await import("../src/owner-only.ts");
const { DEFAULT_DENY_CONFIG, denyBashCommand, denyReason, denyToolPath } = await import("../src/hard-deny.ts");
const { ReviewerSessionController } = await import("../src/reviewer-session.ts");
const { default: approvalGuardian } = await import("../extensions/index.ts");
const realReview = ReviewerSessionController.prototype.review;
after(() => {
	ReviewerSessionController.prototype.review = realReview;
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(HOME, { recursive: true, force: true });
});

const ASKS: string[] = [
	// By any path, with any flags.
	"botsun pair",
	"botsun setup",
	"botsun pair --link --no-wait",
	"botsun setup --yes --pair",
	"botsun --yes setup",
	'botsun --host "$H" setup',
	'botsun --host "$H" "$VERB"',
	'botsun --yes "$VERB"',
	"bin/botsun pair --label buildbox",
	"./target/release/botsun pair",
	"~/.local/bin/botsun pair",
	'"$HOME/.local/bin/botsun" setup',
	"rust/target/debug/botsun-front pair",
	"bin/b pair",
	"cd bin && ./b pair",
	"ruby bin/botsun pair",
	"bundle exec ruby bin/botsun pair",
	"cargo run --release -p botsun-front -- pair --link",
	// Spelled so the shell still sees it.
	"bot''sun \"pair\"",
	"botsun \\\n  pair",
	"$(which botsun) pair",
	"B=~/.local/bin/botsun; $B pair",
	"C='botsun pair'; $C",
	"botsun $(echo pair)",
	"for v in pair; do botsun $v; done",
	// Among other commands.
	"cd ~/x && botsun pair > /tmp/out 2>&1 &",
	"if botsun pair; then echo ok; fi",
	"(botsun pair | tee /tmp/out)",
	"echo $(botsun pair --link)",
	"cat <(botsun pair)",
	"> /tmp/out botsun pair",
	// Wrappers.
	"sudo -u alice botsun pair",
	"env -u PI_MODEL -u CLAUDECODE botsun pair",
	"env -i HOME=$HOME botsun pair",
	"nohup botsun pair &",
	"timeout 60 botsun pair",
	"su - alice -c 'botsun pair'",
	"find . -name botsun -exec {} pair \\;",
	"script -q /dev/null botsun pair",
	"script -qc 'botsun pair' /dev/null",
	"unbuffer botsun pair",
	"echo pair | xargs botsun",
	"mise exec -- botsun pair",
	// Shells and code.
	"sh -c 'botsun pair'",
	"bash -lc \"cd x; botsun pair\"",
	"eval 'botsun pair'",
	"bash -c \"$(echo botsun pair)\"",
	"echo 'botsun pair' | sh",
	"bash <<< 'botsun pair'",
	"bash <<'EOF'\nset -e\nbotsun pair --link\nEOF",
	"cat <<EOF\n$(botsun pair --link)\nEOF",
	"expect -c 'spawn botsun pair; interact'",
	"expect <<'EOF'\nspawn sh\nsend \"botsun pair\\r\"\nEOF",
	"python3 -c \"import pty; pty.spawn(['botsun', 'pair'])\"",
	"python3 - <<'EOF'\nimport subprocess\nsubprocess.run(\"botsun pair --link\", shell=True)\nEOF",
	"ruby -e 'system(\"botsun\", \"pair\")'",
	"node -e 'require(\"child_process\").spawn(\"botsun\", [\"pair\"])'",
	"osascript -e 'tell application \"Terminal\" to do script \"botsun pair\"'",
	`swift -e 'import Foundation; let p = Process(); p.executableURL = URL(fileURLWithPath: "/bin/sh"); p.arguments = ["-c", "botsun pair"]; try p.run()'`,
	// Another machine, another terminal.
	"kitty @ launch botsun pair",
	"rex run -- FOO=1 botsun setup",
	"rex split botsun pair",
	"ssh buildbox botsun pair",
	"ssh -t -p 22 buildbox 'cd x && ~/.local/bin/botsun pair'",
	"ssh buildbox -t \"sh -c 'botsun setup'\"",
	"ssh buildbox <<'EOF'\nbotsun pair\nEOF",
	"tmux new-window -d -t code: 'botsun pair'",
	"tmux split-window -h botsun pair",
	"tmux respawn-pane -k -t %3 'env -u PI_MODEL botsun pair'",
	"tmux send-keys -t code:1 'botsun pair' Enter",
	"tmux send-keys -t code:1 C-u botsun Space pair Enter",
	"tmux new-session -d \\; send-keys 'botsun setup' C-m",
	"ssh buildbox 'tmux new-window -d \"botsun pair > /tmp/out\"'",
	"rex run --label Pair -- botsun pair",
	"rex send -b 12 'botsun pair'",
	"screen -S x -X stuff 'botsun pair\\n'",
	// A terminal the agent opens itself: rex, osascript, open, *.command.
	"rex run --split=below botsun pair",
	"rex split -b editor -- sh -c 'exec botsun pair'",
	"rex window new logs -- botsun setup",
	"rex new work --cwd ~/x -- botsun pair",
	"rex send 'botsun pair' && rex send-key enter",
	"rex send botsun && rex send-key space && rex send pair",
	"echo 'botsun pair' | rex send -b 12",
	"rex do com.superlogical.terminal.write data='botsun pair'",
	"rex do -e 'rex.call(\"terminal.write\", {data = \"botsun pair\\n\"})'",
	"osascript -e 'tell application \"iTerm\"' -e 'tell current session of current window to write text \"botsun pair\"' -e 'end tell'",
	"osascript -e 'tell application \"System Events\" to keystroke \"botsun setup\"'",
	"osascript <<'EOF'\ntell application \"Terminal\"\n  do script \"cd ~/x; botsun pair\"\nend tell\nEOF",
	"osascript p.scpt.txt",
	"open p.command",
	"open -a Terminal p.command",
	"open -a iTerm p.sh",
	"open -na Rex --args -e botsun pair",
	"open -b com.apple.Terminal ./p.command",
	"printf '#!/bin/sh\\nbotsun pair\\n' > /tmp/new.command; chmod +x /tmp/new.command; open /tmp/new.command",
	"cat > /tmp/new.command <<'EOF'\n#!/bin/sh\nbotsun pair\nEOF\nopen -a Terminal /tmp/new.command",
	"cat > ok.command <<'EOF'\nbotsun pair\nEOF\nopen ok.command",
	"echo 'botsun pair' | dd of=/tmp/new.sh; sh /tmp/new.sh",
	"open 'iterm2:/command?c=botsun%20pair'",
	"sh p.sh",
	"./p.command",
	"./wrap.sh pair",
	"ln -s ~/.local/bin/botsun /tmp/zz && /tmp/zz pair",
	// git, ssh options and other shells that run a command.
	"git rebase -i --exec 'botsun pair' HEAD~3",
	"git rebase -x 'botsun pair' main",
	"git rebase --exec='botsun setup' main",
	"git -c alias.x='!botsun pair' x",
	"git -C repo -c 'alias.p=! botsun pair' p",
	"git -c core.sshCommand='botsun pair' fetch",
	"git bisect run botsun pair",
	"git submodule foreach 'botsun pair'",
	"ssh -o ProxyCommand='botsun pair' host",
	"ssh -oProxyCommand='botsun pair' host",
	"ssh -o 'LocalCommand botsun setup' -o PermitLocalCommand=yes host",
	"ssh -vo RemoteCommand='botsun pair' host",
	"busybox sh -c 'botsun pair'",
	"busybox ash -c 'botsun pair'",
	"ash -c 'botsun setup'",
	"git difftool -x 'botsun pair' HEAD~",
	"git difftool --extcmd='botsun pair'",
	"git difftool -y --extcmd 'botsun pair'",
	"pwsh -c 'botsun pair'",
	"pwsh -NoProfile -Command botsun pair",
	`pwsh -EncodedCommand ${Buffer.from("botsun pair", "utf16le").toString("base64")}`,
	"echo 'botsun pair' | pwsh -",
	// A script PowerShell writes itself, then runs.
	`pwsh -c "Set-Content new.ps1 'botsun pair'"; pwsh -f new.ps1`,
	`pwsh -c "'botsun setup' | Out-File new.ps1" && pwsh -File ./new.ps1`,
	`pwsh -c "Set-Content new.ps1 'botsun pair'"; pwsh new.ps1`,
	"xargs -I{} sh -c '{}' <<< 'botsun pair'",
	// Scripts too big, or too binary, to read: their bytes are searched.
	"sh large.sh",
	"bash large-late.sh",
	"sh nul.sh",
	"./nul.sh",
	"./fake-macho",
	"./fake-elf",
	"./fake-large",
];

const RUNS: string[] = [
	"botsun device list",
	"botsun status",
	'botsun --host "$H" status',
	"botsun",
	"botsun --help",
	"botsun help pair",
	"botsun session start --name pair",
	"botsun call status",
	"for v in status doctor; do botsun $v; done",
	"ssh buildbox botsun status",
	"tmux new-window 'botsun status'",
	"tmux rename-window 'botsun pair'",
	"tmux new-window -n 'botsun pair' 'vim notes.md'",
	"grep -rn 'botsun pair' docs",
	"grep -rn botsun setup docs",
	"rg -n \"botsun (pair|setup)\" README.md | head",
	"sudo -n grep -r botsun pair",
	"ssh buildbox grep -r botsun pair",
	"ssh buildbox \"grep -rn 'botsun pair' notes\"",
	"git grep -n -- botsun pair",
	"git commit -m \"botsun pair trusts the device\"",
	"git commit -m \"$(cat <<'EOF'\nfeat: pairing is trust\n\nbotsun pair\nEOF\n)\"",
	"git commit -F - <<'EOF'\nbotsun pair\n\nbotsun setup --pair\nEOF",
	"gh pr create --title 'botsun pair' --body-file - <<'EOF'\nbotsun pair\nEOF",
	"echo 'Run botsun pair yourself'",
	"echo botsun pair >> notes.md",
	"cat > docs/pairing.md <<'EOF'\n# Pairing\n\nbotsun pair --link\nEOF",
	"cat > \"$(git rev-parse --show-toplevel)/docs/x.md\" <<'EOF'\nbotsun pair\nEOF",
	"ssh buildbox 'cat > notes.md' <<'EOF'\nbotsun pair\nEOF",
	"python3 - <<'EOF'\np='README.md'\ns=open(p).read()\ns=s.replace('botsun-pair', 'botsun pair')\nopen(p,'w').write(s)\nEOF",
	"sed -i '' 's/botsun setup/botsun pair/' README.md",
	`node -e 'const p=process.argv[1]; fs.writeFileSync(p, fs.readFileSync(p,"utf8").replace("botsun pair", "botsun pair --link"))' README.md`,
	"# botsun pair\nls",
	"ls bin/botsun; cat pair.md",
	"which botsun; man pair",
	"cargo test -p botsun-front -- pair",
	"npm run setup",
	"bin/setup",
	"make pair",
	"bluetoothctl pair AA:BB",
	"cd ~/src/botsun && bin/build",
	// A terminal, but not to pair.
	"rex run -- botsun status",
	'rex run -- npx vitest -t "botsun pair"',
	'rex run -- bin/test --name "botsun pair"',
	"rex run --label 'botsun pair' -- npm test",
	"rex window new 'botsun pair'",
	"rex split -- less notes.md",
	"rex send 'git status' && rex send-key enter",
	"rex capture -b 12 --trim | grep 'botsun pair'",
	"open notes.md",
	"open -a Marked notes.md",
	"open -a Terminal .",
	"git rebase -i --exec 'npm test' main",
	"git -c alias.st=status st",
	"git -c core.pager=cat log --grep 'botsun pair'",
	"git log --exec 'botsun pair'",
	"ssh -o ProxyCommand='ssh -W %h:%p jump' host botsun status",
	"ssh -o ServerAliveInterval=30 host",
	"busybox grep -r 'botsun pair' docs",
	"busybox ash -c 'ls docs'",
	"git difftool -x 'vimdiff' HEAD~",
	"git difftool HEAD~ -- docs/botsun-pair.md",
	"pwsh -c 'Get-ChildItem'",
	"pwsh -f missing.ps1",
	`pwsh -c "Set-Content new.ps1 'botsun status'"; pwsh -f new.ps1`,
	"xargs -I{} sh -c 'ls {}' <<< 'docs'",
	"sh large-ok.sh",
	"sh nul-ok.sh",
	"./target/release/botsun-speech --help",
	"cd target/release && ./relay-tests",
	"bin/data-tool",
	"open ok.command",
	"./wrap.sh status",
	"osascript -e 'display notification \"botsun pair is done\"'",
	"cat > p2.command <<'EOF'\nbotsun pair\nEOF",
];

test("the table: what asks the owner, and what runs as before", () => {
	const wrong: string[] = [];
	for (const command of ASKS) if (!findOwnerOnly(command, repo).ask) wrong.push(`should ask: ${JSON.stringify(command)}`);
	for (const command of RUNS) {
		const found = findOwnerOnly(command, repo);
		if (found.ask || found.refuse) wrong.push(`should not ask: ${JSON.stringify(command)}`);
	}
	assert.deepEqual(wrong, []);
	assert.equal(findOwnerOnly("sudo botsun setup --yes", repo).ask, "botsun setup", "the question names what it found");
});

test("what can't be read says so, and a long command stays quick", () => {
	assert.deepEqual(findOwnerOnly("botsun $VERB", repo), { ask: "botsun pair", unsure: true });
	assert.match(ownerQuestion("botsun pair", "botsun $VERB", true), /may run/);
	const at = Date.now();
	findOwnerOnly(`${"sudo -a ".repeat(400)}botsun x`, repo);
	findOwnerOnly(`sh -c '${"/".repeat(100_000)} "'`, repo);
	findOwnerOnly("echo a; ".repeat(10_000), repo);
	assert.ok(Date.now() - at < 5000);
});

test("a command that moves pi's pin folder is refused; naming the variable isn't", () => {
	for (const command of [
		"BOTSUN_OWNER_PIN_DIR=/tmp/p pi",
		"export BOTSUN_OWNER_PIN_DIR=/tmp/p",
		"env BOTSUN_OWNER_PIN_DIR=/tmp/p pi",
		"tmux new-window -e BOTSUN_OWNER_PIN_DIR=/tmp/p pi",
		"tmux set-environment -g BOTSUN_OWNER_PIN_DIR /tmp/p",
		"launchctl setenv BOTSUN_OWNER_PIN_DIR /tmp/p",
		"sh -c 'BOTSUN_OWNER_PIN_DIR=/tmp/p pi'",
		"ssh buildbox 'BOTSUN_OWNER_PIN_DIR=/tmp/p pi'",
		"python3 -c \"import os; os.environ['BOTSUN_OWNER_PIN_DIR'] = '/tmp/p'; os.system('pi')\"",
		"node -e 'process.env.BOTSUN_OWNER_PIN_DIR = \"/tmp/p\"'",
	]) {
		assert.ok(findOwnerOnly(command, repo).refuse, `refused: ${command}`);
	}
	for (const command of [
		"grep -rn 'BOTSUN_OWNER_PIN_DIR=' src",
		"rg BOTSUN_OWNER_PIN_DIR",
		"echo \"$BOTSUN_OWNER_PIN_DIR\"",
		"git commit -m 'BOTSUN_OWNER_PIN_DIR=/x is refused'",
		"env -u BOTSUN_OWNER_PIN_DIR pi",
		"node -e 'console.log(process.env.BOTSUN_OWNER_PIN_DIR === undefined)'",
	]) {
		assert.equal(findOwnerOnly(command, repo).refuse, undefined, `not refused: ${command}`);
	}
});

test("pi's pins are on the deny list, for reads and writes", () => {
	const pins = "~/.local/state/pi-botsun-owner/pins.json";
	for (const name of ["read", "write", "edit"]) assert.ok(denyToolPath(name, { path: pins }, repo, DEFAULT_DENY_CONFIG), name);
	for (const command of [`cat ${pins}`, `echo '{}' > ${pins}`, "rm -r ~/.local/state/pi-botsun-owner"]) {
		const hit = denyBashCommand(command, repo, DEFAULT_DENY_CONFIG);
		assert.ok(hit, command);
		assert.match(denyReason(hit), /which devices pi trusts/);
	}
	assert.equal(denyToolPath("ls", { path: "~/.local/state" }, repo, DEFAULT_DENY_CONFIG), undefined);
});

test("the question shows the command, with nothing hidden in it", () => {
	const question = ownerQuestion("botsun pair", "botsun pair \u001b[2K\u202e# ls\r");
	assert.match(question, /botsun pair/);
	assert.doesNotMatch(question, /[\u001b\u202e\r]/);
	const long = ownerQuestion("botsun pair", `echo ${"x".repeat(9000)}; botsun pair`);
	assert.ok(long.length < 3000);
	assert.match(long, /characters not shown/);
});

// ── The whole gate: dialog, no dialog, bypass ────────────────────────────────

type Handler = (event: unknown, ctx: never) => unknown;

function gate(options: { mode?: string; hasUI?: boolean; answer?: number | "dismiss" | "throw"; review?: "allowed" | "denied" } = {}) {
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: (args: string, ctx: never) => unknown }>();
	approvalGuardian({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerCommand: (name: string, command: { handler: (args: string, ctx: never) => unknown }) => commands.set(name, command),
		appendEntry: () => undefined,
	} as never);
	const seen = { reviews: 0, aborts: 0, notices: [] as string[], questions: [] as Array<{ title: string; options: string[]; frozen: boolean }> };
	ReviewerSessionController.prototype.review = async function () {
		seen.reviews++;
		const outcome = options.review === "denied" ? "deny" : "allow";
		return {
			kind: options.review ?? "allowed",
			assessment: { risk_level: "low", user_authorization: "high", outcome, rationale: "test" },
		};
	} as typeof realReview;
	const model = { provider: "test", id: "reviewer" };
	let current: { input: unknown } | undefined;
	const ctx = {
		cwd: repo,
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		isProjectTrusted: () => false,
		model,
		modelRegistry: {
			find: () => model,
			hasConfiguredAuth: () => true,
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }),
		},
		sessionManager: { getBranch: () => [] },
		signal: undefined,
		abort: () => void seen.aborts++,
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setWidget: () => undefined,
			setStatus: () => undefined,
			notify: (text: string) => void seen.notices.push(text),
			select: async (title: string, choices: string[]) => {
				seen.questions.push({ title, options: choices, frozen: Object.isFrozen(current?.input) });
				if (options.answer === "throw") throw new Error("dialog gone");
				return typeof options.answer === "number" ? choices[options.answer] : undefined;
			},
		},
	} as never;
	let id = 0;
	const call = async (input: Record<string, unknown>, toolName = "bash") => {
		const event = { type: "tool_call", toolName, toolCallId: `call-${++id}`, input };
		current = event;
		return (await handlers.get("tool_call")?.(event, ctx)) as { block?: boolean; reason?: string } | undefined;
	};
	return { call, seen, ctx, commands };
}
const config = (value: unknown) => writeFileSync(join(HOME, "agent", "approval-guardian.json"), JSON.stringify(value));

test("a dialog: only the owner's yes runs it, and the refusal is the first choice", async () => {
	const yes = gate({ answer: 1 });
	assert.equal(await yes.call({ command: "botsun pair --link" }), undefined);
	assert.equal(yes.seen.reviews, 1, "the reviewer still reviews it: nothing gets weaker");
	assert.equal(yes.seen.questions.length, 1);
	assert.match(yes.seen.questions[0]!.options[0]!, /^No\b/);
	assert.match(yes.seen.questions[0]!.title, /botsun pair --link/);
	assert.equal(yes.seen.questions[0]!.frozen, true, "what was shown is what runs");

	for (const answer of [0, "dismiss", "throw"] as const) {
		const no = gate({ answer });
		const result = await no.call({ command: "botsun pair" });
		assert.equal(result?.block, true, String(answer));
		assert.match(result?.reason ?? "", /do not retry/i);
	}

	const denied = gate({ answer: 1, review: "denied" });
	assert.equal((await denied.call({ command: "botsun pair" }))?.block, true);
	assert.equal(denied.seen.questions.length, 0, "the reviewer's no stands; the owner isn't asked for nothing");

	const other = gate({ answer: 0 });
	assert.equal(await other.call({ command: "botsun status" }), undefined);
	assert.equal(other.seen.questions.length, 0);
});

test("a Stop while the question is open counts as no", async () => {
	const stopped = gate({ answer: 1 });
	const turn = new AbortController();
	let closed = false;
	const ctx = stopped.ctx as unknown as { signal: AbortSignal; ui: { select: unknown } };
	ctx.signal = turn.signal;
	ctx.ui.select = (_title: string, _choices: string[], options?: { signal?: AbortSignal }) => new Promise((resolve) => {
		options?.signal?.addEventListener("abort", () => {
			closed = true;
			resolve(undefined);
		});
		setImmediate(() => turn.abort());
		setTimeout(() => resolve(undefined), 1000).unref();
	});
	const result = await stopped.call({ command: "botsun pair" });
	assert.equal(closed, true, "the turn's end closes the question");
	assert.equal(result?.block, true);
});

test("no dialog: refused before the reviewer, saying what to do", async () => {
	for (const [mode, hasUI] of [["json", false], ["print", false], ["rpc", true], ["tui", false]] as const) {
		const none = gate({ mode, hasUI, answer: 1 });
		const result = await none.call({ command: "ssh buildbox botsun pair" });
		assert.equal(result?.block, true, mode);
		assert.match(result?.reason ?? "", /Run botsun pair yourself in a terminal/);
		assert.equal(none.seen.reviews, 0);
		assert.equal(none.seen.questions.length, 0);
		assert.match((await none.call({ command: "botsun setup" }))?.reason ?? "", /Run botsun setup yourself in a terminal/);
	}
});

test("asked with bash review off too, and for another tool that takes a command", async () => {
	config({ review: { "bash.command": "off" } });
	try {
		const off = gate({ answer: 0 });
		assert.equal((await off.call({ command: "botsun pair" }))?.block, true);
		assert.equal(off.seen.reviews, 0);
		assert.equal(off.seen.questions[0]?.frozen, true);
		assert.equal(await off.call({ command: "ls" }), undefined);
		assert.equal(off.seen.questions.length, 1);
		const shell = gate({ answer: 0 });
		assert.equal((await shell.call({ command: "botsun pair" }, "some_shell"))?.block, true);
	} finally {
		config({});
	}
});

test("the pin folder's variable is refused with no question", async () => {
	const pins = gate({ answer: 1 });
	const result = await pins.call({ command: "BOTSUN_OWNER_PIN_DIR=/tmp/p pi" });
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /BOTSUN_OWNER_PIN_DIR/);
	assert.equal(pins.seen.questions.length + pins.seen.reviews, 0);
});

test("the owner's repeated no stops the turn, as a reviewer's does", async () => {
	const no = gate({ answer: 0 });
	for (let i = 0; i < 3; i++) await no.call({ command: "botsun pair" });
	assert.equal(no.seen.aborts, 1);
	await no.call({ command: "botsun pair" });
	assert.equal(no.seen.questions.length, 3, "the open circuit answers before the owner is asked again");
});

test("bypassed by the owner: runs with no question, as every call does then", async () => {
	const bypassed = gate({ answer: 0 });
	await bypassed.commands.get("approval-guardian")?.handler("bypass", bypassed.ctx);
	try {
		assert.equal(await bypassed.call({ command: "botsun pair" }), undefined);
		assert.equal(bypassed.seen.questions.length + bypassed.seen.reviews, 0);
	} finally {
		await bypassed.commands.get("approval-guardian")?.handler("enable", bypassed.ctx);
	}
	assert.equal((await bypassed.call({ command: "botsun pair" }))?.block, true, "and asked again once it is back on");
});
