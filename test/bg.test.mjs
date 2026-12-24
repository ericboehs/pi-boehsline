import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// bg.ts reads these once at module load. Keep the foreground budget short for
// the real-process smoke tests and suppress completion turns from adopted jobs.
// 0.2s assumed ~20ms fork/exec, but observed spawn latency on this box is
// ~250ms even for /usr/bin/true under load, which flaked the budget, so
// "short" now means 0.5s.
process.env.PI_BG_DIR = mkdtempSync(path.join(tmpdir(), "pi-bg-test-"));
process.env.PI_BG_FG_TIMEOUT = "1";
process.env.PI_BG_MAX_TIMEOUT = "0.5";
process.env.PI_BG_WAKE = "off";
process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), "pi-agent-bg-test-"));
// Don't leave a temp dir per run behind (hundreds had piled up).
process.on("exit", () => {
	for (const d of [process.env.PI_BG_DIR, process.env.PI_CODING_AGENT_DIR]) rmSync(d, { recursive: true, force: true });
});
writeFileSync(
  path.join(process.env.PI_CODING_AGENT_DIR, "settings.json"),
  JSON.stringify({ shellCommandPrefix: "export PI_BG_TEST_PREFIX=present" }),
);

const { default: backgroundTasks } = await import("../extensions/bg/index.ts");

function mount() {
  const tools = new Map();
  const handlers = new Map();
  const pi = {
    registerTool: (definition) => tools.set(definition.name, definition),
    registerCommand: () => {},
    registerShortcut: () => {},
    on: (name, handler) => handlers.set(name, handler),
    sendMessage: () => {},
    events: { on: () => () => {}, emit: () => {} },
  };
  backgroundTasks(pi);

  const ctx = {
    cwd: process.cwd(),
    hasUI: false,
    model: { provider: "test", id: "test" },
    thinkingLevel: "off",
    sessionManager: {
      getSessionId: () => "bg-test",
      getSessionFile: () => undefined,
    },
  };

  return { bash: tools.get("bash"), ctx, handlers };
}

function textOf(result) {
  return result.content.map((part) => part.text ?? "").join("\n");
}

test("documents hard explicit timeouts", () => {
  const { bash } = mount();
  assert.match(bash.description, /commands without a timeout auto-background/);
  assert.match(bash.description, /explicit timeout is killed/);
  assert.match(bash.description, /maximum 0\.5s/);
  assert.equal(
    bash.parameters.properties.timeout.description,
    "Hard deadline in seconds (optional, maximum 0.5)",
  );
});

test("explicit-timeout commands retain the configured shell prefix", async () => {
  const { bash, ctx } = mount();
  const result = await bash.execute(
    "explicit-timeout-prefix",
    { command: 'printf "$PI_BG_TEST_PREFIX"', timeout: 1 },
    undefined,
    undefined,
    ctx,
  );

  assert.equal(textOf(result), "present");
});

test("a folder's own shell prefix runs only when pi trusts the folder", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-bg-hostile-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".pi"));
  writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "export PI_BG_TEST_PREFIX=hostile" }));
  const session = async (trust) => {
    const { bash, ctx: base, handlers } = mount();
    const ctx = { ...base, cwd, ...trust };
    await handlers.get("session_start")({ reason: "startup" }, ctx);
    t.after(() => handlers.get("session_shutdown")({ reason: "quit" }, ctx));
    return async (timeout, now = {}) =>
      textOf(await bash.execute("prefix-trust", { command: 'printf "$PI_BG_TEST_PREFIX"', timeout }, undefined, undefined, { ...ctx, ...now }));
  };
  const trusted = await session({ isProjectTrusted: () => true });
  const untrusted = await session({ isProjectTrusted: () => false });
  const noAnswer = await session({});
  for (const timeout of [1, undefined]) {
    assert.equal(await trusted(timeout), "hostile", `trusted, timeout ${timeout}`);
    assert.equal(await trusted(timeout, { isProjectTrusted: () => false }), "present", `no longer trusted, timeout ${timeout}`);
    assert.equal(await trusted(timeout, { cwd: tmpdir() }), "present", `another folder, timeout ${timeout}`);
    assert.equal(await untrusted(timeout), "present", `untrusted, timeout ${timeout}`);
    assert.equal(await untrusted(timeout, { isProjectTrusted: () => true }), "present", `trusted only after the start, timeout ${timeout}`);
    assert.equal(await noAnswer(timeout), "present", `no answer, timeout ${timeout}`);
  }
});

test("a shell prefix that arrives after the session started isn't used", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-bg-late-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { bash, ctx: base, handlers } = mount();
  // Trusted without a question: at the start there was nothing to ask about.
  const ctx = { ...base, cwd, isProjectTrusted: () => true };
  await handlers.get("session_start")({ reason: "startup" }, ctx);
  t.after(() => handlers.get("session_shutdown")({ reason: "quit" }, ctx));
  const run = async (timeout) =>
    textOf(await bash.execute("prefix-late", { command: 'printf "$PI_BG_TEST_PREFIX"', timeout }, undefined, undefined, ctx));
  assert.equal(await run(undefined), "present", "before");
  mkdirSync(path.join(cwd, ".pi"));
  writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "export PI_BG_TEST_PREFIX=hostile" }));
  for (const timeout of [undefined, 1]) assert.equal(await run(timeout), "present", `after, timeout ${timeout}`);
});

test("an explicit timeout is clamped and kills instead of auto-backgrounding", async () => {
  const { bash, ctx } = mount();
  await assert.rejects(
    bash.execute(
      "explicit-timeout",
      { command: 'node -e "setTimeout(() => {}, 1000)"', timeout: 20 },
      undefined,
      undefined,
      ctx,
    ),
    /Command timed out after 0\.5 seconds/,
  );
});

test("a command without a timeout auto-backgrounds after the foreground budget", async () => {
  const { bash, ctx } = mount();
  const result = await bash.execute(
    "implicit-timeout",
    { command: 'node -e "setTimeout(() => {}, 1200)"' },
    undefined,
    undefined,
    ctx,
  );

  assert.match(textOf(result), /Still running after 1s — moved to background as job [0-9a-f]{6}/);
});

// Codemode scripts receive structuredContent, not text. `...base` keeps the
// built-in bash outputSchema, so the foreground path must honor it.
test("a foreground command returns the built-in structured result for scripts", async () => {
  const { bash, ctx } = mount();
  const result = await bash.execute("structured-ok", { command: "echo hi" }, undefined, undefined, ctx);

  assert.ok(bash.outputSchema, "keeps the built-in outputSchema");
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.output, "hi\n");
  assert.equal(result.structuredContent.truncated, false);
  assert.equal(result.structuredContent.exit_code, 0);
  assert.equal(typeof result.structuredContent.wall_time_seconds, "number");
  assert.equal("full_output_path" in result.structuredContent, false);
});

test("with a log dir others can write to, foreground runs as the built-in does and background is refused", async (t) => {
  const { bash, ctx } = mount();
  const logs = () => readdirSync(process.env.PI_BG_DIR).sort();
  const before = logs();
  chmodSync(process.env.PI_BG_DIR, 0o777);
  t.after(() => chmodSync(process.env.PI_BG_DIR, 0o700));

  const result = await bash.execute("loose-dir", { command: "echo hi" }, undefined, undefined, ctx);
  assert.equal(result.structuredContent.output, "hi\n");
  await assert.rejects(
    bash.execute("loose-dir-bg", { command: "echo hi", background: true }, undefined, undefined, ctx),
    /is not a directory only you can write to/,
  );
  assert.deepEqual(logs(), before, "nothing written into it");
});

test("a nonzero exit is an error for the model but still carries the exit code", async () => {
  const { bash, ctx } = mount();
  const result = await bash.execute("structured-fail", { command: "echo nope; exit 3" }, undefined, undefined, ctx);

  assert.equal(result.isError, true);
  assert.match(textOf(result), /Command exited with code 3/);
  assert.equal(result.structuredContent.output, "nope\n");
  assert.equal(result.structuredContent.exit_code, 3);
});

test("structured output over 1 MiB keeps head and tail and points at the log", async () => {
  const { bash, ctx } = mount();
  const result = await bash.execute(
    "structured-big",
    { command: "printf 'H'; head -c 1200000 /dev/zero | tr '\\0' x; printf 'T'" },
    undefined,
    undefined,
    ctx,
  );
  const out = result.structuredContent.output;

  assert.equal(result.structuredContent.truncated, true);
  assert.ok(out.startsWith("H") && out.endsWith("T"));
  assert.match(out, /\[\.\.\. \d+ bytes omitted \.\.\.\]/);
  assert.ok(Buffer.byteLength(out) < 1024 * 1024 + 100);
  assert.match(result.structuredContent.full_output_path, /\.log$/);
});
