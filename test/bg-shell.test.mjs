import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function tempShell(t, project = false) {
  const root = mkdtempSync(join(tmpdir(), "bg-shell-"));
  const cwd = join(root, "project");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  const env = {
    HOME: root, PI_CODING_AGENT_DIR: root, PI_BG_DIR: join(root, "logs"),
    PI_BG_STATE_DIR: join(root, "state"), PI_BG_WAKE: "off", PI_BG_FG_TIMEOUT: "10", BG_FAKE_SHELL: "",
  };
  const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  let shutdown;
  // A background job is unref'd: without this, Node 22 leaves before the job reports its end.
  const open = setInterval(() => {}, 1000);
  t.after(async () => {
    clearInterval(open);
    await shutdown?.();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const shell = join(root, "fake shell");
  writeFileSync(shell, '#!/bin/sh\nexport BG_FAKE_SHELL=custom\nexec /bin/sh "$@"\n', { mode: 0o700 });
  const set = (shellPath) => writeFileSync(join(root, "settings.json"), JSON.stringify({ shellPath }));
  if (project) writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ shellPath: shell }));
  const { default: bg } = await import(`../extensions/bg/index.ts?fixture=${encodeURIComponent(root)}`);
  const handlers = new Map();
  const completed = Promise.withResolvers();
  let bash;
  bg({
    registerTool: (tool) => { if (tool.name === "bash") bash = tool; },
    registerCommand() {}, registerShortcut() {}, sendMessage() {},
    on: (name, handler) => handlers.set(name, handler),
    events: {
      on: () => () => {},
      emit(name, jobs) {
        if (name === "bg:jobs" && jobs[0]?.endedAt) completed.resolve(jobs[0]);
      },
    },
  });
  const ctx = { cwd, hasUI: false, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "fake-shell", getSessionFile: () => undefined } };
  await handlers.get("session_start")({ reason: "startup" }, ctx);
  shutdown = () => handlers.get("session_shutdown")({ reason: "quit" }, ctx);
  const run = async (options = { timeout: 5 }, command = 'printf "%s" "${BG_FAKE_SHELL:-default}"') => {
    const result = await bash.execute("shell", { command, ...options }, undefined, undefined, ctx);
    return result.content[0].text;
  };
  return { root, set, shell, run, completed: completed.promise };
}

test("foreground expands the global shellPath under the temporary home", async (t) => {
  const { set, run } = await tempShell(t);
  set("~/fake shell");
  assert.equal(await run(), "custom");
  assert.equal(await run({}), "custom");
});

test("background uses the global shellPath", { timeout: 10000 }, async (t) => {
  const { set, shell, run, completed } = await tempShell(t);
  set(shell);
  const message = await run({ background: true });
  const job = await completed;
  assert.equal(message, `bg job ${job.id} started · log: ${job.logPath}`);
  assert.equal(job.exitCode, 0);
  assert.equal(readFileSync(job.logPath, "utf8"), "custom");
});

test("unset, blank and non-text shellPath keep the default shell", async (t) => {
  const { set, run } = await tempShell(t);
  for (const value of [undefined, "  ", 42]) {
    set(value);
    assert.equal(await run(), "default");
    assert.equal(await run({}), "default");
  }
});

test("even a trusted project's shellPath is ignored", async (t) => {
  const { run } = await tempShell(t, true);
  assert.equal(await run(), "default");
  assert.equal(await run({}), "default");
});

test("missing shellPath reports pi's error instead of starting another shell", async (t) => {
  const { root, set, run } = await tempShell(t);
  set(join(root, "missing"));
  for (const options of [{ background: true }, {}, { timeout: 5 }]) {
    await assert.rejects(run(options), /Custom shell path not found/);
  }
});

test("a changed shellPath takes effect on the next call in the same directory", async (t) => {
  const { set, shell, run } = await tempShell(t);
  set(shell);
  assert.equal(await run(), "custom");
  set(undefined);
  assert.equal(await run(), "default");
});

test("a build is labelled with its chat, a subagent's with the chat that started it", { timeout: 10000 }, async (t) => {
  const { run, completed } = await tempShell(t);
  const names = ["PI_SUBAGENT_CHILD", "PI_SUBAGENT_PARENT_ID", "BOCK_LABEL"];
  const before = names.map((name) => process.env[name]);
  t.after(() => names.forEach((name, i) => before[i] === undefined ? delete process.env[name] : process.env[name] = before[i]));
  const say = 'printf "%s" "$BOCK_LABEL"';
  const both = async () => [await run({ timeout: 5 }, say), await run({}, say)];
  delete process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_PARENT_ID = "123:parent-chat";
  process.env.BOCK_LABEL = "another-chat";
  assert.deepEqual(await both(), ["fake-shell", "fake-shell"]);
  process.env.PI_SUBAGENT_CHILD = "1";
  assert.deepEqual(await both(), ["parent-chat", "parent-chat"]);
  delete process.env.PI_SUBAGENT_PARENT_ID;
  assert.deepEqual(await both(), ["fake-shell", "fake-shell"]);
  await run({ background: true }, say);
  assert.equal(readFileSync((await completed).logPath, "utf8"), "fake-shell");
});
