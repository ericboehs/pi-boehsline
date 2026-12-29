// A stand-in for pi's prompt queue, for the extensions that start turns: one
// run at a time, an async preflight, a bare prompt into a running turn refused
// (pi: "Agent is already processing"), sends from agent_settled run one by one
// after it. Any number of extensions on one bus, in the order given.
//
// Every scheduler and bg file goes to a temp folder: import this first.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const scratch = mkdtempSync(join(tmpdir(), "woken-pi-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
export const schedulerDir = join(scratch, "scheduler");
mkdirSync(join(schedulerDir, "sessions"), { recursive: true, mode: 0o700 });
for (const key of Object.keys(process.env)) if (key.startsWith("PI_")) delete process.env[key];
Object.assign(process.env, {
  PI_SCHEDULER_DIR: schedulerDir,
  PI_AGENT_DIR: scratch,
  PI_CODING_AGENT_DIR: scratch,
  PI_BG_DIR: join(scratch, "bg-logs"),
  PI_BG_STATE_DIR: join(scratch, "bg-state"),
  PI_BG_WAKE: "followUp",
  BOEHSLINE_CONFIG: join(scratch, "boehsline.json"),
});
delete process.env.TMUX;
delete process.env.BOEHSLINE_ENABLE;

export const tick = () => new Promise((resolve) => setImmediate(resolve));
export const settleTicks = async (n = 6) => { for (let i = 0; i < n; i += 1) await tick(); };

/** Nothing of the last pi process survives on globalThis. */
export function newProcess() {
  const slot = Symbol.for("pi-boehsline.scheduler.lifecycle");
  if (globalThis[slot]) globalThis[slot].current = undefined;
  globalThis[slot] = { exitInstalled: true };
  for (const name of ["bg.handoff", "bg.live", "bg.children", "bg.codemode-waiting"]) delete globalThis[Symbol.for(`pi-boehsline.${name}`)];
  delete globalThis[Symbol.for("pi-approval-guardian.temporary-bypass")];
  delete process.env.PI_TIMER_WAKE_ID;
  delete process.env.PI_TIMER_WAKE_SESSION;
}

let sessions = 0;
export function makeSession() {
  const id = `woken-${process.pid}-${++sessions}`;
  const cwd = mkdtempSync(join(scratch, "cwd-"));
  const file = join(scratch, `${id}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, cwd })}\n`);
  return { id, file, cwd, entries: [{ type: "message", message: { role: "assistant", content: [] } }] };
}

export function saveTimers(session, tasks) {
  session.entries.push({ type: "custom", customType: "session-scheduler:snapshot", data: { version: 1, sessionId: session.id, tasks } });
}

export const savedTimers = (session) =>
  session.entries.filter((entry) => entry.customType === "session-scheduler:snapshot").at(-1)?.data.tasks ?? [];

export function fakePi(session, extensions) {
  const bus = new Map();
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const state = { active: false, settling: false, ended: undefined };
  const queue = [];
  const deferred = [];
  const pi = {
    session,
    /** What reached the model, in order. */
    delivered: [],
    /** What pi would have refused and lost. */
    refused: [],
    notices: [],
    shutdowns: 0,
    /** pi's login check, after the input handlers: false refuses the prompt, and only pi's log hears of it. */
    login: async () => true,
    emitted: [],
    tools,
    commands,
  };
  const start = async (text, { user = false } = {}) => {
    state.active = true;
    pi.delivered.push(text);
    const ended = new Promise((resolve) => { state.ended = resolve; });
    if (user) {
      await fire("before_agent_start", { type: "before_agent_start", prompt: text, systemPromptOptions: { sections: {}, selectedTools: [], skills: [] } });
      await userMessage(text);
    }
    await ended;
  };
  const userMessage = async (text) => {
    const message = { role: "user", content: [{ type: "text", text }] };
    await fire("message_start", { type: "message_start", message });
    await fire("message_end", { type: "message_end", message });
    session.entries.push({ type: "message", message });
  };
  const fire = async (name, event) => {
    let result;
    for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
    return result;
  };
  const prompt = async (text, { deliverAs, source = "interactive" } = {}) => {
    if (state.settling) return void deferred.push(() => prompt(text, { deliverAs, source }));
    await fire("input", { type: "input", text, source });
    await tick();
    if (!state.active && !(await pi.login())) return void pi.refused.push(text);
    if (!state.active) return start(text, { user: true });
    if (deliverAs || source === "interactive") queue.push({ text, user: true });
    else pi.refused.push(text);
  };
  const custom = async (message, options = {}) => {
    if (state.active) return void queue.push({ text: message.content });
    if (state.settling) return void deferred.push(() => custom(message, options));
    if (options.triggerTurn) return start(message.content);
  };
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: session.cwd,
    isIdle: () => !state.active,
    isProjectTrusted: () => true,
    modelRegistry: { find: () => undefined, getAvailable: () => [], hasConfiguredAuth: () => false },
    shutdown: () => { pi.shutdowns += 1; },
    sessionManager: {
      getSessionId: () => session.id,
      getSessionFile: () => session.file,
      getBranch: () => session.entries,
      getEntries: () => session.entries,
    },
    ui: { notify: (message) => pi.notices.push(message), confirm: async () => true, setStatus() {}, setWidget() {}, theme: { fg: (_c, text) => text } },
  };
  const api = {
    on: (name, handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); return () => {}; },
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerShortcut() {}, registerMessageRenderer() {}, registerFlag() {},
    getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
    appendEntry: (customType, data) => { session.entries.push({ type: "custom", customType, data }); },
    sendUserMessage: (text, options) => { void prompt(text, { ...options, source: "extension" }); },
    sendMessage: (message, options) => { void custom(message, options); },
    events: {
      on: (name, fn) => { bus.set(name, [...(bus.get(name) ?? []), fn]); return () => {}; },
      emit: (name, data) => { pi.emitted.push(name); for (const fn of bus.get(name) ?? []) fn(data); },
    },
  };
  return Object.assign(pi, {
    ctx,
    api,
    async load() { for (const extension of extensions) await extension(api); return pi; },
    async start(reason = "startup") { await fire("session_start", { reason }); },
    async shutdown(reason = "quit") { await fire("session_shutdown", { reason }); },
    /** The owner types it. */
    type: (text) => { void prompt(text); },
    /** From his phone: Botsun's extension sends it, then says so. */
    phone(text, sessionId = session.id) {
      api.sendUserMessage(text);
      api.events.emit("botsun:owner-message", { sessionId, text });
    },
    /** Another agent's words, or an event subscription. */
    extension: (text) => api.sendUserMessage(text),
    busy: () => state.active,
    /** The running turn ends: what was queued into it was read, then agent_settled. */
    async endTurn({ aborted = false, afterQueue } = {}) {
      for (const { text, user } of queue.splice(0)) {
        pi.delivered.push(text);
        if (user) await userMessage(text);
      }
      afterQueue?.();
      state.active = false;
      const ended = state.ended;
      state.settling = true;
      await fire("agent_settled", { type: "agent_settled", aborted });
      state.settling = false;
      ended?.();
      void (async () => { for (const action of deferred.splice(0)) await action(); })();
      await settleTicks();
    },
    /** Let turns run until nothing is left to run. */
    async quiet() {
      for (let i = 0; i < 20; i += 1) {
        await settleTicks();
        if (!state.active) return;
        await pi.endTurn();
      }
      throw new Error("the chat never went quiet");
    },
  });
}
