import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import telegram from "../index.ts";

const pairedUser = 42;
const ok = (result) => Response.json({ ok: true, result });

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("Timed out waiting for the bridge");
}

function assistant(text, stopReason = "stop", errorMessage) {
  return { role: "assistant", stopReason, errorMessage, content: [
    { type: "thinking", thinking: "private reasoning" },
    { type: "text", text },
  ] };
}

async function fixture(t) {
  const profile = await mkdtemp(join(tmpdir(), "pi-telegram-2-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.HOME;
  process.env.PI_CODING_AGENT_DIR = profile;
  process.env.HOME = profile;
  const configPath = join(profile, "telegram.json");
  const botToken = randomInt(1_000_000_000, 9_000_000_000) + ":test-token";
  await writeFile(configPath, JSON.stringify({ botToken, allowedUserId: pairedUser, lastUpdateId: 5 }));
  const calls = [];
  const updates = [];
  const instances = [];
  t.mock.method(globalThis, "fetch", async (url, { body, signal }) => {
    const request = JSON.parse(body);
    const method = new URL(url).pathname.split("/").at(-1);
    calls.push({ method, request });
    if (method === "getUpdates") {
      while (!updates.length) await delay(5, undefined, { signal });
      return ok(updates.shift());
    }
    if (method === "sendMessage") return ok({ message_id: calls.length });
    return ok(true);
  });

  function create(sessionId) {
    const commands = new Map();
    const events = new Map();
    const prompts = [];
    const notices = [];
    const status = new Map();
    const ctx = {
      mode: "tui",
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionId },
      ui: {
        theme: { fg: (_color, text) => text },
        setStatus: (key, text) => status.set(key, text),
        notify: (text, type) => notices.push({ text, type }),
      },
    };
    telegram({
      registerCommand: (name, command) => commands.set(name, command),
      on: (name, handler) => events.set(name, handler),
      registerTool() {},
      sendUserMessage: (content) => prompts.push(content),
    });
    const instance = {
      ctx,
      notices,
      prompts,
      status,
      emit: (name, event) => events.get(name)(event, ctx),
      run: (name) => commands.get(name).handler("", ctx),
    };
    instances.push(instance);
    return instance;
  }

  t.after(async () => {
    try {
      for (const instance of instances.reverse()) await instance.emit("session_shutdown", { reason: "quit" });
    } finally {
      const key = Symbol.for("pi-telegram.connection-handoff");
      const handoff = globalThis[key];
      delete globalThis[key];
      clearTimeout(handoff?.releaseTimer);
      try {
        await handoff?.lock?.release();
      } finally {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
        await rm(profile, { recursive: true, force: true });
      }
    }
  });
  return { calls, configPath, create, profile, updates,
    sent: () => calls.filter(({ method }) => method === "sendMessage").map(({ request }) => request.text),
  };
}

const incoming = (id, text) => ({
  update_id: id,
  message: { message_id: id, text, chat: { id: pairedUser, type: "private" }, from: { id: pairedUser } },
});

test("uses the active profile and mirrors visible console text and only final errors", async (t) => {
  const f = await fixture(t);
  const session = f.create("first");
  await session.emit("session_start", { reason: "startup" });
  assert.ok((await stat(join(f.profile, "tmp", "telegram"))).isDirectory());
  await session.run("telegram-connect");
  const start = () => session.emit("before_agent_start", { messageType: "user", prompt: "local prompt", systemPrompt: "" });
  await start();
  await session.emit("agent_start", {});
  assert.ok(f.calls.some(({ method, request }) => method === "sendChatAction" && request.chat_id === pairedUser));
  await session.emit("message_end", { message: assistant("Progress", "toolUse") });
  await session.emit("message_end", { message: assistant("", "error", "Temporary error") });
  const longText = "x".repeat(4095) + "😀!";
  await session.emit("message_end", { message: assistant(longText) });
  await session.emit("agent_settled", { aborted: false });
  await waitFor(() => f.sent().length === 3);
  assert.equal(f.sent()[0], "Progress");
  assert.equal(f.sent().slice(1).join(""), longText);
  assert.deepEqual(f.sent().slice(1).map((text) => text.length), [4095, 3]);

  await start();
  await session.emit("message_end", { message: assistant("", "error", "Final error") });
  await session.emit("agent_settled", { aborted: false });
  await waitFor(() => f.sent().length === 4);
  assert.equal(f.sent()[3], "Final error");

  await session.run("telegram-disconnect");
  await start();
  await session.emit("message_end", { message: assistant("Keep local") });
  await session.emit("agent_settled", { aborted: false });
  assert.equal(f.sent().length, 4);
});

test("keeps Telegram replies and queued prompts routed through provider retries", async (t) => {
  const f = await fixture(t);
  const session = f.create("retry");
  const streamError = "OpenAI Responses stream ended before a terminal response event";
  let idle = true;
  let abortRequested = false;
  session.ctx.isIdle = () => idle;
  session.ctx.abort = () => { abortRequested = true; };
  const start = async (expected) => {
    assert.equal(session.prompts.shift()?.[0].text, `[telegram] ${expected}`);
    idle = false;
    await session.emit("before_agent_start", { messageType: "user", prompt: `[telegram] ${expected}`, systemPrompt: "" });
    await session.emit("agent_start", {});
  };
  const attempt = async (message) => {
    await session.emit("message_start", { message });
    await session.emit("message_update", { message });
    await session.emit("message_end", { message });
    await session.emit("agent_end", { messages: [message] });
  };
  const settle = async (aborted = false) => {
    idle = true;
    await session.emit("agent_settled", { aborted });
  };
  const receive = async (id, text) => {
    f.updates.push([incoming(id, text)]);
    await waitFor(() => f.calls.some(({ method, request }) => method === "getUpdates" && request.offset === id + 1));
  };

  await session.emit("session_start", { reason: "startup" });
  await session.run("telegram-connect");
  await receive(6, "first prompt");
  await start("first prompt");
  await receive(7, "queued prompt");
  await attempt(assistant("Partial failed output", "error", streamError));
  assert.deepEqual(f.sent(), [], "Do not forward errors while Pi may still recover");
  assert.deepEqual(session.prompts, [], "The next prompt waits until the current run settles");
  await session.emit("agent_start", {}); // Retry: no new before_agent_start.
  await attempt(assistant("Recovered reply"));
  await settle();
  assert.deepEqual(f.sent(), ["Recovered reply"]);

  await start("queued prompt");
  await attempt(assistant("", "error", streamError));
  await session.emit("agent_start", {});
  await attempt(assistant("", "error", streamError));
  await settle();
  assert.deepEqual(f.sent(), ["Recovered reply", streamError], "Report only the final failure");

  await receive(8, "prompt after final error");
  await start("prompt after final error");
  await attempt(assistant("Reply after final error"));
  await settle();
  assert.deepEqual(f.sent(), ["Recovered reply", streamError, "Reply after final error"]);

  await receive(9, "prompt to abort");
  await start("prompt to abort");
  await attempt(assistant("", "error", streamError));
  await receive(10, "/stop");
  assert.equal(abortRequested, true);
  await settle(true);
  assert.deepEqual(f.sent(), ["Recovered reply", streamError, "Reply after final error", "Aborted current turn."]);
});

test("refuses a second session before polling and lets it connect after disconnect", async (t) => {
  const f = await fixture(t);
  const owner = f.create("owner");
  const other = f.create("other");
  await owner.emit("session_start", { reason: "startup" });
  await other.emit("session_start", { reason: "startup" });
  await owner.run("telegram-connect");
  const callCount = f.calls.length;

  await other.run("telegram-connect");
  assert.equal(f.calls.length, callCount);
  assert.equal(other.status.get("telegram"), "telegram disconnected");
  assert.equal(other.notices.at(-1).type, "warning");
  assert.match(other.notices.at(-1).text, /already connected in another Pi session/);
  await other.run("telegram-status");
  assert.match(other.notices.at(-1).text, /stopped.*in use by another Pi session/);
  assert.equal(owner.status.get("telegram"), "telegram connected");

  await owner.run("telegram-disconnect");
  await other.run("telegram-connect");
  assert.equal(other.status.get("telegram"), "telegram connected");
  await other.run("telegram-status");
  assert.match(other.notices.at(-1).text, /polling: running/);
  assert.doesNotMatch(other.notices.at(-1).text, /in use by another Pi session/);
});

test("hands a Telegram /new to the replacement poller without consuming later updates", async (t) => {
  const f = await fixture(t);
  const old = f.create("old");
  const next = f.create("new");
  const other = f.create("other");
  await other.emit("session_start", { reason: "startup" });
  old.ctx.newSession = async () => {
    await old.emit("session_shutdown", { reason: "new", targetSessionFile: "new" });
    await other.run("telegram-connect");
    assert.match(other.notices.at(-1).text, /already connected in another Pi session/);
    await next.emit("session_start", { reason: "new" });
    return { cancelled: false };
  };
  await old.emit("session_start", { reason: "startup" });
  f.updates.push([incoming(6, "/new"), incoming(7, "after switch")]);
  await old.run("telegram-connect");
  await waitFor(() => old.prompts.length === 1);
  assert.deepEqual(old.prompts, ["/new-session"]);
  assert.equal(JSON.parse(await readFile(f.configPath, "utf8")).lastUpdateId, 6);
  f.updates.push([incoming(7, "after switch")]);
  await old.run("new-session");
  await waitFor(() => next.prompts.length === 1);
  assert.ok(f.calls.some(({ method, request }) => method === "getUpdates" && request.offset === 7));
  assert.match(f.sent()[0], /still connected/);
  assert.match(next.prompts[0][0].text, /after switch/);
  await next.emit("before_agent_start", { messageType: "user", prompt: next.prompts[0][0].text, systemPrompt: "" });
  await next.emit("agent_end", { messages: [assistant("Final text without a preview")] });
  await next.emit("agent_settled", { aborted: false });
  assert.ok(f.sent().includes("Final text without a preview"));
});

test("reconnects after a reload only if the previous instance was connected", async (t) => {
  const f = await fixture(t);
  const old = f.create("same-session");
  await old.emit("session_start", { reason: "startup" });
  await old.run("telegram-connect");
  await old.emit("session_shutdown", { reason: "reload" });

  const connected = f.create("same-session");
  await connected.emit("session_start", { reason: "reload" });
  assert.equal(f.calls.filter(({ method }) => method === "deleteWebhook").length, 2);
  await connected.run("telegram-disconnect");
  await connected.emit("session_shutdown", { reason: "reload" });

  const disconnected = f.create("same-session");
  await disconnected.emit("session_start", { reason: "reload" });
  assert.equal(f.calls.filter(({ method }) => method === "deleteWebhook").length, 2);
});
