// Real pi child, isolated HOME and two deterministic loopback models. No login or external requests.
// node --test packages/agent-link/test/model-live.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { EXT, spawnPi } from "./pi-launch.mjs";

test("a real --mode json -p child switches between requests without losing history", { timeout: 20000 }, async (t) => {
  const home = mkdtempSync("/tmp/link-model-");
  process.env.HOME = home;
  process.env.XDG_CACHE_HOME = home;
  delete process.env.PI_SUBAGENT_CHILD;
  const { default: extension } = await import("../index.ts");
  const handlers = {}, tools = {};
  const ctx = { cwd: home, mode: "tui", sessionManager: { getSessionId: () => "boss" } };
  extension({
    getSessionName: () => "Boss", registerCommand() {}, registerTool(tool) { tools[tool.name] = tool; },
    on(event, fn) { (handlers[event] ??= []).push(fn); }, getActiveTools: () => [], setActiveTools() {}, getAllTools: () => [],
  });
  const fire = async (event) => { for (const fn of handlers[event] ?? []) await fn({}, ctx); };
  await fire("session_start");
  await fire("turn_start");
  const requests = [];
  let switchResult, listing, failure;
  const call = (params) => tools["agent-link"].execute("test", params);
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      const first = requests.length === 1;
      if (first) {
        // Hold the first response open: no turn boundary yet.
        switchResult = await call({ action: "model", to: "*children", message: "fixture/second:high" });
        assert.match(switchResult.content[0].text, /sent, not confirmed: check the list/);
        assert.match((await call({ action: "list" })).content[0].text, /fixture\/first/);
      } else listing = await call({ action: "list" });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const delta = first ? { tool_calls: [{ index: 0, id: "read_file", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "note.txt" }) } }] } : { content: "continued" };
      for (const choice of [{ delta: { role: "assistant", ...delta }, finish_reason: null }, { delta: {}, finish_reason: first ? "tool_calls" : "stop" }]) {
        res.write(`data: ${JSON.stringify({ id: "reply", object: "chat.completion.chunk", model: requests.at(-1).model, choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    } catch (e) { failure = e; res.writeHead(400).end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  writeFileSync(path.join(home, "note.txt"), "history-marker");
  writeFileSync(path.join(home, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "unused",
    models: [{ id: "first" }, { id: "second", reasoning: true }],
  } } }));
  const child = spawnPi(["--mode", "json", "-p", "--no-session", "-ne", "-e", EXT, "--tools", "read", "--model", "fixture/first", "Read note.txt"], {
    cwd: home, stdio: ["ignore", "pipe", "pipe"], env: { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: home,
      PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_PARENT: "Boss", PI_SUBAGENT_PARENT_ID: `${process.pid}:boss`, PI_SUBAGENT_TITLE: "Reader" },
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    server.close();
    await fire("session_shutdown");
    rmSync(home, { recursive: true, force: true });
  });
  let out = "", err = "";
  child.stdout.on("data", (s) => out += s);
  child.stderr.on("data", (s) => err += s);
  const [code] = await once(child, "close");
  if (failure) throw failure;
  assert.equal(code, 0, err + out.slice(-600));
  assert.deepEqual(requests.map((r) => r.model), ["first", "second"]);
  assert.match(listing.content[0].text, /fixture\/second:high/);
  assert.match(JSON.stringify(requests[1].messages), /Read note.txt/);
  assert.match(JSON.stringify(requests[1].messages), /history-marker/);
  assert.match(out, /continued/);
});
