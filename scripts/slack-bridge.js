#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Slack → NemoClaw bridge.
 *
 * Messages from Slack are forwarded to the OpenClaw agent running
 * inside the sandbox. Responses go back to the originating channel
 * or thread. Uses Slack Socket Mode (WebSocket) — no public URL needed.
 *
 * Zero npm dependencies — raw Node.js 22+ (built-in WebSocket).
 *
 * Env:
 *   SLACK_BOT_TOKEN     — Bot User OAuth Token (xoxb-...)
 *   SLACK_APP_TOKEN     — App-Level Token for Socket Mode (xapp-...)
 *   NVIDIA_API_KEY      — for inference
 *   SANDBOX_NAME        — sandbox name (default: nemoclaw)
 *   SLACK_ALLOWED_USERS — comma-separated Slack user IDs (optional, accepts all if unset)
 *   SLACK_CHANNELS      — comma-separated channel IDs to listen in (optional, accepts all if unset)
 *   SLACK_DM_POLICY     — "open" (default), "allowlist", or "disabled"
 *   SLACK_MENTION_ONLY  — "true" to require @mention in channels (default: true)
 *
 * Slack App setup:
 *   1. Create app at https://api.slack.com/apps
 *   2. Enable Socket Mode → generate App-Level Token (connections:write scope)
 *   3. Event Subscriptions → Subscribe to bot events:
 *        message.channels, message.im, app_mention
 *   4. Slash Commands → Create /nemoclaw command
 *   5. OAuth & Permissions → Bot Token Scopes:
 *        app_mentions:read, chat:write, channels:history, channels:read,
 *        im:history, im:read, im:write, reactions:read, reactions:write,
 *        files:read, commands, users:read
 *   6. Install to workspace → copy Bot User OAuth Token (xoxb-...)
 *   7. Invite bot to channels: /invite @YourBot
 */

const https = require("https");
const { execFile, execFileSync, spawn } = require("child_process");
const fs = require("fs");
const { resolveOpenshell } = require("../bin/lib/resolve-openshell");
const { shellQuote, validateName } = require("../bin/lib/runner");
const { parseAllowedChatIds, isChatAllowed } = require("../bin/lib/chat-filter");

// ── Configuration ─────────────────────────────────────────────────

const OPENSHELL = resolveOpenshell();
if (!OPENSHELL) {
  console.error("openshell not found on PATH or in common locations");
  process.exit(1);
}

const BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
const APP_TOKEN = process.env.SLACK_APP_TOKEN;
const API_KEY = process.env.NVIDIA_API_KEY;
const SANDBOX = process.env.SANDBOX_NAME || "nemoclaw";
try { validateName(SANDBOX, "SANDBOX_NAME"); } catch (e) { console.error(e.message); process.exit(1); }

const ALLOWED_USERS = parseAllowedChatIds(process.env.SLACK_ALLOWED_USERS);
const ALLOWED_CHANNELS = parseAllowedChatIds(process.env.SLACK_CHANNELS);
const DM_POLICY = process.env.SLACK_DM_POLICY || "open";
const MENTION_ONLY = process.env.SLACK_MENTION_ONLY !== "false";

if (!BOT_TOKEN) { console.error("SLACK_BOT_TOKEN required (xoxb-...)"); process.exit(1); }
if (!APP_TOKEN) { console.error("SLACK_APP_TOKEN required (xapp-...)"); process.exit(1); }
if (!API_KEY) { console.error("NVIDIA_API_KEY required"); process.exit(1); }

let botUserId = null;

// Per-thread session tracking
const sessions = new Map();
const SESSION_MAX_AGE_MS = 30 * 60 * 1000; // 30 min idle timeout
const busyThreads = new Set();

// ── Slack Web API ─────────────────────────────────────────────────

function slackApi(method, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      {
        hostname: "slack.com",
        path: `/api/${method}`,
        method: "POST",
        timeout: 30000,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(data),
          Authorization: `Bearer ${BOT_TOKEN}`,
        },
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(buf);
            if (!parsed.ok) {
              console.error(`[slack-api] ${method} failed: ${parsed.error}`);
            }
            resolve(parsed);
          } catch {
            resolve({ ok: false, error: buf });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Slack API request to ${method} timed out`));
    });
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

// ── Block Kit rendering ──────────────────────────────────────────

function renderBlocks(text) {
  const blocks = [];
  const parts = text.split(/(```[\s\S]*?```)/g);

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("```") && trimmed.endsWith("```")) {
      const code = trimmed.slice(3, -3).replace(/^\w+\n/, "");
      blocks.push({
        type: "rich_text",
        elements: [{
          type: "rich_text_preformatted",
          elements: [{ type: "text", text: code.slice(0, 3000) }],
        }],
      });
    } else {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: trimmed.slice(0, 3000) },
      });
    }
  }

  return blocks.slice(0, 50);
}

// ── Message sending ──────────────────────────────────────────────

async function postMessage(channel, text, threadTs) {
  const blocks = renderBlocks(text);

  if (blocks.length > 0) {
    const res = await slackApi("chat.postMessage", {
      channel,
      text: text.slice(0, 3000),
      blocks,
      thread_ts: threadTs,
      unfurl_links: false,
      unfurl_media: false,
    });
    if (!res.ok && res.error !== "not_in_channel") {
      await postPlainMessage(channel, text, threadTs);
    }
  } else {
    await postPlainMessage(channel, text, threadTs);
  }
}

async function postPlainMessage(channel, text, threadTs) {
  const chunks = [];
  for (let i = 0; i < text.length; i += 3900) {
    chunks.push(text.slice(i, i + 3900));
  }
  for (const chunk of chunks) {
    await slackApi("chat.postMessage", {
      channel,
      text: chunk,
      thread_ts: threadTs,
      unfurl_links: false,
    });
  }
}

// ── Reactions (ack pattern: eyes on receipt, check on done) ──────

async function react(channel, ts, name) {
  await slackApi("reactions.add", { channel, timestamp: ts, name }).catch(() => {});
}

async function unreact(channel, ts, name) {
  await slackApi("reactions.remove", { channel, timestamp: ts, name }).catch(() => {});
}

// ── User resolution ──────────────────────────────────────────────

const userCache = new Map();

async function resolveUser(userId) {
  if (userCache.has(userId)) return userCache.get(userId);
  const res = await slackApi("users.info", { user: userId });
  const name = res.ok ? (res.user.real_name || res.user.name) : userId;
  userCache.set(userId, name);
  return name;
}

// ── Session management ───────────────────────────────────────────

function getSessionId(channel, threadTs) {
  return `${channel}:${threadTs}`.replace(/[^a-zA-Z0-9-]/g, "-");
}

function touchSession(sessionId) {
  const session = sessions.get(sessionId) || { messages: [], lastActive: 0 };
  session.lastActive = Date.now();
  sessions.set(sessionId, session);
  return session;
}

function pruneStaleSessions() {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.lastActive > SESSION_MAX_AGE_MS) {
      sessions.delete(id);
    }
  }
}

// ── Run agent inside sandbox ──────────────────────────────────────

function runAgentInSandbox(message, sessionId) {
  return new Promise((resolve) => {
    const sshConfig = execFileSync(OPENSHELL, ["sandbox", "ssh-config", SANDBOX], { encoding: "utf-8" });

    const confDir = fs.mkdtempSync("/tmp/nemoclaw-slack-ssh-");
    const confPath = `${confDir}/config`;
    fs.writeFileSync(confPath, sshConfig, { mode: 0o600 });

    const safeSessionId = String(sessionId).replace(/[^a-zA-Z0-9-]/g, "");
    const cmd = `export NVIDIA_API_KEY=${shellQuote(API_KEY)} && nemoclaw-start openclaw agent --agent main --local -m ${shellQuote(message)} --session-id ${shellQuote("slack-" + safeSessionId)}`;

    const proc = spawn("ssh", ["-T", "-F", confPath, `openshell-${SANDBOX}`, cmd], {
      timeout: 180000,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));

    proc.on("close", (code) => {
      try { fs.unlinkSync(confPath); fs.rmdirSync(confDir); } catch { /* ignored */ }

      const lines = stdout.split("\n");
      const responseLines = lines.filter(
        (l) =>
          !l.startsWith("Setting up NemoClaw") &&
          !l.startsWith("[plugins]") &&
          !l.startsWith("(node:") &&
          !l.includes("NemoClaw ready") &&
          !l.includes("NemoClaw registered") &&
          !l.includes("openclaw agent") &&
          !l.includes("┌─") &&
          !l.includes("│ ") &&
          !l.includes("└─") &&
          l.trim() !== "",
      );

      const response = responseLines.join("\n").trim();

      if (response) {
        resolve(response);
      } else if (code !== 0) {
        resolve(`Agent exited with code ${code}.\n\`\`\`\n${stderr.trim().slice(0, 1000)}\n\`\`\``);
      } else {
        resolve("_(no response)_");
      }
    });

    proc.on("error", (err) => {
      resolve(`Error: ${err.message}`);
    });
  });
}

// ── Access control helper ─────────────────────────────────────────

function shouldProcessMessage(event) {
  if (event.bot_id || event.user === botUserId) return false;
  if (event.subtype && event.subtype !== "file_share") return false;

  const isDM = event.channel_type === "im";
  const isMention = (event.text || "").includes(`<@${botUserId}>`);

  if (isDM) {
    if (DM_POLICY === "disabled") return false;
    if (DM_POLICY === "allowlist" && !isChatAllowed(ALLOWED_USERS, event.user)) {
      return "dm_blocked";
    }
  }

  if (!isDM && MENTION_ONLY && !isMention) return false;
  if (!isDM && !isChatAllowed(ALLOWED_CHANNELS, event.channel)) return false;
  if (!isChatAllowed(ALLOWED_USERS, event.user)) return "user_blocked";

  return true;
}

// ── Event handlers ────────────────────────────────────────────────

async function handleMessage(event) {
  const check = shouldProcessMessage(event);
  if (check === false) return;
  if (check === "dm_blocked") {
    await postPlainMessage(event.channel,
      "Sorry, I'm not configured to chat with you directly. Ask an admin to add you.", event.ts);
    return;
  }
  if (check === "user_blocked") {
    console.log(`[slack] Blocked message from unauthorized user ${event.user}`);
    return;
  }

  // Extract text (strip bot mention)
  let text = event.text || "";
  if (botUserId) {
    text = text.replace(new RegExp(`<@${botUserId}>\\s*`, "g"), "").trim();
  }
  if (!text.trim()) return;

  const channel = event.channel;
  const threadTs = event.thread_ts || event.ts;
  const sessionId = getSessionId(channel, threadTs);
  const userName = await resolveUser(event.user);

  console.log(`[${channel}] ${userName}: ${text.slice(0, 120)}`);

  // Per-thread serialization
  if (busyThreads.has(sessionId)) {
    await postPlainMessage(channel, "Still processing your previous message.", threadTs);
    return;
  }

  const session = touchSession(sessionId);
  session.messages.push({ role: "user", content: text, user: userName });

  // Ack reaction
  await react(channel, event.ts, "eyes");
  busyThreads.add(sessionId);

  try {
    const response = await runAgentInSandbox(text, sessionId);
    console.log(`[${channel}] agent: ${response.slice(0, 120)}...`);

    session.messages.push({ role: "assistant", content: response });

    await unreact(channel, event.ts, "eyes");
    await react(channel, event.ts, "white_check_mark");

    await postMessage(channel, response, threadTs);
  } catch (err) {
    await unreact(channel, event.ts, "eyes");
    await react(channel, event.ts, "x");
    await postMessage(channel, `Error: ${err.message}`, threadTs);
  } finally {
    busyThreads.delete(sessionId);
  }
}

async function handleSlashCommand(payload) {
  const text = (payload.text || "").trim();
  const channel = payload.channel_id;
  const userId = payload.user_id;

  if (!isChatAllowed(ALLOWED_USERS, userId)) {
    return { text: "You're not authorized to use this command." };
  }

  if (!text || text === "help") {
    return {
      response_type: "ephemeral",
      text: [
        "*NemoClaw Slack Bridge*",
        "",
        "`/nemoclaw <message>` — Send a message to the agent",
        "`/nemoclaw status` — Check sandbox status",
        "`/nemoclaw reset` — Clear your session history",
        "",
        "Or just @mention the bot in a channel.",
      ].join("\n"),
    };
  }

  if (text === "status") {
    // Run sandbox check async to avoid blocking the 3s Socket Mode ACK deadline
    setImmediate(() => {
      execFile(OPENSHELL, ["sandbox", "list"], { encoding: "utf-8", timeout: 5000 }, (_err, stdout) => {
        const sandboxStatus = stdout?.trim() || "openshell not reachable";
        slackApi("chat.postEphemeral", {
          channel,
          user: userId,
          text: `*Sandbox Status*\n\`\`\`\n${sandboxStatus}\n\`\`\`\nSessions active: ${sessions.size}`,
        });
      });
    });
    return { response_type: "ephemeral", text: `:hourglass_flowing_sand: Checking sandbox status...` };
  }

  if (text === "reset") {
    const ownSessionId = getSessionId(channel, `slash-${userId}`);
    const cleared = sessions.delete(ownSessionId) ? 1 : 0;
    return { response_type: "ephemeral", text: `Cleared ${cleared} session(s).` };
  }

  // Treat as agent message — respond async (slash commands have 3s timeout)
  const sessionId = getSessionId(channel, `slash-${userId}`);
  const session = touchSession(sessionId);
  const userName = await resolveUser(userId);
  session.messages.push({ role: "user", content: text, user: userName });

  process.nextTick(async () => {
    const thinkRes = await slackApi("chat.postMessage", {
      channel,
      text: `:hourglass_flowing_sand: _Processing..._`,
    });
    const thinkTs = thinkRes.ts;

    try {
      const response = await runAgentInSandbox(text, sessionId);
      session.messages.push({ role: "assistant", content: response });

      const blocks = renderBlocks(response);
      await slackApi("chat.update", {
        channel,
        ts: thinkTs,
        text: response.slice(0, 3000),
        blocks,
      });
    } catch (err) {
      await slackApi("chat.update", {
        channel,
        ts: thinkTs,
        text: `:x: Error: ${err.message}`,
      });
    }
  });

  return { response_type: "in_channel", text: `:hourglass_flowing_sand: _Processing..._` };
}

// ── Socket Mode (WebSocket) ───────────────────────────────────────

function getSocketUrl() {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "slack.com",
        path: "/api/apps.connections.open",
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Bearer ${APP_TOKEN}`,
        },
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(buf);
            if (parsed.ok) {
              resolve(parsed.url);
            } else {
              reject(new Error(`Socket Mode connect failed: ${parsed.error}`));
            }
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.write("");
    req.end();
  });
}

function connectWebSocket(url) {
  const ws = new WebSocket(url);

  ws.addEventListener("open", () => {
    console.log("[slack] WebSocket connected");
  });

  ws.addEventListener("message", async (wsEvent) => {
    let data;
    try {
      data = JSON.parse(wsEvent.data);
    } catch {
      return;
    }

    // Envelope acknowledgment (must ack within 3 seconds)
    if (data.envelope_id) {
      if (data.type === "slash_commands") {
        const response = await handleSlashCommand(data.payload);
        ws.send(JSON.stringify({ envelope_id: data.envelope_id, payload: response }));
        return;
      }
      ws.send(JSON.stringify({ envelope_id: data.envelope_id }));
    }

    if (data.type === "hello") {
      console.log("[slack] Socket Mode handshake complete");
      return;
    }

    if (data.type === "disconnect") {
      console.log(`[slack] Disconnect: ${data.reason || "unknown"}`);
      ws.close();
      return;
    }

    if (data.type === "events_api") {
      const event = data.payload?.event;
      if (!event) return;

      if (event.type === "message" || event.type === "app_mention") {
        await handleMessage(event);
      }
    }
  });

  ws.addEventListener("close", (ev) => {
    console.log(`[slack] WebSocket closed (code: ${ev.code}), reconnecting in 5s...`);
    setTimeout(() => startSocket(), 5000);
  });

  ws.addEventListener("error", (err) => {
    console.error("[slack] WebSocket error:", /** @type {any} */ (err).message || err);
  });
}

async function startSocket() {
  try {
    const url = await getSocketUrl();
    connectWebSocket(url);
  } catch (err) {
    console.error("[slack] Failed to get Socket URL:", err.message);
    console.log("[slack] Retrying in 10s...");
    setTimeout(() => startSocket(), 10000);
  }
}

// ── Session pruning interval ──────────────────────────────────────

setInterval(pruneStaleSessions, 5 * 60 * 1000);

// ── Main ──────────────────────────────────────────────────────────

async function main() {
  const authRes = await slackApi("auth.test", {});
  if (!authRes.ok) {
    console.error("Failed to authenticate with Slack:", authRes.error);
    process.exit(1);
  }

  botUserId = authRes.user_id;

  const policyDesc = {
    dm: DM_POLICY,
    mention: MENTION_ONLY ? "required" : "any message",
    users: ALLOWED_USERS ? `${ALLOWED_USERS.length} allowed` : "all",
    channels: ALLOWED_CHANNELS ? `${ALLOWED_CHANNELS.length} allowed` : "all",
  };

  console.log("");
  console.log("  ┌─────────────────────────────────────────────────────┐");
  console.log("  │  NemoClaw Slack Bridge                              │");
  console.log("  │                                                     │");
  console.log(`  │  Bot:       @${(authRes.user + "                   ").slice(0, 36)}│`);
  console.log(`  │  Team:      ${(authRes.team + "                    ").slice(0, 39)}│`);
  console.log("  │  Sandbox:   " + (SANDBOX + "                             ").slice(0, 39) + "│");
  console.log("  │  Mode:      Socket Mode (WebSocket)                 │");
  console.log("  │                                                     │");
  console.log(`  │  DMs:       ${(policyDesc.dm + "                            ").slice(0, 39)}│`);
  console.log(`  │  Mentions:  ${(policyDesc.mention + "                       ").slice(0, 39)}│`);
  console.log(`  │  Users:     ${(policyDesc.users + "                         ").slice(0, 39)}│`);
  console.log(`  │  Channels:  ${(policyDesc.channels + "                      ").slice(0, 39)}│`);
  console.log("  │                                                     │");
  console.log("  │  /nemoclaw help — slash command reference           │");
  console.log("  │  Run 'openshell term' to monitor + approve egress.  │");
  console.log("  └─────────────────────────────────────────────────────┘");
  console.log("");

  startSocket();
}

main();
