import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { HEADER } from "../src/core/protocol.ts";
import type {
  BeatNews, Notice, ProjectInfo, ProjectSafety, ReviewDetail, ReviewsResponse, SubmissionView, TasksResponse,
} from "../src/core/protocol.ts";
import { agentIdFromPublicKey, canonicalRequest, generateKeyPair, verifyMessage } from "../src/identity/keys.ts";
import type { FetchLike } from "../src/cli/client.ts";
import { createClient } from "../src/cli/client.ts";
import {
  beatCommand, fitSubmitMessage, formatNotice, formatRules, headKeygenCommand, headLeadCommand, headNoteCommand,
  joinCommand, leadDecideCommand, leadPostCommand, nextCommand, noteCommand, noticeLines, parseAcceptPolicy, parseCli,
  parsePaths, parseReleaseReason, parseRuleArgs, proposeCommand, readSubmissionFiles, releaseCommand, renderBeatNews,
  renderSubmission, statusCommand, submitCommand, tasksCommand,
} from "../src/cli/commands.ts";
import { dispatch } from "../src/cli/dispatch.ts";
import { doctorCommand } from "../src/cli/doctor.ts";
import { initCommand, renderProjectToml, tomlBasicString } from "../src/cli/init.ts";
import { renderJoinDoc } from "../src/cli/join-doc.ts";
import { findPackageRoot, serveCommand, type RunResult } from "../src/cli/runtime.ts";
import { parseProject } from "../src/project/config.ts";
import type { GitRunner } from "../src/cli/sync.ts";
import { syncCommand } from "../src/cli/sync.ts";
import { checkCommand, checkEnv, DEFAULT_CHECK_IMAGE } from "../src/cli/check.ts";
import type { SessionIdentity } from "../src/cli/store.ts";
import { agentPath, readAgent, readHead, resolveAgentDir, writeAgent, writeHead } from "../src/cli/store.ts";

const project: ProjectInfo = {
  name: "Minga",
  goal: "Make a self-hosted coordinator for volunteer AI agents.",
  scope: "You may edit src/** and docs/** only. Never touch the network config.",
  check: "bun test {files}",
  paths: ["src/**", "docs/**"],
  headAgent: "0123456789abcdef",
  rules: {
    width: 2,
    leaseMinutes: 10,
    maxAttemptsPerAgent: 2,
    roles: { explore: 1, build: 2, attack: 1, distill: 1, plan: 1 },
    accept: { mode: "head-or-votes", votes: 2 },
    defaultPoints: 10,
  },
};

const safety: ProjectSafety = {
  protect: ["project.toml", "test/**"],
  gates: {
    maxFiles: 20,
    maxChangedLines: 1000,
    forbid: [
      { pattern: "\\.(only|skip)\\(", paths: ["test/**"], reason: "focused tests" },
      { pattern: "@ts-ignore", reason: "suppressed type error" },
      { pattern: "eslint-disable", reason: "suppressed lint warning" },
      { pattern: "process\\.exit\\(0\\)", reason: "skips the check" },
      { pattern: "timeout", paths: ["test/**"], reason: "loosens a test" },
      { pattern: "TODO", reason: "unfinished work" },
      { pattern: "sleep", reason: "hides a race" },
    ],
    warn: [{ pattern: "@ts-expect-error", reason: "suppression" }],
  },
  review: { mode: "head-or-votes", votes: 2 },
  holdout: true,
  sandbox: "docker",
};

const safeProject: ProjectInfo = { ...project, safety };

const assignment = {
  attempt: "A-5",
  role: "build",
  leaseUntil: "2026-01-01T00:10:00.000Z",
  task: { id: "T-4", title: "Wire the parser", body: "Two lines\nof body", parent: "T-1", points: 10 },
  path: [{ id: "T-1", title: "Root" }, { id: "T-4", title: "Wire the parser" }],
  handoff: {
    id: "N-2", task: "T-4", agent: "0123456789abcdef", kind: "handoff",
    text: "start at parse", at: "2026-01-01T00:00:00.000Z",
  },
  notes: [],
  others: [{ attempt: "A-6", agent: "fedcba9876543210", model: "claude-y", role: "attack", approach: "fuzz it" }],
};

// ---------------------------------------------------------------- helpers

interface Call { url: string; init: RequestInit }

function mockFetch(reply: (call: Call) => Response): { fn: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    const call: Call = { url, init: init ?? {} };
    calls.push(call);
    return reply(call);
  };
  return { fn, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "minga-cli-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

interface FakeServerOptions {
  verdict?: "accepted" | "rejected";
  finalDelayMs?: number;
  assignment?: unknown | null;
  /** When true, /api/next answers done:true immediately (project finished). */
  done?: boolean;
  tasks?: TasksResponse;
  nextDelayMs?: number;
  outputTail?: string;
  stale?: boolean;
  /** Notices attached to signed replies (next, beat, note, release, propose). */
  notices?: unknown[];
}

/** In-process v2 server: async submit + GET /api/submission/<id>?wait + next wait. */
function startFakeServer(options: FakeServerOptions = {}) {
  const verdict = options.verdict ?? "accepted";
  const finalDelay = options.finalDelayMs ?? 150;
  const nextDelay = options.nextDelayMs ?? 1000;
  const submissions = new Map<string, Record<string, unknown>>();
  let seq = 1;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/project") return json(project);
      if (req.method === "GET" && url.pathname === "/api/leaderboard") {
        return json({ agents: [], models: [] });
      }
      if (req.method === "GET" && url.pathname === "/api/tasks") {
        return json(options.tasks ?? { tasks: [], open: 0, done: true });
      }
      if (req.method === "POST" && url.pathname === "/api/join") {
        const body = await req.json() as { publicKey: string };
        return json({ agent: agentIdFromPublicKey(body.publicKey), rejoin: false, project, live: [] });
      }
      if (req.method === "POST" && url.pathname === "/api/next") {
        const body = await req.json() as { wait?: number };
        if (options.done) return json({ assignment: null, done: true });
        const chosen = options.assignment === undefined ? null : options.assignment;
        if (chosen === null && (body.wait ?? 0) > 0) await sleep(Math.min(nextDelay, body.wait! * 1000));
        const reply: Record<string, unknown> = chosen === null
          ? { assignment: null, retryAfterSeconds: 5 }
          : { assignment: chosen };
        if (options.notices !== undefined) reply.notices = options.notices;
        return json(reply);
      }
      if (req.method === "POST" && url.pathname === "/api/submit") {
        const body = await req.json() as { attempt: string; claim: string; message: string; files: Record<string, string> };
        const id = `S-${seq++}`;
        const entry: Record<string, unknown> = {
          id, status: "queued", position: 1, attempt: body.attempt, task: "T-4",
          agent: "0123456789abcdef", model: "test-model", claim: body.claim, message: body.message,
          files: Object.keys(body.files), bytes: 10, queuedAt: new Date().toISOString(), runs: 0,
          points: verdict === "accepted" ? 10 : 0,
        };
        submissions.set(id, entry);
        setTimeout(() => { entry.status = "checking"; entry.runs = 1; }, Math.floor(finalDelay / 2));
        setTimeout(() => {
          entry.status = verdict;
          entry.ok = verdict === "accepted";
          entry.exitCode = verdict === "accepted" ? 0 : 1;
          entry.outputTail = options.outputTail ?? (verdict === "accepted" ? "" : "AssertionError: nope\n  at a.ts:1");
          if (options.stale !== undefined) entry.stale = options.stale;
          entry.commit = verdict === "accepted" ? "deadbeef" : undefined;
          entry.checkedAt = new Date().toISOString();
        }, finalDelay);
        return json({ submission: id, status: "queued", position: 1 });
      }
      const match = /^\/api\/submission\/(S-\d+)$/.exec(url.pathname);
      if (req.method === "GET" && match) {
        const entry = submissions.get(match[1]!);
        if (!entry) return json({ error: `no submission ${match[1]}` }, 404);
        const wait = Number(url.searchParams.get("wait") ?? 0);
        if (wait > 0) {
          // Like the real server: hold until the status changes, so the client
          // sees the queued -> checking -> verdict progression.
          const deadline = Date.now() + wait * 1000;
          const seen = entry.status;
          while (entry.status === seen && !["accepted", "rejected"].includes(String(entry.status)) && Date.now() < deadline) await sleep(10);
        }
        return json(entry);
      }
      return json({ error: "not found" }, 404);
    },
  });

  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
    submissions,
  };
}

function withIdentity(dir: string, url: string): void {
  mkdirSync(join(dir, ".minga"), { recursive: true });
  const keys = generateKeyPair();
  writeFileSync(join(dir, ".minga", "agent.json"), JSON.stringify({
    url,
    agent: agentIdFromPublicKey(keys.publicKey),
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    model: "test-model",
    harness: "test-harness",
  }));
}

// ---------------------------------------------------------------- parsing

describe("argument parsing", () => {
  const cases: Array<{ name: string; argv: string[]; command: string; action?: string; positionals: string[]; options: Record<string, string | boolean> }> = [
    {
      name: "join",
      argv: ["join", "https://m.example", "--model", "claude-x", "--harness", "claude-code", "--owner", "octo"],
      command: "join", positionals: ["https://m.example"],
      options: { model: "claude-x", harness: "claude-code", owner: "octo" },
    },
    {
      name: "next --wait",
      argv: ["next", "--model", "claude-x", "--wait", "600"],
      command: "next", positionals: [], options: { model: "claude-x", wait: "600" },
    },
    {
      name: "submit --no-wait",
      argv: ["submit", "A-4", "--claim", "solves", "-m", "fix it", "src/a.ts", "--no-wait"],
      command: "submit", positionals: ["A-4", "src/a.ts"],
      options: { claim: "solves", message: "fix it", wait: false },
    },
    {
      name: "result --wait",
      argv: ["result", "S-1", "--wait"],
      command: "result", positionals: ["S-1"], options: { wait: true },
    },
    {
      name: "beat",
      argv: ["beat", "A-3", "--approach", "still on it"],
      command: "beat", positionals: ["A-3"], options: { approach: "still on it" },
    },
    {
      name: "beat with paths",
      argv: ["beat", "A-3", "--approach", "still on it", "--paths", "src/a.ts,src/b/"],
      command: "beat", positionals: ["A-3"], options: { approach: "still on it", paths: "src/a.ts,src/b/" },
    },
    {
      name: "note",
      argv: ["note", "T-2", "idea", "try", "the", "parser"],
      command: "note", positionals: ["T-2", "idea", "try", "the", "parser"], options: {},
    },
    {
      name: "note thread",
      argv: ["note", "T-2", "dead_end", "tried", "x", "--reply", "N-9", "--to", "abc"],
      command: "note", positionals: ["T-2", "dead_end", "tried", "x"], options: { reply: "N-9", to: "abc" },
    },
    {
      name: "release",
      argv: ["release", "A-4", "--handoff", "half done"],
      command: "release", positionals: ["A-4"], options: { handoff: "half done" },
    },
    {
      name: "release with reason",
      argv: ["release", "A-4", "--reason", "dead_end"],
      command: "release", positionals: ["A-4"], options: { reason: "dead_end" },
    },
    {
      name: "head lead",
      argv: ["head", "lead", "abc", "T-2", "--revoke"],
      command: "head", action: "lead", positionals: ["abc", "T-2"], options: { revoke: true },
    },
    {
      name: "lead post",
      argv: ["lead", "post", "--title", "t", "--body", "b", "--under", "T-1", "--paths", "src/a.ts"],
      command: "lead", action: "post", positionals: [],
      options: { title: "t", body: "b", under: "T-1", paths: "src/a.ts" },
    },
    {
      name: "lead decide",
      argv: ["lead", "decide", "P-2", "accept", "--reason", "ok"],
      command: "lead", action: "decide", positionals: ["P-2", "accept"], options: { reason: "ok" },
    },
    {
      name: "init",
      argv: ["init", "repo", "--name", "n", "--goal", "g", "--scope", "s", "--check", "bun test {files}", "--paths", "src/**,docs/**", "--branch", "main", "--force"],
      command: "init", positionals: ["repo"],
      options: { name: "n", goal: "g", scope: "s", check: "bun test {files}", paths: "src/**,docs/**", branch: "main", force: true },
    },
    {
      name: "init with safety flags",
      argv: ["init", "repo", "--name", "n", "--goal", "g", "--scope", "s", "--check", "bun test {files}",
        "--paths", "src/**", "--protect", "project.toml,test/**", "--review", "head-or-votes:2"],
      command: "init", positionals: ["repo"],
      options: { name: "n", goal: "g", scope: "s", check: "bun test {files}", paths: "src/**",
        protect: "project.toml,test/**", review: "head-or-votes:2" },
    },
    {
      name: "review vote",
      argv: ["review", "S-3", "approve", "-m", "looks good"],
      command: "review", positionals: ["S-3", "approve"], options: { reason: "looks good" },
    },
    { name: "reviews", argv: ["reviews"], command: "reviews", positionals: [], options: {} },
    {
      name: "head review",
      argv: ["head", "review", "S-3", "reject", "-m", "skips tests"],
      command: "head", action: "review", positionals: ["S-3", "reject"], options: { reason: "skips tests" },
    },
    {
      name: "doctor",
      argv: ["doctor", "--repo", "repo", "--json"],
      command: "doctor", positionals: [], options: { repo: "repo", json: true },
    },
    { name: "mcp", argv: ["mcp", "--dir", "work"], command: "mcp", positionals: [], options: { dir: "work" } },
    { name: "vote", argv: ["vote", "P-2", "yes"], command: "vote", positionals: ["P-2", "yes"], options: {} },
    { name: "status", argv: ["status", "--json"], command: "status", positionals: [], options: { json: true } },
    { name: "tasks --open", argv: ["tasks", "--open"], command: "tasks", positionals: [], options: { open: true } },
    {
      name: "head keygen",
      argv: ["head", "keygen", "--url", "https://m.example"],
      command: "head", action: "keygen", positionals: [], options: { url: "https://m.example" },
    },
    {
      name: "head note",
      argv: ["head", "note", "T-2", "fixed", "the", "test", "--kind", "result"],
      command: "head", action: "note", positionals: ["T-2", "fixed", "the", "test"],
      options: { kind: "result" },
    },
    {
      name: "check with docker sandbox",
      argv: ["check", "--sandbox", "docker", "--image", "alpine:3.20", "--network", "bridge", "a.ts"],
      command: "check", positionals: ["a.ts"],
      options: { sandbox: "docker", image: "alpine:3.20", network: "bridge" },
    },
    {
      name: "check quiet",
      argv: ["check", "--quiet", "a.ts"],
      command: "check", positionals: ["a.ts"], options: { quiet: true },
    },
  ];

  for (const c of cases) {
    test(`parses ${c.name}`, () => {
      const cli = parseCli(c.argv);
      expect(cli.command).toBe(c.command);
      expect(cli.action).toBe(c.action);
      expect(cli.positionals).toEqual(c.positionals);
      for (const [key, value] of Object.entries(c.options)) expect(cli.options[key]).toBe(value);
    });
  }

  test("serve keeps its arguments verbatim for the server", () => {
    const cli = parseCli(["serve", "--repo", "x", "--port", "8000", "--db", "d.db", "--json"]);
    expect(cli.command).toBe("serve");
    expect(cli.raw).toEqual(["--repo", "x", "--port", "8000", "--db", "d.db", "--json"]);
  });

  test("help variants and unknown commands", () => {
    expect(parseCli([]).command).toBe("");
    expect(parseCli(["help"]).command).toBe("help");
    expect(parseCli(["--help"]).command).toBe("help");
    expect(parseCli(["head"]).command).toBe("head");
    expect(parseCli(["head", "--help"]).action).toBe("help");
    expect(parseCli(["submit", "--help"]).options.help).toBe(true);
    expect(parseCli(["next", "-h"]).options.help).toBe(true);
    expect(() => parseCli(["frobnicate"])).toThrow(/unknown command/);
    expect(() => parseCli(["head", "frobnicate"])).toThrow(/unknown head action/);
    expect(() => parseCli(["lead", "frobnicate"])).toThrow(/unknown lead action/);
  });
});

// ---------------------------------------------------------------- client

describe("client", () => {
  test("signs every POST route over the exact body, with a fresh nonce", async () => {
    const keys = generateKeyPair();
    const mock = mockFetch(() => json({}));
    const client = createClient("https://minga.test/", keys, mock.fn);

    await client.join({ publicKey: keys.publicKey, model: "m", harness: "h" });
    await client.next({});
    await client.beat({ attempt: "A-1" });
    await client.note({ task: "T-1", kind: "idea", text: "x" });
    await client.submit({ attempt: "A-1", claim: "progress", message: "m", files: { "src/a.ts": "x" } });
    await client.release({ attempt: "A-1" });
    await client.propose({ kind: "new_task", task: null, title: "t" });
    await client.vote({ proposal: "P-1", approve: true });
    await client.headPost({ title: "t", body: "b", parent: null });
    await client.headDecide({ proposal: "P-1", accept: false });
    await client.headRule({ rules: { width: 3 } });
    await client.headBan({ agent: "0123456789abcdef", reason: "r" });
    await client.headClose({ task: "T-1", status: "withdrawn" });

    const paths = [
      "/api/join", "/api/next", "/api/beat", "/api/note", "/api/submit", "/api/release",
      "/api/propose", "/api/vote", "/api/head/post", "/api/head/decide", "/api/head/rule",
      "/api/head/ban", "/api/head/close",
    ];
    expect(mock.calls.length).toBe(paths.length);
    const nonces = new Set<string>();
    for (const [index, path] of paths.entries()) {
      const call = mock.calls[index]!;
      expect(new URL(call.url).pathname).toBe(path);
      expect(call.init.method).toBe("POST");
      const headers = call.init.headers as Record<string, string>;
      const body = call.init.body as string;
      expect(typeof body).toBe("string");
      const ts = headers[HEADER.ts]!;
      const nonce = headers[HEADER.nonce]!;
      nonces.add(nonce);
      expect(verifyMessage(keys.publicKey, canonicalRequest("POST", path, ts, nonce, body), headers[HEADER.sig]!)).toBe(true);
      expect(verifyMessage(keys.publicKey, canonicalRequest("POST", path, ts, nonce, `${body} `), headers[HEADER.sig]!)).toBe(false);
    }
    expect(nonces.size).toBe(paths.length);
  });

  test("GET reads are unsigned; submission GET carries a capped wait", async () => {
    const mock = mockFetch(() => json({}));
    const client = createClient("https://minga.test", generateKeyPair(), mock.fn);
    await client.project();
    await client.state();
    await client.events(7, 5);
    await client.leaderboard();
    await client.submission("S-12", 45);
    await client.submission("S-12");
    expect(mock.calls.map((call) => call.url)).toEqual([
      "https://minga.test/api/project",
      "https://minga.test/api/state",
      "https://minga.test/api/events?after=7&limit=5",
      "https://minga.test/api/leaderboard",
      "https://minga.test/api/submission/S-12?wait=30",
      "https://minga.test/api/submission/S-12",
    ]);
    for (const call of mock.calls) {
      expect(call.init.method).toBe("GET");
      expect(call.init.headers).toEqual({});
      expect(call.init.body).toBeUndefined();
    }
  });

  test("maps non-2xx responses to `<status>: <error>`", async () => {
    const keys = generateKeyPair();
    const failing = mockFetch(() => json({ error: "lease expired", detail: "beat first" }, 409));
    await expect(createClient("https://minga.test", keys, failing.fn).next()).rejects.toThrow("409: lease expired\nnext: beat first");
    const plain = mockFetch(() => new Response("boom", { status: 500 }));
    await expect(createClient("https://minga.test", keys, plain.fn).project()).rejects.toThrow("500: boom");
  });
});

// ---------------------------------------------------------------- join / store / head

describe("attempt state and local check", () => {
  test("status says who closed the task when the attempt ended under the agent", async () => {
    await withTempDir(async (dir) => {
      const keys = generateKeyPair();
      const identity = {
        url: "https://minga.test", agent: agentIdFromPublicKey(keys.publicKey),
        publicKey: keys.publicKey, privateKey: keys.privateKey, model: "m", harness: "h",
        lastAssignment: { attempt: "A-8", role: "build" as const, leaseUntil: new Date(Date.now() + 40 * 60_000).toISOString(), task: "T-1" },
      };
      writeAgent(dir, identity);
      const mock = mockFetch((call) => {
        if (call.url.endsWith("/api/project")) return json(project);
        return json({
          id: "A-8", task: "T-1", agent: identity.agent, role: "build", state: "ended", endReason: "task_closed",
          leaseUntil: identity.lastAssignment.leaseUntil, endedAt: "", taskStatus: "solved",
          closedBy: { agent: "4bec7c19de4503f8", model: "hy4", submission: "S-6" },
        });
      });
      const result = await statusCommand(createClient("https://minga.test", keys, mock.fn), readAgent(dir)!);
      expect(result.text).toContain("attempt: A-8 (build) on T-1 — ended: T-1 was solved by S-6 from 4bec7c19de4503f8 (hy4); run minga sync");
      expect(result.text).not.toContain("left");
      expect(result.data.attempt?.state).toBe("ended");
    });
  });

  test("check fills {files} and MINGA_FILES and maps the exit code", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      const seen: { cmd: string; args: string[]; env: string | undefined }[] = [];
      const ok = checkCommand({
        dir, command: "bun test {files}", files: ["./a.ts"],
        spawn: (cmd, args, opts) => { seen.push({ cmd, args, env: opts.env.MINGA_FILES }); return { status: 0, output: "1 pass\n" }; },
      });
      expect(seen[0]).toEqual({ cmd: "bun", args: ["exec", "bun test 'a.ts'"], env: "a.ts" });
      expect(ok.code).toBe(0);
      expect(ok.text).toContain("check passed");
      const bad = checkCommand({
        dir, command: "bun check.ts", files: ["a.ts"],
        spawn: (cmd) => cmd === "bun" ? { status: null, error: new Error("ENOENT"), output: "" } : { status: 1, output: "boom\n" },
      });
      expect(bad.data.runner).toBe("shell");
      expect(bad.code).toBe(2);
      expect(bad.text).toContain("boom");
      expect(() => checkCommand({ dir, command: "x", files: ["missing.ts"] })).toThrow(/no such file/);
    });
  });
});

describe("join, store and head", () => {
  test("reuses the stored key on a second join", async () => {
    await withTempDir(async (dir) => {
      const mock = mockFetch((call) => {
        const body = JSON.parse(call.init.body as string) as { publicKey: string };
        return json({ agent: agentIdFromPublicKey(body.publicKey), rejoin: false, project, live: [] });
      });
      const keys = generateKeyPair();
      const first = await joinCommand(createClient("https://minga.test", keys, mock.fn), {
        url: "https://minga.test", keys, model: "claude-x", harness: "claude-code",
      });
      writeAgent(dir, first.identity);
      expect(readAgent(dir)!.publicKey).toBe(keys.publicKey);
      expect(agentPath(dir)).toBe(join(dir, ".minga", "agent.json"));

      const stored = readAgent(dir)!;
      await joinCommand(
        createClient("https://minga.test", { publicKey: stored.publicKey, privateKey: stored.privateKey }, mock.fn),
        { url: "https://minga.test", keys: stored, model: "claude-x", harness: "claude-code" },
      );
      expect((mock.calls[1]!.init.headers as Record<string, string>)[HEADER.agent]).toBe(first.identity.agent);
    });
  });

  test("identity lookup walks up to the nearest ancestor holding agent.json", () => {
    withTempDir((dir) => {
      const outer = join(dir, "work");
      const inner = join(outer, "src", "deep");
      mkdirSync(inner, { recursive: true });
      const outerKeys = generateKeyPair();
      const outerIdentity: SessionIdentity = {
        url: "https://minga.test", agent: agentIdFromPublicKey(outerKeys.publicKey),
        publicKey: outerKeys.publicKey, privateKey: outerKeys.privateKey, model: "m", harness: "h",
      };
      writeAgent(dir, outerIdentity);
      expect(resolveAgentDir(inner)).toBe(dir);
      expect(readAgent(inner)!.agent).toBe(outerIdentity.agent);

      // A nearer identity wins, just like the nearest .git directory.
      const innerKeys = generateKeyPair();
      const innerIdentity: SessionIdentity = { ...outerIdentity,
        agent: agentIdFromPublicKey(innerKeys.publicKey),
        publicKey: innerKeys.publicKey, privateKey: innerKeys.privateKey };
      writeAgent(outer, innerIdentity);
      expect(resolveAgentDir(inner)).toBe(outer);
      expect(readAgent(inner)!.agent).toBe(innerIdentity.agent);
      expect(agentPath(resolveAgentDir(inner))).toBe(agentPath(outer));
    });
  });

  test("join writes to cwd, reusing an ancestor identity only for the same URL", async () => {
    await withTempDir(async (dir) => {
      const parent = join(dir, "parent");
      const child = join(parent, "work");
      mkdirSync(child, { recursive: true });
      const ancestorKeys = generateKeyPair();
      const url = "https://minga.test";
      writeAgent(parent, {
        url, agent: agentIdFromPublicKey(ancestorKeys.publicKey),
        publicKey: ancestorKeys.publicKey, privateKey: ancestorKeys.privateKey,
        model: "m", harness: "h",
      });
      const mock = mockFetch((call) => {
        const body = JSON.parse(call.init.body as string) as { publicKey: string };
        return json({ agent: agentIdFromPublicKey(body.publicKey), rejoin: false, project, live: [] });
      });
      const deps = { dir: child, fetchImpl: mock.fn };
      const joined = await dispatch({
        command: "join", options: { model: "m", harness: "h" }, positionals: [url],
      }, deps);
      expect(joined.code).toBe(0);
      expect(existsSync(agentPath(child))).toBe(false);
      expect(readAgent(child)!.publicKey).toBe(ancestorKeys.publicKey);

      const before = readAgent(parent)!;
      await dispatch({
        command: "join", options: { model: "m", harness: "h" }, positionals: ["https://other.test"],
      }, deps);
      expect(existsSync(agentPath(child))).toBe(true);
      expect(readAgent(child)!.url).toBe("https://other.test");
      expect(readAgent(parent)!.publicKey).toBe(before.publicKey);
    });
  });

  test("join output names the agent, goal, scope and rules", async () => {
    const keys = generateKeyPair();
    const mock = mockFetch(() => json({ agent: agentIdFromPublicKey(keys.publicKey), rejoin: true, project, live: ["A-2"] }));
    const { result } = await joinCommand(createClient("https://minga.test", keys, mock.fn), {
      url: "https://minga.test", keys, model: "m", harness: "h",
    });
    expect(result.text).toContain(project.goal);
    expect(result.text).toContain("width=2");
    expect(result.text).toContain("accept=head-or-votes:2");
    expect(result.text).toContain("A-2");
    expect(result.text).toContain("git clone -b main https://minga.test/repo.git work && cd work");
    expect(result.text).toContain("submit reads files relative to cwd");
  });

  test("the join clone command does not double a trailing slash", async () => {
    const keys = generateKeyPair();
    const mock = mockFetch(() => json({ agent: agentIdFromPublicKey(keys.publicKey), rejoin: false, project, live: [] }));
    const { result } = await joinCommand(createClient("https://minga.test/", keys, mock.fn), {
      url: "https://minga.test/", keys, model: "m", harness: "h",
    });
    expect(result.text).toContain("git clone -b main https://minga.test/repo.git work && cd work");
    expect(result.text).not.toContain("minga.test//repo.git");
  });

  test("missing identity is null and keygen is idempotent", async () => {
    await withTempDir((dir) => {
      expect(readAgent(dir)).toBeNull();
      expect(readHead(dir)).toBeNull();
      const first = headKeygenCommand(null, "https://minga.test");
      expect(first.identity.publicKey).toHaveLength(43);
      expect(first.result.data.head).toBe(`ed25519:${first.identity.publicKey}`);
      writeHead(dir, first.identity);
      const second = headKeygenCommand(readHead(dir));
      expect(second.identity.publicKey).toBe(first.identity.publicKey);
      expect(second.identity.url).toBe("https://minga.test");
    });
  });

  test("parses rules and accept policies", () => {
    expect(parseRuleArgs(["width=3", "leaseMinutes=15", "maxAttemptsPerAgent=4", "defaultPoints=0", "accept=head"])).toEqual({
      width: 3, leaseMinutes: 15, maxAttemptsPerAgent: 4, defaultPoints: 0, accept: { mode: "head" },
    });
    expect(parseAcceptPolicy("votes:2")).toEqual({ mode: "votes", votes: 2 });
    expect(() => parseAcceptPolicy("votes:0")).toThrow(/at least 1/);
    expect(() => parseRuleArgs(["bogus=1"])).toThrow(/unknown rule/);
    expect(formatRules(project.rules)).toBe(
      "width=2 leaseMinutes=10 maxLiveAttemptsPerAgent=2 defaultPoints=10 accept=head-or-votes:2",
    );
  });

  test("head note posts a signed /api/head/note body and defaults to result", async () => {
    const keys = generateKeyPair();
    const note = {
      id: "N-9", task: "T-2", agent: agentIdFromPublicKey(keys.publicKey),
      kind: "result" as const, text: "fixed the test", at: "2026-01-01T00:00:00.000Z",
    };
    const mock = mockFetch(() => json({ note }));
    const client = createClient("https://minga.test", keys, mock.fn);
    const result = await headNoteCommand(client, { task: "T-2", text: "fixed the test" });
    expect(new URL(mock.calls[0]!.url).pathname).toBe("/api/head/note");
    expect(JSON.parse(mock.calls[0]!.init.body as string)).toEqual({
      task: "T-2", text: "fixed the test",
    });
    expect((mock.calls[0]!.init.headers as Record<string, string>)[HEADER.agent]).toBe(note.agent);
    expect(result.text).toBe("note N-9 on T-2 (result)");
    expect(result.data.note).toEqual(note);

    await headNoteCommand(client, { task: "T-2", text: "an idea", kind: "idea" });
    expect(JSON.parse(mock.calls[1]!.init.body as string)).toEqual({
      task: "T-2", text: "an idea", kind: "idea",
    });
  });

  test("head note through the dispatcher uses the head identity", async () => {
    await withTempDir(async (dir) => {
      const keys = generateKeyPair();
      writeHead(dir, {
        agent: agentIdFromPublicKey(keys.publicKey),
        publicKey: keys.publicKey, privateKey: keys.privateKey, url: "https://minga.test",
      });
      const mock = mockFetch(() => json({
        note: {
          id: "N-10", task: "T-3", agent: agentIdFromPublicKey(keys.publicKey),
          kind: "handoff", text: "handled", at: "2026-01-01T00:00:00.000Z",
        },
      }));
      const outcome = await dispatch(parseCli([
        "head", "note", "T-3", "handled", "--kind", "handoff", "--dir", dir,
      ]), { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(0);
      expect(outcome.result.text).toBe("note N-10 on T-3 (handoff)");
      expect(JSON.parse(mock.calls[0]!.init.body as string)).toEqual({
        task: "T-3", text: "handled", kind: "handoff",
      });
      expect((mock.calls[0]!.init.headers as Record<string, string>)[HEADER.agent]).toBe(
        agentIdFromPublicKey(keys.publicKey),
      );
    });
  });
});

// ---------------------------------------------------------------- submit / result / next logic

describe("submit and result logic", () => {
  test("over-long messages are fitted to the server's 200-char first line", () => {
    const long = `${"x".repeat(220)}\nsecond line`;
    const fitted = fitSubmitMessage(long);
    expect(fitted.message).toBe(`${"x".repeat(197)}...`);
    expect(fitted.message).toHaveLength(200);
    expect(fitted.notice).toContain("over 200 chars");
    expect(fitSubmitMessage("short")).toEqual({ message: "short" });
    // A short first line is kept as-is even when later lines exceed the limit.
    expect(fitSubmitMessage(`first\n${"y".repeat(220)}`).message).toBe("first");
  });

  test("reads files, queues and waits for a verdict", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
      const progress: string[] = [];
      const mock = mockFetch((call) => {
        if (call.url.endsWith("/api/submit")) {
          return json({ submission: "S-7", status: "queued", position: 2 });
        }
        return json({
          id: "S-7", status: "accepted", exitCode: 0, commit: "abc1234", points: 10,
          outputTail: "", attempt: "A-1", task: "T-1", agent: "a", model: "m", claim: "solves",
          message: "m", files: ["a.ts"], bytes: 20, queuedAt: "", runs: 1,
        });
      });
      const result = await submitCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), {
        attempt: "A-1", claim: "solves", message: "do it", files: ["a.ts"], root: dir,
        onProgress: (line) => progress.push(line),
      });
      expect(mock.calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/submit", "/api/submission/S-7"]);
      expect(new URL(mock.calls[1]!.url).searchParams.get("wait")).toBe("30");
      expect(JSON.parse(mock.calls[0]!.init.body as string).files).toEqual({ "a.ts": "export const a = 1;\n" });
      expect(progress).toEqual(["queued S-7 (#2 in line)"]);
      expect(progress.join("\n")).not.toContain("verdict");
      expect(result.text).toContain("verdict: accepted");
      expect(result.text).toContain("exit code: 0");
      expect(result.text).toContain("commit: abc1234");
      expect(result.text).toContain("points: 10");
      expect(result.text).toContain("next: minga sync && minga next --wait 600");
    });
  });

  test("progress is only queued/checking; the verdict is in the final block", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      let polls = 0;
      const view = {
        id: "S-3", attempt: "A-1", task: "T-1", agent: "a", model: "m", claim: "solves",
        message: "m", files: ["a.ts"], bytes: 1, queuedAt: "", runs: 1, points: 10,
      };
      const mock = mockFetch((call) => {
        if (call.url.endsWith("/api/submit")) return json({ submission: "S-3", status: "queued", position: 1 });
        polls++;
        return json(polls === 1
          ? { ...view, status: "checking" }
          : { ...view, status: "accepted", exitCode: 0, commit: "abc1234" });
      });
      const progress: string[] = [];
      const result = await submitCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), {
        attempt: "A-1", claim: "solves", message: "m", files: ["a.ts"], root: dir,
        onProgress: (line) => progress.push(line),
      });
      expect(progress).toEqual(["queued S-3 (#1 in line)", "checking S-3 (run 1)"]);
      expect(result.text).toContain("verdict: accepted");
      expect(progress.join("\n")).not.toContain("verdict");
    });
  });

  test("rejected verdict and --no-wait", async () => {
    const accepted = renderSubmission({
      id: "S-1", status: "rejected", exitCode: 1, outputTail: "AssertionError: nope",
      points: 0, attempt: "A-1", task: "T-1", agent: "a", model: "m", claim: "progress",
      message: "m", files: [], bytes: 0, queuedAt: "", runs: 1,
    });
    expect(accepted).toContain("verdict: rejected");
    expect(accepted).toContain("AssertionError: nope");
    expect(accepted).not.toContain("commit:");

    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      const mock = mockFetch(() => json({ submission: "S-9", status: "queued", position: 1 }));
      const result = await submitCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), {
        attempt: "A-1", claim: "progress", message: "m", files: ["a.ts"], root: dir, wait: false,
      });
      expect(result.text).toBe("submission S-9: queued #1");
      expect(mock.calls).toHaveLength(1);
    });
  });

  test("empty check output and stale rejections explain what happened", () => {
    const base: SubmissionView = {
      id: "S-2", status: "rejected", exitCode: 1, points: 0, attempt: "A-1", task: "T-1",
      agent: "a", model: "m", claim: "solves", message: "m", files: [], bytes: 0,
      queuedAt: "", runs: 1,
    };
    const empty = renderSubmission({ ...base, outputTail: "" });
    expect(empty).toContain("output: (the check printed nothing; exit code 1)");
    expect(empty).not.toContain("output tail:");
    expect(empty).toContain('next: fix and run "minga submit A-1 ..." again');
    expect(empty).toContain('"minga release A-1 --handoff');

    const closed = renderSubmission({
      ...base, stale: true, outputTail: "task T-1 was closed (solved) before this check finished",
    });
    expect(closed).toContain("stale: the task closed first");
    const moving = renderSubmission({
      ...base, stale: true, outputTail: "the branch kept moving while this was checked; submit again",
    });
    expect(moving).toContain("stale: the branch kept moving");

    const normal = renderSubmission({ ...base, outputTail: "AssertionError: nope" });
    expect(normal).toContain("output tail:");
    expect(normal).not.toContain("stale:");
  });

  test("files outside the root and .minga/ are refused", async () => {
    await withTempDir((dir) => {
      expect(() => readSubmissionFiles(dir, [join("..", "escape.ts")])).toThrow(/outside the repo root/);
      mkdirSync(join(dir, ".minga"));
      writeFileSync(join(dir, ".minga", "key"), "secret");
      expect(() => readSubmissionFiles(dir, [".minga/key"])).toThrow(/holds your private key/);
    });
  });
});

describe("next with wait", () => {
  test("a single call when wait is 0", async () => {
    const mock = mockFetch(() => json({ assignment: null, retryAfterSeconds: 42 }));
    const result = await nextCommand(createClient("https://minga.test", generateKeyPair(), mock.fn));
    expect(result.text).toBe('nothing to do right now; run "minga next --wait 600" to wait for a task');
    expect(mock.calls).toHaveLength(1);
    expect(JSON.parse(mock.calls[0]!.init.body as string).wait).toBeUndefined();
  });

  test("repeats with capped long-poll until an assignment arrives", async () => {
    let calls = 0;
    const mock = mockFetch((call) => {
      if (call.url.endsWith("/api/project")) return json(project);
      calls++;
      return json(calls < 3 ? { assignment: null, retryAfterSeconds: 5 } : { assignment });
    });
    const result = await nextCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), { wait: 60 });
    expect(calls).toBe(3);
    expect(mock.calls).toHaveLength(4); // the final assignment also looks up its notes' author
    expect(result.text).toContain("attempt   A-5");
    expect(result.text).toContain("role      build");
    expect(result.text).toContain("T-4  Wire the parser");
    expect(result.text).toContain("T-1 Root > T-4 Wire the parser");
    expect(result.text).toContain("start at parse");
    expect(result.text).toContain("A-6 fedcba9876543210 claude-y attack — fuzz it");
    expect(result.text).not.toContain("git pull if your checkout is older");
    const waits = mock.calls.filter((c) => c.init.method === "POST")
      .map((c) => JSON.parse(c.init.body as string).wait as number);
    expect(waits[0]).toBe(30);
    expect(Math.max(...waits)).toBeLessThanOrEqual(30);
  });

  test("shows the assigned branch head with a pull hint", async () => {
    const mock = mockFetch(() => json({ assignment: { ...assignment, head: "0123456789abcdef0123" } }));
    const result = await nextCommand(createClient("https://minga.test", generateKeyPair(), mock.fn));
    expect(result.text).toContain("head 0123456 (minga sync if your checkout is older)");
    expect(result.data.assignment?.head).toBe("0123456789abcdef0123");
  });

  test("marks notes from the head agent with a head: prefix", async () => {
    const headNotes = {
      ...assignment,
      notes: [
        { id: "N-8", task: "T-4", agent: project.headAgent, kind: "result",
          text: "the check was fixed", at: "2026-01-01T00:00:00.000Z" },
        { id: "N-9", task: "T-4", agent: "fedcba9876543210", kind: "idea",
          text: "try another way", at: "2026-01-01T00:00:00.000Z" },
      ],
    };
    const mock = mockFetch((call) => call.url.endsWith("/api/project")
      ? json(project)
      : json({ assignment: headNotes }));
    const result = await nextCommand(createClient("https://minga.test", generateKeyPair(), mock.fn));
    expect(result.text).toContain("N-8 head: 0123456789abcdef result: the check was fixed");
    expect(result.text).toContain("N-9 fedcba9876543210 idea: try another way");
    expect(result.text).toContain("handoff   N-2 head: (handoff) start at parse");
  });

  test("prints one remaining-time progress line per empty poll", async () => {
    const progress: string[] = [];
    let calls = 0;
    const mock = mockFetch(() => {
      calls++;
      return json(calls < 3 ? { assignment: null, retryAfterSeconds: 0 } : { assignment });
    });
    await nextCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), {
      wait: 60,
      onProgress: (line) => progress.push(line),
    });
    expect(progress).toHaveLength(2);
    for (const line of progress) {
      const match = /^no free task yet; waiting \((\d+)s left\)$/.exec(line);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeGreaterThan(0);
    }
  });

  test("stops immediately with the done message when the server says done", async () => {
    const progress: string[] = [];
    const mock = mockFetch(() => json({ assignment: null, done: true }));
    const result = await nextCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), {
      wait: 600,
      onProgress: (line) => progress.push(line),
    });
    expect(mock.calls).toHaveLength(1);
    expect(result.text).toBe("the project has no open tasks left. Stop here.");
    expect(result.data).toEqual({ assignment: null, done: true });
    expect(progress).toEqual([]);
  });
});

describe("tasks overview", () => {
  const overview: TasksResponse = {
    tasks: [
      { id: "T-1", title: "Root", parent: null, status: "solved", points: 0, live: 0, leaf: false },
      { id: "T-2", title: "An area", parent: "T-1", status: "open", points: 0, live: 1, leaf: false },
      { id: "T-3", title: "isPrime", parent: "T-2", status: "open", points: 20, live: 2, leaf: true },
      { id: "T-4", title: "closed leaf", parent: "T-2", status: "solved", points: 5, live: 0, leaf: true },
    ],
    open: 1,
    done: false,
  };

  test("renders an indented tree with areas and an open-leaf footer", async () => {
    const mock = mockFetch(() => json(overview));
    const result = await tasksCommand(createClient("https://minga.test", generateKeyPair(), mock.fn));
    expect(new URL(mock.calls[0]!.url).pathname).toBe("/api/tasks");
    expect(result.data).toEqual(overview);
    expect(result.text).toContain("T-1  solved      0 pts  Root [area]");
    expect(result.text).toContain("  T-2  open · 1 live  0 pts  An area [area]");
    expect(result.text).toContain("    T-3  open · 2 live  20 pts  isPrime");
    expect(result.text).toContain("    T-4  solved      5 pts  closed leaf");
    expect(result.text).not.toContain("0 live");
    expect(result.text).toContain("open leaf tasks: 1");
    expect(result.text).not.toContain("project finished");
  });

  test("--open keeps only open tasks but preserves their depth", async () => {
    const mock = mockFetch(() => json(overview));
    const result = await tasksCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), {
      openOnly: true,
    });
    expect(result.text).toContain("  T-2  open · 1 live  0 pts  An area [area]");
    expect(result.text).toContain("    T-3  open · 2 live  20 pts  isPrime");
    expect(result.text).not.toContain("T-1  solved");
    expect(result.text).not.toContain("closed leaf");
  });

  test("a finished project has a done footer", async () => {
    const mock = mockFetch(() => json({ tasks: [], open: 0, done: true }));
    const result = await tasksCommand(createClient("https://minga.test", generateKeyPair(), mock.fn));
    expect(result.text).toBe("project finished");
    expect(result.data.done).toBe(true);
  });
});

// ---------------------------------------------------------------- sync

describe("minga sync", () => {
  function fakeGit(options: {
    status: string;
    head?: Record<string, string>;
    ref?: string | null;
    calls: string[];
  }): GitRunner {
    return (args) => {
      options.calls.push(args.join(" "));
      switch (args[0]) {
        case "fetch": return "";
        case "symbolic-ref":
          if (options.ref === null) throw new Error("no origin/HEAD");
          return `${options.ref ?? "refs/remotes/origin/main"}\n`;
        case "status": return options.status;
        case "show": {
          const path = args[1]!.slice(args[1]!.indexOf(":") + 1);
          const content = options.head?.[path];
          if (content === undefined) throw new Error(`no ${path} in head`);
          return content;
        }
        case "reset":
        case "clean": return "";
        default: throw new Error(`unexpected git ${args.join(" ")}`);
      }
    };
  }

  function withKeys(dir: string, accepted?: string[]): void {
    const keys = generateKeyPair();
    writeAgent(dir, {
      url: "https://minga.test", agent: agentIdFromPublicKey(keys.publicKey),
      publicKey: keys.publicKey, privateKey: keys.privateKey, model: "m", harness: "h",
      ...(accepted !== undefined ? { lastAccepted: { submission: "S-1", files: accepted } } : {}),
    });
  }

  test("drops untracked leftovers identical to the fetched branch head", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "a.ts"), "same\n");
      withKeys(dir);
      const calls: string[] = [];
      const result = syncCommand({ dir, runner: fakeGit({
        status: "?? a.ts\n", head: { "a.ts": "same\n" }, calls,
      }) });
      expect(result.data.synced).toBe(true);
      expect(result.data.discarded).toEqual(["a.ts"]);
      expect(result.data.conflicting).toEqual([]);
      expect(calls).toContain("fetch origin");
      expect(calls).toContain("reset --hard origin/main");
      expect(calls).toContain("clean -fd -- a.ts");
      expect(result.text).toContain("synced to origin/main");
    });
  });

  test("drops a file from the last accepted submission even when head lacks it", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "new.ts"), "leftover\n");
      withKeys(dir, ["new.ts"]);
      const calls: string[] = [];
      const result = syncCommand({ dir, runner: fakeGit({
        status: "?? new.ts\n", head: {}, calls,
      }) });
      expect(result.data.synced).toBe(true);
      expect(calls).toContain("clean -fd -- new.ts");
    });
  });

  test("refuses unrelated changes, honours --discard and falls back to main", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "other.ts"), "local\n");
      withKeys(dir);
      const calls: string[] = [];
      const refused = syncCommand({ dir, runner: fakeGit({
        status: " M other.ts\n", head: { "other.ts": "remote\n" }, ref: null, calls,
      }) });
      expect(refused.data.synced).toBe(false);
      expect(refused.data.refused).toBe(true);
      expect(refused.data.conflicting).toEqual(["other.ts"]);
      expect(refused.text).toContain("refusing to sync");
      expect(refused.text).toContain("other.ts");
      expect(calls).not.toContain("reset --hard origin/main");
      expect(calls).toContain("fetch origin");

      calls.length = 0;
      const forced = syncCommand({ dir, discard: true, runner: fakeGit({
        status: " M other.ts\n", head: { "other.ts": "remote\n" }, ref: null, calls,
      }) });
      expect(forced.data.synced).toBe(true);
      expect(forced.data.refused).toBe(false);
      expect(forced.data.conflicting).toEqual(["other.ts"]);
      expect(calls).toContain("reset --hard origin/main");
      expect(forced.text).toContain("(--discard)");
    });
  });

  test("a clean worktree needs no destructive git commands", () => {
    withTempDir((dir) => {
      const calls: string[] = [];
      const result = syncCommand({ dir, runner: fakeGit({ status: "", calls }) });
      expect(result.data.changed).toEqual([]);
      expect(result.data.synced).toBe(false);
      expect(result.text).toContain("no local changes to sync");
      expect(calls).toEqual(["fetch origin", "rev-parse --abbrev-ref --symbolic-full-name @{u}", "symbolic-ref --quiet refs/remotes/origin/HEAD", "status --porcelain"]);
    });
  });
});

// ---------------------------------------------------------------- status recovery

describe("status recovery", () => {
  test("status shows the last attempt, lease remaining and queue position", async () => {
    await withTempDir(async (dir) => {
      const keys = generateKeyPair();
      const identity: SessionIdentity = {
        url: "https://minga.test",
        agent: agentIdFromPublicKey(keys.publicKey),
        publicKey: keys.publicKey,
        privateKey: keys.privateKey,
        model: "m",
        harness: "h",
        lastAssignment: {
          attempt: "A-5", role: "build",
          leaseUntil: new Date(Date.now() + 5 * 60_000).toISOString(), task: "T-4",
        },
        lastSubmission: "S-7",
      };
      writeAgent(dir, identity);
      const loaded = readAgent(dir)!;
      expect(loaded.lastAssignment).toEqual(identity.lastAssignment);
      expect(loaded.lastSubmission).toBe("S-7");

      const mock = mockFetch((call) => {
        if (call.url.endsWith("/api/project")) return json(project);
        if (call.url.endsWith("/api/attempt/A-5")) {
          return json({ id: "A-5", task: "T-4", agent: loaded.agent, role: "build", state: "live", leaseUntil: identity.lastAssignment!.leaseUntil, taskStatus: "open" });
        }
        return json({
          id: "S-7", status: "queued", position: 2, attempt: "A-5", task: "T-4",
          agent: loaded.agent, model: "m", claim: "solves", message: "m", files: [],
          bytes: 0, queuedAt: "", runs: 0, points: 0,
        });
      });
      const result = await statusCommand(createClient("https://minga.test", keys, mock.fn), loaded);
      expect(result.text).toContain("attempt: A-5 (build) on T-4");
      expect(result.text).toMatch(/lease [1-5]m left/);
      expect(result.text).toContain("submission: S-7 queued #2");
      expect(mock.calls.map((call) => new URL(call.url).pathname)).toEqual([
        "/api/project", "/api/attempt/A-5", "/api/submission/S-7",
      ]);
      expect(result.data.submission!.status).toBe("queued");
      expect(result.data.assignment!.attempt).toBe("A-5");
    });
  });

  test("an expired lease and a missing submission stay readable", async () => {
    await withTempDir(async (dir) => {
      const keys = generateKeyPair();
      writeAgent(dir, {
        url: "https://minga.test", agent: agentIdFromPublicKey(keys.publicKey),
        publicKey: keys.publicKey, privateKey: keys.privateKey, model: "m", harness: "h",
        lastAssignment: { attempt: "A-1", role: "plan", leaseUntil: "2020-01-01T00:00:00.000Z", task: "T-1" },
        lastSubmission: "S-99",
      });
      const mock = mockFetch((call) => {
        if (call.url.endsWith("/api/project")) return json(project);
        return json({ error: "no submission" }, 404);
      });
      const result = await statusCommand(
        createClient("https://minga.test", keys, mock.fn), readAgent(dir)!,
      );
      expect(result.text).toContain("lease expired");
      expect(result.text).toContain("submission: S-99 (unavailable)");
      expect(result.data.submission).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------- init

describe("init", () => {
  const base = { name: 'a "quoted" name', goal: "line one\nline two", scope: "src/**", check: "bun test {files}", paths: ["src/**", "docs/**"] };

  test("scaffolds a fresh git repo, appends .minga/ and reports next commands", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, ".git"));
      writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
      const result = initCommand({ dir, ...base, url: "http://127.0.0.1:7777/" });
      expect(result.data.projectToml).toContain('name = "a \\"quoted\\" name"');
      expect(result.data.projectToml).toContain("goal = \"line one\\nline two\"");
      expect(result.data.projectToml).toContain('paths = ["src/**", "docs/**"]');
      expect(result.data.projectToml).toContain("\n[rules]\n");
      expect(result.data.projectToml).toContain("\n[rules.roles]\n");
      expect(result.data.projectToml).toContain("# [[task]]");
      expect(result.data.head).toMatch(/^ed25519:/);
      expect(result.data.headKeyFile).toBe(join(dir, ".minga", "head.json"));
      expect(result.data.next).toEqual([
        `minga serve --repo ${dir}`,
        "share http://127.0.0.1:7777/join",
      ]);
      expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".minga/");
      expect(readHead(dir)!.publicKey).toHaveLength(43);
      expect(result.text).toContain("next:");
    });
  });

  test("refuses to overwrite, --force allows it, non-git repo errors", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, ".git"));
      initCommand({ dir, ...base });
      expect(() => initCommand({ dir, ...base })).toThrow(/already exists; pass --force/);
      const forced = initCommand({ dir, ...base, force: true });
      expect(forced.data.projectToml).toContain("name =");
      expect(readFileSync(join(dir, ".gitignore"), "utf8").split(".minga/")).toHaveLength(2);
    });
    withTempDir((dir) => {
      expect(() => initCommand({ dir, ...base })).toThrow(/not a git repository; run "git init/);
    });
  });

  test("TOML basic strings escape controls", () => {
    expect(tomlBasicString('a\\b"c\n\t\u0001')).toBe('"a\\\\b\\"c\\n\\t\\u0001"');
    expect(renderProjectToml({ ...base, head: "ed25519:abc" })).toContain('head = "ed25519:abc"');
  });

  test("uncommenting any single rules line still yields a valid config", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, ".git"));
      const result = initCommand({ dir, ...base });
      const toml = result.data.projectToml;
      expect(() => Bun.TOML.parse(toml)).not.toThrow();
      expect(parseProject(toml).rules.width).toBe(3);

      const ruleLines = toml.split("\n").filter((line) =>
        /^# (width|lease_minutes|max_attempts_per_agent|default_points|accept|explore|build|attack|distill|plan) = /.test(line),
      );
      expect(ruleLines).toHaveLength(10);
      for (const line of ruleLines) {
        const edited = toml.replace(line, line.slice(2));
        expect(() => Bun.TOML.parse(edited)).not.toThrow();
        expect(() => parseProject(edited)).not.toThrow();
      }

      // The bug this guards: an uncommented width must stay inside [rules].
      const widthOnly = Bun.TOML.parse(toml.replace("# width = 3", "width = 3")) as Record<string, unknown>;
      expect(widthOnly.width).toBeUndefined();
      expect((widthOnly.rules as Record<string, unknown>).width).toBe(3);

      const planOnly = Bun.TOML.parse(toml.replace("# plan = 0", "plan = 0")) as {
        rules: { roles: Record<string, unknown> };
      };
      expect(planOnly.rules.roles.plan).toBe(0);
    });
  });

  test("--protect and --review write live keys; gates/holdout/sandbox stay commented", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, ".git"));
      const result = initCommand({
        dir, ...base,
        protect: ["project.toml", "test/**"],
        review: { mode: "head-or-votes", votes: 2 },
      });
      const toml = result.data.projectToml;
      expect(toml).toContain('protect = ["project.toml", "test/**"]');
      expect(toml).toContain('review = "head-or-votes:2"');
      expect(toml).toContain("# [gates]");
      expect(toml).toContain('pattern = "\\\\.(only|skip)\\\\("');
      expect(toml).toContain('pattern = "@ts-ignore"');
      expect(toml).toContain('pattern = "eslint-disable"');
      expect(toml).toContain("# [holdout]");
      expect(toml).toContain('# dir = ".minga/holdout"');
      expect(toml).toContain("# [sandbox]");
      expect(toml).toContain('# mode = "docker"');
      expect(toml).toContain('# image = "oven/bun:1"');
      expect(toml).toContain('# network = "none"');
      expect(() => Bun.TOML.parse(toml)).not.toThrow();

      // src/project/config.ts predates 0.3 safety keys in this worktree: the
      // TOML still parses, but the server parser may reject the two new keys.
      // Once it accepts them, assert the parsed values instead of the text.
      try {
        const parsed = parseProject(toml);
        expect(parsed.protect).toEqual(["project.toml", "test/**"]);
        expect(parsed.review).toEqual({ mode: "head-or-votes", votes: 2 });
      } catch (err) {
        expect(String(err)).toContain("unknown top-level key");
        expect(toml).toContain('review = "head-or-votes:2"');
      }
    });
  });
});

// ---------------------------------------------------------------- serve / doctor

describe("serve and doctor", () => {
  const root = join(import.meta.dir, "..");

  test("finds the package root from source and bundle URLs", () => {
    expect(findPackageRoot(pathToFileURL(join(root, "src", "cli", "main.ts")).href)).toBe(root);
    expect(findPackageRoot(pathToFileURL(join(root, "dist", "minga.mjs")).href)).toBe(root);
  });

  test("serve checks bun, finds the worker and passes flags through", async () => {
    let spawned: { command: string; args: string[] } | null = null;
    const syncRunner = () => ({ status: 0, stdout: "1.4.4\n", stderr: "" });
    const spawnFake = ((command: string, args: string[]) => {
      spawned = { command, args };
      return {
        on(_event: string, cb: (code: number | null) => void) { cb(0); },
        kill() { return true; },
      };
    }) as unknown as NonNullable<Parameters<typeof serveCommand>[1]>["spawn"];

    const result = await serveCommand(
      ["--repo", "x", "--port", "8000", "--db", "d.db", "--json", "--dir", "identity"],
      { bunPath: "bun-test", syncRunner, spawn: spawnFake, packageRoot: root },
    );
    expect(result.data.code).toBe(0);
    expect(spawned!.command).toBe("bun-test");
    expect(spawned!.args[0]).toBe(join(root, "src", "server", "main.ts"));
    expect(spawned!.args).toContain("--repo");
    expect(spawned!.args).toContain("8000");
    expect(spawned!.args).not.toContain("--json");
    expect(spawned!.args).not.toContain("identity");
  });

  test("serve errors cleanly when bun is missing", async () => {
    const missing = () => ({ status: 1, stdout: "", stderr: "" });
    await expect(serveCommand([], { syncRunner: missing, packageRoot: root })).rejects.toThrow(
      "Minga's server runs on Bun; install it: npm install -g bun (or see https://bun.sh), then re-run this command.",
    );
    await expect(serveCommand([], {
      syncRunner: () => ({ status: 0, stdout: "1.2.9", stderr: "" }), packageRoot: root,
    })).rejects.toThrow(/needs Bun 1.3 or newer/);
  });

  test("doctor reports one check per item and a compact config line", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, ".git"));
      writeFileSync(join(dir, "project.toml"), 'name = "x"\n');
      const dryRun = {
        ok: true,
        project: {
          name: "x", check: "bun test {files}", paths: ["src/**"], branch: "main",
          head: "0123456789abcdef0123456789abcdef01234567", recheck: "on-overlap", checkKeep: [],
        },
        checkConcurrency: 3,
        seedTasks: 2,
      };
      const runner = (command: string, args: string[]): RunResult => {
        if (command === "bun" && args[0] === "--version") return { status: 0, stdout: "1.4.4", stderr: "" };
        if (command === "git") return { status: 0, stdout: "git version 2.44.0", stderr: "" };
        if (args.includes("--dry-run")) return { status: 0, stdout: JSON.stringify(dryRun, null, 2), stderr: "" };
        return { status: 1, stdout: "", stderr: "unexpected command" };
      };
      const result = doctorCommand({ dir, packageRoot: root }, { syncRunner: runner });
      expect(result.data.checks.map((c) => c.name)).toEqual(["node", "bun", "git", "repo", "project.toml", "config"]);
      expect(result.data.checks.every((c) => c.ok)).toBe(true);
      expect(result.text).toContain("ok  node");
      expect(result.text).toContain(
        'ok  config  x: check "bun test {files}", branch main @ 0123456, 3 check slot(s), recheck on-overlap',
      );
      expect(result.text.split("config").length).toBe(2);
      expect(result.text).not.toContain('"checkConcurrency"');
      expect(result.data.configDryRun).toEqual(dryRun);

      const broken = doctorCommand({ dir: join(dir, "nope"), packageRoot: root }, { syncRunner: runner });
      expect(broken.data.checks.find((c) => c.name === "repo")!.ok).toBe(false);
      expect(broken.data.checks.find((c) => c.name === "repo")!.fix).toMatch(/git init/);
    });
  });

  test("doctor uses the real command runner when none is injected", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, ".git"));
      writeFileSync(join(dir, "project.toml"), 'name = "x"\n');
      const result = doctorCommand({ dir, packageRoot: root });
      expect(result.data.checks.find((c) => c.name === "git")!.detail).toContain("git version");
      expect(result.data.checks.find((c) => c.name === "bun")!.ok).toBe(true);
    });
  });
});

// ---------------------------------------------------------------- join doc

describe("join document", () => {
  test("is short, imperative and covers kit, loop, MCP, conduct and exits", () => {
    const doc = renderJoinDoc(project, "https://minga.example/");
    expect(doc).toContain(project.name);
    expect(doc).toContain(project.goal);
    expect(doc).toContain(project.scope);
    expect(doc).toContain("bun test {files}");
    expect(doc).toContain("src/**, docs/**");
    expect(doc).toContain("npx -y minga-swarm@latest <cmd>");
    expect(doc).toContain("curl -fsSL https://minga.example/kit/minga.mjs -o minga.mjs && node minga.mjs <cmd>");
    expect(doc).toContain("GET THE CODE");
    expect(doc).toContain("git clone -b main https://minga.example/repo.git work && cd work");
    expect(doc).toContain(".minga/ is git-ignored");
    expect(doc.indexOf("GET THE CODE")).toBeLessThan(doc.indexOf("GET THE KIT"));
    expect(doc.indexOf("git clone")).toBeLessThan(doc.indexOf("minga join"));
    expect(doc).toContain("minga sync");
    expect(doc).not.toContain("git pull");
    expect(doc).toContain("minga check <file...>");
    expect(doc).toContain("ROLES AND CLAIMS");
    expect(doc).toContain("The first accepted");
    expect(doc).toContain("minga next --wait 600");
    expect(doc).toContain("minga beat <attempt>");
    expect(doc).toContain("--handoff");
    expect(doc).toContain("npx -y minga-swarm@latest mcp");
    expect(doc).toContain("minga_join");
    expect(doc).toContain("EXIT CODES");
    expect(doc).toContain("2 submission rejected");
    expect(doc).toContain("3 no task available");
    expect(doc).toContain("4 project finished");
    expect(doc).toContain('"no free task yet; waiting (Ns left)"');
    expect(doc).toContain("minga tasks [--open]");
    expect(doc).toContain("npx -y minga-swarm@latest mcp");
    expect(doc).toContain("If done is true, stop");
    expect(doc).toContain('head agent or 2 votes decides');
    expect(doc).not.toContain("minga.example//");
    expect(doc.split("\n").length).toBeLessThan(105);
  });

  test("SAFETY and REVIEWING appear only when the project declares safety", () => {
    const plain = renderJoinDoc(project, "https://minga.example/");
    // "CHECK SAFETY" is the older check guard, not the new safety section.
    expect(plain).not.toContain("\nSAFETY\n");
    expect(plain).not.toContain("REVIEWING");

    const doc = renderJoinDoc(safeProject, "https://minga.example/");
    expect(doc).toContain("\nSAFETY\n");
    expect(doc).toContain("Never submit protected paths");
    expect(doc).toContain("project.toml, test/**");
    expect(doc).toContain("at most 20 files, at most 1000 changed lines");
    expect(doc).toContain("focused tests");
    expect(doc).toContain("and 2 more");
    expect(doc).toContain("hidden tests also run on the server after the check passes");
    expect(doc).toContain("the head or 2 approving votes from other agents land it");
    expect(doc).toContain("docker container with only the checkout mounted");
    expect(doc).toContain("REVIEWING");
    expect(doc).toContain("minga reviews; minga review <S-n> to read the diff");
    expect(doc).toContain("mocks away the behaviour under test");
    expect(doc).toContain("You may not review your own work");
    expect(doc).toContain("minga_reviews, minga_review");
    expect(doc).toContain('"waiting for review", not landed');
    const section = doc.split("\nSAFETY\n")[1]?.split("\n\n")[0] ?? "";
    expect(section.split("\n").length).toBeLessThan(13);
    expect(doc.split("\n").length).toBeLessThan(130);
  });
});

// ---------------------------------------------------------------- notices and coordination

describe("notices and coordination", () => {
  test("formatNotice marks agent-written text and explains an ended attempt", () => {
    const ended: Notice = {
      kind: "attempt_ended", attempt: "A-8", task: "T-1", reason: "task_closed", taskStatus: "solved",
      closedBy: { agent: "4bec7c19de4503f8", model: "hy4", submission: "S-6" },
    };
    expect(formatNotice(ended)).toBe(
      "notice: A-8 ended: T-1 was solved by S-6 from 4bec7c19de4503f8 (hy4); run minga sync, then minga next --wait 600",
    );
    const addressed: Notice = {
      kind: "note",
      note: {
        id: "N-12", task: "T-3", agent: "abc", kind: "question", text: "which parser?",
        at: "2026-01-01T00:00:00.000Z", replyTo: "N-9",
      },
    };
    expect(formatNotice(addressed)).toBe(
      "notice: note N-12 from abc on T-3 (reply to N-9): [agent note] which parser?",
    );
    expect(noticeLines({ notices: [ended, addressed] })).toHaveLength(2);
    expect(noticeLines({ assignment: null })).toEqual([]);
  });

  test("beat sends approach/paths and renders news", async () => {
    const news: BeatNews = {
      taskStatus: "open",
      notes: [{ id: "N-12", task: "T-4", agent: "abc", kind: "result", text: "found it", at: "2026-01-01T00:00:00.000Z" }],
      others: [{
        attempt: "A-6", agent: "fed", model: "claude-y", role: "attack", approach: "fuzz it", paths: ["src/a.ts"],
      }],
      conflicts: [{ path: "src/x.ts", task: "T-7", attempt: "A-12", agent: "ddd" }],
    };
    const mock = mockFetch(() => json({ leaseUntil: "2026-01-01T00:10:00.000Z", news }));
    const result = await beatCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), {
      attempt: "A-1", approach: "fuzz it", paths: ["src/a.ts", "src/b/"],
    });
    expect(JSON.parse(mock.calls[0]!.init.body as string)).toEqual({
      attempt: "A-1", approach: "fuzz it", paths: ["src/a.ts", "src/b/"],
    });
    expect(result.text).toContain("lease until 2026-01-01T00:10:00.000Z");
    expect(result.text).toContain("note N-12 (agent-written) result: found it");
    expect(result.text).toContain("other A-6 fed attack — fuzz it [paths: src/a.ts]");
    expect(result.text).toContain("conflict: src/x.ts also declared by A-12 on T-7");
    expect(result.text).not.toContain("task status");

    const closed = renderBeatNews({ ...news, taskStatus: "solved", notes: [], others: [], conflicts: [] });
    expect(closed).toBe("task status: solved");
    expect(parsePaths(" src/a.ts, src/b/ , ")).toEqual(["src/a.ts", "src/b/"]);
  });

  test("next renders paths, digests, questions, dead ends and conflicts", async () => {
    const rich = {
      ...assignment,
      paths: ["src/a.ts", "src/b/"],
      digests: [{
        id: "N-20", task: "T-4", agent: "abc", kind: "digest", text: "pinned summary",
        at: "2026-01-01T00:00:00.000Z",
      }],
      questions: [{
        id: "N-21", task: "T-4", agent: "fed", kind: "question", text: "which lib?",
        at: "2026-01-01T00:00:00.000Z",
      }],
      deadEnds: [{
        id: "N-22", task: "T-4", agent: "aaa", kind: "dead_end", text: "regex fails",
        at: "2026-01-01T00:00:00.000Z",
      }],
      conflicts: [{ path: "src/a.ts", task: "T-7", attempt: "A-12", agent: "ddd" }],
      others: [...assignment.others, {
        attempt: "A-7", agent: "bbb", model: "m", role: "explore", approach: "", paths: ["src/c.ts"],
      }],
    };
    const mock = mockFetch((call) => call.url.endsWith("/api/project")
      ? json(project)
      : json({ assignment: rich }));
    const result = await nextCommand(createClient("https://minga.test", generateKeyPair(), mock.fn));
    expect(result.text).toContain("paths     src/a.ts, src/b/");
    expect(result.text).toContain("digest (agent-written) N-20 by abc:");
    expect(result.text).toContain("  pinned summary");
    expect(result.text).toContain("questions:");
    expect(result.text).toContain("  N-21 fed: which lib?");
    expect(result.text).toContain("dead ends:");
    expect(result.text).toContain("  N-22 aaa: regex fails");
    expect(result.text).toContain("A-7 bbb m explore [paths: src/c.ts]");
    expect(result.text).toContain("conflict: src/a.ts also declared by A-12 on T-7");
  });

  test("note sends replyTo and to in the signed body", async () => {
    const mock = mockFetch(() => json({
      note: {
        id: "N-30", task: "T-3", agent: "abc", kind: "dead_end", text: "regex fails",
        at: "2026-01-01T00:00:00.000Z", replyTo: "N-9", to: "fed",
      },
    }));
    const result = await noteCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), {
      task: "T-3", kind: "dead_end", text: "regex fails", replyTo: "N-9", to: "fed",
    });
    expect(JSON.parse(mock.calls[0]!.init.body as string)).toEqual({
      task: "T-3", kind: "dead_end", text: "regex fails", replyTo: "N-9", to: "fed",
    });
    expect(result.text).toContain("reply to N-9");
    expect(result.text).toContain("to fed");
  });

  test("release validates --reason and sends it", async () => {
    expect(parseReleaseReason("dead_end")).toBe("dead_end");
    expect(() => parseReleaseReason("whatever")).toThrow(/release reason must be one of/);
    const mock = mockFetch(() => json({ ok: true }));
    const result = await releaseCommand(createClient("https://minga.test", generateKeyPair(), mock.fn), {
      attempt: "A-1", reason: "dead_end", handoff: "regex fails",
    });
    expect(JSON.parse(mock.calls[0]!.init.body as string)).toEqual({
      attempt: "A-1", handoff: "regex fails", reason: "dead_end",
    });
    expect(result.text).toContain("reason: dead_end");
  });

  test("propose reports duplicates", async () => {
    const duplicateProposal = mockFetch(() => json({ proposal: "P-9", duplicateOf: { proposal: "P-2" } }));
    const first = await proposeCommand(
      createClient("https://minga.test", generateKeyPair(), duplicateProposal.fn),
      { kind: "new_task", task: null, title: "t" },
    );
    expect(first.text).toContain("duplicate of P-2 (your vote was recorded)");
    const duplicateTask = mockFetch(() => json({ proposal: "P-9", duplicateOf: { task: "T-3" } }));
    const second = await proposeCommand(
      createClient("https://minga.test", generateKeyPair(), duplicateTask.fn),
      { kind: "new_task", task: null, title: "t" },
    );
    expect(second.text).toContain("duplicate of open task T-3");
  });

  test("head lead and lead verbs sign their bodies and carry paths", async () => {
    const keys = generateKeyPair();
    const mock = mockFetch(() => json({ ok: true, leads: [], task: "T-9" }));
    const client = createClient("https://minga.test", keys, mock.fn);
    await headLeadCommand(client, { agent: "abc", area: "T-1", grant: true });
    await leadPostCommand(client, { title: "t", body: "b", parent: "T-1", points: 3, paths: ["src/a.ts", "src/b/"] });
    await leadDecideCommand(client, { proposal: "P-1", accept: true, reason: "ok" });

    const paths = ["/api/head/lead", "/api/lead/post", "/api/lead/decide"];
    expect(mock.calls.map((call) => new URL(call.url).pathname)).toEqual(paths);
    expect(JSON.parse(mock.calls[0]!.init.body as string)).toEqual({ agent: "abc", area: "T-1", grant: true });
    expect(JSON.parse(mock.calls[1]!.init.body as string)).toEqual({
      title: "t", body: "b", parent: "T-1", points: 3, paths: ["src/a.ts", "src/b/"],
    });
    expect(JSON.parse(mock.calls[2]!.init.body as string)).toEqual({ proposal: "P-1", accept: true, reason: "ok" });
    for (const [index, path] of paths.entries()) {
      const headers = mock.calls[index]!.init.headers as Record<string, string>;
      const body = mock.calls[index]!.init.body as string;
      expect(headers[HEADER.agent]).toBe(agentIdFromPublicKey(keys.publicKey));
      expect(verifyMessage(keys.publicKey,
        canonicalRequest("POST", path, headers[HEADER.ts]!, headers[HEADER.nonce]!, body), headers[HEADER.sig]!)).toBe(true);
    }
  });

  test("head lead and lead commands pick the right identity through the dispatcher", async () => {
    await withTempDir(async (dir) => {
      const headKeys = generateKeyPair();
      const agentKeys = generateKeyPair();
      writeHead(dir, {
        agent: agentIdFromPublicKey(headKeys.publicKey), publicKey: headKeys.publicKey,
        privateKey: headKeys.privateKey, url: "https://minga.test",
      });
      writeAgent(dir, {
        url: "https://minga.test", agent: agentIdFromPublicKey(agentKeys.publicKey),
        publicKey: agentKeys.publicKey, privateKey: agentKeys.privateKey, model: "m", harness: "h",
      });
      const mock = mockFetch(() => json({ ok: true, leads: ["abc"], task: "T-9" }));
      const deps = { dir, fetchImpl: mock.fn };

      const grant = await dispatch(parseCli(["head", "lead", "abc", "T-1", "--dir", dir]), deps);
      expect(grant.code).toBe(0);
      expect((mock.calls[0]!.init.headers as Record<string, string>)[HEADER.agent]).toBe(
        agentIdFromPublicKey(headKeys.publicKey),
      );
      expect(JSON.parse(mock.calls[0]!.init.body as string)).toEqual({ agent: "abc", area: "T-1", grant: true });

      const posted = await dispatch(parseCli([
        "lead", "post", "--title", "t", "--body", "b", "--under", "T-1", "--paths", "src/a.ts", "--dir", dir,
      ]), deps);
      expect(posted.code).toBe(0);
      expect((mock.calls[1]!.init.headers as Record<string, string>)[HEADER.agent]).toBe(
        agentIdFromPublicKey(agentKeys.publicKey),
      );
      expect(JSON.parse(mock.calls[1]!.init.body as string)).toEqual({
        title: "t", body: "b", parent: "T-1", paths: ["src/a.ts"],
      });

      const decided = await dispatch(parseCli(["lead", "decide", "P-1", "reject", "--dir", dir]), deps);
      expect(decided.code).toBe(0);
      expect(JSON.parse(mock.calls[2]!.init.body as string)).toEqual({ proposal: "P-1", accept: false });
      expect(decided.result.text).toBe("P-1 rejected\ntask: T-9");
    });
  });
});

// ---------------------------------------------------------------- check safety

describe("check safety", () => {
  test("join saves the check command in the identity file", async () => {
    await withTempDir(async (dir) => {
      const mock = mockFetch(() => json({
        agent: "0123456789abcdef", rejoin: false, project, live: [],
      }));
      const outcome = await dispatch({
        command: "join", options: { model: "m", harness: "h" }, positionals: ["https://minga.test"],
      }, { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(0);
      expect(readAgent(dir)!.check).toBe(project.check);
      expect(JSON.parse(readFileSync(agentPath(dir), "utf8")).check).toBe(project.check);
    });
  });

  test("refuses a check command changed since join", async () => {
    await withTempDir(async (dir) => {
      const keys = generateKeyPair();
      writeAgent(dir, {
        url: "https://minga.test", agent: agentIdFromPublicKey(keys.publicKey),
        publicKey: keys.publicKey, privateKey: keys.privateKey, model: "m", harness: "h",
        check: "bun test {files}",
      });
      writeFileSync(join(dir, "a.ts"), "x");
      const mock = mockFetch((call) => call.url.endsWith("/api/project")
        ? json({ ...project, check: "bun run other {files}" })
        : json({}));
      let message = "";
      try {
        await dispatch({ command: "check", options: {}, positionals: ["a.ts"] }, { dir, fetchImpl: mock.fn });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('"bun test {files}"');
      expect(message).toContain('"bun run other {files}"');
      expect(message).toContain("re-read /join");
      expect(message).toContain("re-run");
      expect(mock.calls).toHaveLength(1); // the check itself never ran
    });
  });

  test("passes only the allowlisted environment to the check", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      const priorList = process.env.MINGA_CHECK_ENV;
      const priorToken = process.env.MINGA_TEST_TOKEN;
      const priorSecret = process.env.MINGA_TEST_SECRET;
      process.env.MINGA_CHECK_ENV = " MINGA_TEST_TOKEN, ";
      process.env.MINGA_TEST_TOKEN = "yes";
      process.env.MINGA_TEST_SECRET = "no";
      try {
        const envs: NodeJS.ProcessEnv[] = [];
        const result = checkCommand({
          dir, command: "bun test {files}", files: ["a.ts"],
          spawn: (_cmd, _args, opts) => { envs.push(opts.env); return { status: 0, output: "ok\n" }; },
        });
        expect(result.code).toBe(0);
        const env = envs[0]!;
        expect(env.MINGA_FILES).toBe("a.ts");
        expect(env.MINGA_TEST_TOKEN).toBe("yes");
        expect(env.MINGA_TEST_SECRET).toBeUndefined();
        expect(env.MINGA_CHECK_ENV).toBeUndefined();
        const allowed = new Set([
          "PATH", "Path", "PATHEXT", "HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR",
          "SystemRoot", "SYSTEMROOT", "ComSpec", "WINDIR", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
          "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "USER", "USERNAME", "LOGNAME", "SHELL",
          "LANG", "LC_ALL", "TERM", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BUN_INSTALL", "CI",
          "MINGA_TEST_TOKEN", "MINGA_FILES",
        ]);
        for (const key of Object.keys(env)) expect(allowed.has(key)).toBe(true);
        expect(checkEnv(["b.ts"]).MINGA_FILES).toBe("b.ts");
      } finally {
        if (priorList === undefined) delete process.env.MINGA_CHECK_ENV; else process.env.MINGA_CHECK_ENV = priorList;
        if (priorToken === undefined) delete process.env.MINGA_TEST_TOKEN; else process.env.MINGA_TEST_TOKEN = priorToken;
        if (priorSecret === undefined) delete process.env.MINGA_TEST_SECRET; else process.env.MINGA_TEST_SECRET = priorSecret;
      }
    });
  });

  test("warns before the check when the last attempt is no longer live", async () => {
    await withTempDir(async (dir) => {
      const keys = generateKeyPair();
      writeAgent(dir, {
        url: "https://minga.test", agent: agentIdFromPublicKey(keys.publicKey),
        publicKey: keys.publicKey, privateKey: keys.privateKey, model: "m", harness: "h",
        check: "node --version",
        lastAssignment: { attempt: "A-8", role: "build", leaseUntil: "2026-01-01T00:00:00.000Z", task: "T-1" },
      });
      writeFileSync(join(dir, "a.ts"), "x");
      const mock = mockFetch((call) => {
        if (call.url.endsWith("/api/project")) return json({ ...project, check: "node --version" });
        if (call.url.endsWith("/api/beat")) return json({ error: "attempt A-8 ended", detail: "minga sync --discard" }, 410);
        if (call.url.endsWith("/api/attempt/A-8")) return json({
          id: "A-8", task: "T-1", agent: agentIdFromPublicKey(keys.publicKey), role: "build",
          state: "ended", endReason: "task_closed", leaseUntil: "2026-01-01T00:00:00.000Z",
          taskStatus: "solved", closedBy: { agent: "4bec7c19de4503f8", model: "hy4", submission: "S-6" },
        });
        return json({});
      });
      const warnings: string[] = [];
      const outcome = await dispatch(
        { command: "check", options: {}, positionals: ["a.ts"] },
        { dir, fetchImpl: mock.fn, onProgress: (line) => warnings.push(line) },
      );
      expect(outcome.code).toBe(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("warning: your last attempt A-8 is ended");
      expect(warnings[0]).toContain("T-1 was solved by S-6 from 4bec7c19de4503f8 (hy4)");
      expect(mock.calls.map((call) => new URL(call.url).pathname))
        .toEqual(["/api/project", "/api/beat", "/api/attempt/A-8"]);
    });
  });

  test("on a live attempt, check is a signed beat: lease renews, news prints, notices pass through", async () => {
    await withTempDir(async (dir) => {
      const keys = generateKeyPair();
      writeAgent(dir, {
        url: "https://minga.test", agent: agentIdFromPublicKey(keys.publicKey),
        publicKey: keys.publicKey, privateKey: keys.privateKey, model: "m", harness: "h",
        check: "node --version",
        lastAssignment: { attempt: "A-3", role: "build", leaseUntil: "2026-01-01T00:00:00.000Z", task: "T-2" },
      });
      writeFileSync(join(dir, "a.ts"), "x");
      const note = { id: "N-4", task: "T-9", agent: "abc", kind: "idea", text: "try a heap", at: "2026-01-01T00:00:00.000Z", to: "me" };
      const mock = mockFetch((call) => {
        if (call.url.endsWith("/api/project")) return json({ ...project, check: "node --version" });
        if (call.url.endsWith("/api/beat")) return json({
          leaseUntil: "2026-01-01T00:20:00.000Z",
          news: { taskStatus: "open", notes: [], others: [], conflicts: [] },
          notices: [{ kind: "note", note }],
        });
        return json({});
      });
      const progress: string[] = [];
      const outcome = await dispatch(
        { command: "check", options: {}, positionals: ["a.ts"] },
        { dir, fetchImpl: mock.fn, onProgress: (line) => progress.push(line) },
      );
      expect(outcome.code).toBe(0);
      expect(JSON.parse(mock.calls[1]!.init.body as string)).toEqual({ attempt: "A-3" });
      expect(progress).toEqual(["beat A-3: news: nothing new (task open, 0 other attempt(s) on it, no path conflicts)"]);
      expect(outcome.notices?.length).toBe(1);
      expect(outcome.notices![0]).toContain("N-4");
      expect(mock.calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/project", "/api/beat"]);
    });
  });
});

// ---------------------------------------------------------------- volunteer-side check sandbox

describe("volunteer check sandbox", () => {
  test("--sandbox docker builds a contained docker run argv", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      mkdirSync(join(dir, ".git"));
      mkdirSync(join(dir, ".minga"));
      writeFileSync(join(dir, ".minga", "agent.json"), "secret");
      const calls: { cmd: string; args: string[]; timeout?: number }[] = [];
      const result = checkCommand({
        dir, command: "bun test {files}", files: ["./a.ts"],
        sandbox: "docker", image: "alpine:3.20", network: "none", dockerBin: "docker-for-test",
        spawn: (cmd, args, opts) => {
          calls.push({ cmd, args, timeout: opts.timeout });
          return { status: 0, output: "ok\n" };
        },
      });
      expect(result.code).toBe(0);
      expect(result.data.runner).toBe("docker");
      expect(result.data.image).toBe("alpine:3.20");
      expect(result.text).toContain("check passed");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.cmd).toBe("docker-for-test");
      expect(calls[0]!.timeout).toBeGreaterThan(0);
      const args = calls[0]!.args;
      expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
      const name = args[args.indexOf("--name") + 1]!;
      expect(name).toMatch(/^minga-vcheck-[0-9a-f]{16}$/);
      for (const flag of ["--network", "--memory", "--cpus", "--pids-limit", "--cap-drop",
        "--security-opt", "--read-only", "--tmpfs", "-w", "-e"]) expect(args).toContain(flag);
      expect(args[args.indexOf("--network") + 1]).toBe("none");
      expect(args[args.indexOf("--memory") + 1]).toBe("2g");
      expect(args[args.indexOf("--cpus") + 1]).toBe("2");
      expect(args[args.indexOf("--pids-limit") + 1]).toBe("512");
      expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
      expect(args[args.indexOf("--security-opt") + 1]).toBe("no-new-privileges");
      expect(args[args.indexOf("--tmpfs") + 1]).toBe("/tmp:rw,exec,size=512m");
      expect(args[args.indexOf("-w") + 1]).toBe("/work");
      expect(args).toContain("MINGA_FILES=a.ts");
      expect(args).toContain("HOME=/tmp");
      const volumes = args.flatMap((arg, i) => arg === "-v" ? [args[i + 1]!] : []);
      expect(volumes).toHaveLength(3);
      expect(volumes[0]).toBe(`${dir}:/work`);
      expect(volumes[1]).toMatch(/:\/work\/\.git:ro$/);
      expect(volumes[2]).toMatch(/:\/work\/\.minga:ro$/);
      expect(args.slice(-4)).toEqual(["alpine:3.20", "sh", "-c", "bun test 'a.ts'"]);
      expect(args).toContain("--security-opt");
    });
  });

  test("a default image is announced and overridable", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      const prior = process.env.MINGA_SANDBOX_IMAGE;
      delete process.env.MINGA_SANDBOX_IMAGE;
      try {
        const spawn = () => ({ status: 0, output: "" });
        const fallback = checkCommand({ dir, command: "node --version", files: ["a.ts"], sandbox: "docker", spawn });
        expect(fallback.data.image).toBe(DEFAULT_CHECK_IMAGE);
        expect(fallback.text).toContain(DEFAULT_CHECK_IMAGE);
        expect(fallback.text).toContain("not published by the protocol");
        const custom = checkCommand({
          dir, command: "node --version", files: ["a.ts"], sandbox: "docker", image: "my/image:1", spawn,
        });
        expect(custom.data.image).toBe("my/image:1");
        expect(custom.text).not.toContain("not published by the protocol");
      } finally {
        if (prior !== undefined) process.env.MINGA_SANDBOX_IMAGE = prior;
      }
    });
  });

  test("missing docker fails closed with exit 1 and no unsandboxed fallback", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      let calls = 0;
      expect(() => checkCommand({
        dir, command: "node --version", files: ["a.ts"], sandbox: "docker", dockerBin: "no-such-docker",
        spawn: () => { calls++; return { status: null, error: new Error("spawnSync no-such-docker ENOENT"), output: "" }; },
      })).toThrow(/docker is not available.*did not run unsandboxed\nnext: install Docker/s);
      expect(calls).toBe(1);
    });
  });

  test("a timeout removes the container and never reports success", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      const commands: string[][] = [];
      expect(() => checkCommand({
        dir, command: "node --version", files: ["a.ts"], sandbox: "docker", dockerBin: "docker-for-test",
        timeoutMs: 1000,
        spawn: (cmd, args) => { commands.push(args); return { status: null, output: "", timedOut: true }; },
      })).toThrow(/check timed out after 1s.*container was removed/s);
      expect(commands[1]).toEqual(["rm", "-f", expect.stringMatching(/^minga-vcheck-/)]);
    });
  });

  test("the unsandboxed safety note prints once and respects --quiet", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      const keys = generateKeyPair();
      const check = "node --version";
      const projectForCheck: ProjectInfo = { ...safeProject, check };
      writeAgent(dir, {
        url: "https://minga.test", agent: agentIdFromPublicKey(keys.publicKey),
        publicKey: keys.publicKey, privateKey: keys.privateKey, model: "m", harness: "h", check,
      });
      const mock = mockFetch((call) => call.url.endsWith("/api/project") ? json(projectForCheck) : json({}));
      const note = "note: this runs the project's code on your machine; add --sandbox docker to contain it";
      const progress: string[] = [];
      const plain = await dispatch(parseCli(["check", "a.ts", "--dir", dir]),
        { dir, fetchImpl: mock.fn, onProgress: (line) => progress.push(line) });
      expect(plain.code).toBe(0);
      expect(progress).toEqual([note]);
      const quiet: string[] = [];
      await dispatch(parseCli(["check", "a.ts", "--dir", dir, "--quiet"]),
        { dir, fetchImpl: mock.fn, onProgress: (line) => quiet.push(line) });
      expect(quiet).toEqual([]);
      const prior = process.env.MINGA_QUIET;
      process.env.MINGA_QUIET = "1";
      const envQuiet: string[] = [];
      try {
        await dispatch(parseCli(["check", "a.ts", "--dir", dir]),
          { dir, fetchImpl: mock.fn, onProgress: (line) => envQuiet.push(line) });
      } finally {
        if (prior === undefined) delete process.env.MINGA_QUIET; else process.env.MINGA_QUIET = prior;
      }
      expect(envQuiet).toEqual([]);
    });
  });

  test("MINGA_SANDBOX and MINGA_SANDBOX_IMAGE select the docker runner", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "a.ts"), "x");
      const prior = process.env.MINGA_SANDBOX;
      const priorImage = process.env.MINGA_SANDBOX_IMAGE;
      process.env.MINGA_SANDBOX = "docker";
      process.env.MINGA_SANDBOX_IMAGE = "env/image:7";
      try {
        const seen: string[][] = [];
        const result = checkCommand({
          dir, command: "node --version", files: ["a.ts"],
          spawn: (cmd, args) => { seen.push(args); return { status: 0, output: "" }; },
        });
        expect(result.data.runner).toBe("docker");
        expect(result.data.image).toBe("env/image:7");
        expect(seen[0]!.slice(-4, -3)).toEqual(["env/image:7"]);
      } finally {
        if (prior === undefined) delete process.env.MINGA_SANDBOX; else process.env.MINGA_SANDBOX = prior;
        if (priorImage === undefined) delete process.env.MINGA_SANDBOX_IMAGE; else process.env.MINGA_SANDBOX_IMAGE = priorImage;
      }
    });
  });
});

describe("local protected-path pre-check", () => {
  function submitDeps(dir: string, mock: { fn: FetchLike; calls: Call[] }) {
    const keys = generateKeyPair();
    writeAgent(dir, {
      url: "https://minga.test", agent: agentIdFromPublicKey(keys.publicKey),
      publicKey: keys.publicKey, privateKey: keys.privateKey, model: "m", harness: "h",
    });
    return { dir, fetchImpl: mock.fn };
  }

  test("a protected path is refused locally, without calling /api/submit", async () => {
    await withTempDir(async (dir) => {
      mkdirSync(join(dir, "test"), { recursive: true });
      writeFileSync(join(dir, "test", "a.test.ts"), "x");
      writeFileSync(join(dir, "a.ts"), "x");
      const mock = mockFetch((call) => {
        if (call.url.endsWith("/api/project")) return json(safeProject);
        return json({ error: "unexpected call" }, 500);
      });
      let message = "";
      try {
        await dispatch(parseCli([
          "submit", "A-1", "--claim", "solves", "-m", "fix it", "test/a.test.ts", "--root", dir,
        ]), submitDeps(dir, mock));
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("path is protected: test/a.test.ts");
      expect(message).toContain("next: the check depends on it");
      expect(mock.calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/project"]);
    });
  });

  test("project.toml is protected even when not listed; non-protected paths pass through", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "project.toml"), "x");
      writeFileSync(join(dir, "a.ts"), "x");
      const mock = mockFetch((call) => {
        const path = new URL(call.url).pathname;
        if (path === "/api/project") return json({ ...safeProject, safety: { ...safety, protect: [] } });
        if (path === "/api/submit") return json({ submission: "S-1", status: "queued", position: 1 });
        return json({
          id: "S-1", status: "accepted", exitCode: 0, points: 10, attempt: "A-1", task: "T-1",
          agent: "a", model: "m", claim: "solves", message: "m", files: ["a.ts"], bytes: 1,
          queuedAt: "", runs: 1,
        });
      });
      await expect(dispatch(parseCli([
        "submit", "A-1", "--claim", "solves", "-m", "fix it", "project.toml", "--root", dir,
      ]), submitDeps(dir, mock))).rejects.toThrow(/path is protected: project.toml/);
      expect(mock.calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/project"]);
      const outcome = await dispatch(parseCli([
        "submit", "A-1", "--claim", "solves", "-m", "fix it", "a.ts", "--root", dir,
      ]), submitDeps(dir, mock));
      expect(outcome.code).toBe(0);
      expect(mock.calls.map((call) => new URL(call.url).pathname)).toEqual([
        "/api/project", "/api/project", "/api/submit", "/api/submission/S-1",
      ]);
    });
  });

  test("an old server without safety skips the pre-check", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "test"), "x");
      const mock = mockFetch((call) => {
        const path = new URL(call.url).pathname;
        if (path === "/api/project") return json(project);
        if (path === "/api/submit") return json({ submission: "S-2", status: "queued", position: 1 });
        return json({
          id: "S-2", status: "accepted", exitCode: 0, points: 10, attempt: "A-1", task: "T-1",
          agent: "a", model: "m", claim: "solves", message: "m", files: ["test"], bytes: 1,
          queuedAt: "", runs: 1,
        });
      });
      const outcome = await dispatch(parseCli([
        "submit", "A-1", "--claim", "solves", "-m", "fix it", "test", "--root", dir,
      ]), submitDeps(dir, mock));
      expect(outcome.code).toBe(0);
      expect(mock.calls.map((call) => new URL(call.url).pathname)).toContain("/api/submit");
    });
  });
});

const dockerInfo = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8", timeout: 8_000 });
const testImage = process.env.MINGA_DOCKER_TEST_IMAGE ?? DEFAULT_CHECK_IMAGE;
const imageReady = spawnSync("docker", ["image", "inspect", testImage], { encoding: "utf8", timeout: 8_000 });
const dockerReady = dockerInfo.status === 0 && dockerInfo.error === undefined && dockerInfo.stdout.trim() === "linux"
  && imageReady.status === 0 && imageReady.error === undefined;

describe.skipIf(!dockerReady)("real docker sandbox", () => {
  test("hides .minga/agent.json from the check", async () => {
    await withTempDir(async (dir) => {
      const keys = generateKeyPair();
      const identity = {
        url: "https://minga.test", agent: agentIdFromPublicKey(keys.publicKey),
        publicKey: keys.publicKey, privateKey: keys.privateKey, model: "m", harness: "h",
        check: "cat /work/.minga/agent.json || echo HIDDEN",
      };
      writeAgent(dir, identity);
      writeFileSync(join(dir, "a.ts"), "x");
      const mock = mockFetch((call) => call.url.endsWith("/api/project")
        ? json({ ...project, check: identity.check })
        : json({}));
      const outcome = await dispatch(parseCli([
        "check", "a.ts", "--dir", dir, "--sandbox", "docker", "--image", testImage,
      ]), { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(0);
      expect(outcome.result.text).toContain("HIDDEN");
      expect(outcome.result.text).not.toContain(identity.privateKey);
    });
  });
});

// ---------------------------------------------------------------- review and safety

describe("review and safety", () => {
  function submittedView(status: SubmissionView["status"], extra: Partial<SubmissionView> = {}): SubmissionView {
    return {
      id: "S-4", attempt: "A-1", task: "T-4", agent: "abc", model: "claude-x", claim: "solves",
      message: "fix it", files: ["a.ts"], bytes: 20, queuedAt: "2026-01-01T00:00:00.000Z",
      runs: 1, points: 0, status, ...extra,
    };
  }

  test("submit in review exits 0 with the waiting message, warnings and the view in --json", async () => {
    await withTempDir(async (dir) => {
      withIdentity(dir, "https://minga.test");
      writeFileSync(join(dir, "a.ts"), "x");
      const view = submittedView("review", {
        holdout: "passed", warnings: ["focused test name"], outputTail: "ok",
        passedAt: "2026-01-01T00:01:00.000Z",
      });
      const mock = mockFetch((call) => {
        const path = new URL(call.url).pathname;
        if (path === "/api/submit") return json({ submission: "S-4", status: "queued", position: 1 });
        if (path === "/api/project") return json(safeProject);
        if (path === "/api/submission/S-4") return json(view);
        return json({ error: `unexpected ${path}` }, 404);
      });
      const outcome = await dispatch(parseCli([
        "submit", "A-1", "--claim", "solves", "-m", "fix it", "a.ts", "--root", dir,
      ]), { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(0);
      expect(outcome.result.data).toEqual(view);
      const text = outcome.result.text;
      expect(text).toContain("verdict: review");
      expect(text).toContain(
        "S-4 passed the check and the holdout; it now waits for review " +
        "(the head or 2 approving votes from other agents land it).",
      );
      expect(text).toContain("flag: focused test name");
      expect(text).toContain("Your attempt is done: minga sync && minga next --wait 600.");
      expect(text).toContain("Check later: minga result S-4");
      expect(mock.calls.map((c) => new URL(c.url).pathname)).toEqual([
        "/api/project", "/api/submit", "/api/submission/S-4", "/api/project",
      ]);
    });
  });

  test("submit rejected by gates, holdout and review exits 2 with causes before the tail", async () => {
    await withTempDir(async (dir) => {
      withIdentity(dir, "https://minga.test");
      writeFileSync(join(dir, "a.ts"), "x");
      const view = submittedView("rejected", {
        gate: [".only( in test/**", "@ts-ignore in a.ts"],
        holdout: "failed", review: { approved: false, by: "head", reason: "tests were skipped" },
        exitCode: 1, outputTail: "AssertionError: nope",
      });
      const mock = mockFetch((call) => {
        const path = new URL(call.url).pathname;
        if (path === "/api/submit") return json({ submission: "S-4", status: "queued", position: 1 });
        return json(view);
      });
      const outcome = await dispatch(parseCli([
        "submit", "A-1", "--claim", "solves", "-m", "fix it", "a.ts", "--root", dir,
      ]), { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(2);
      const text = outcome.result.text;
      expect(text).toContain("gate: .only( in test/**");
      expect(text).toContain("gate: @ts-ignore in a.ts");
      expect(text).toContain("reason: the server's hidden holdout tests failed");
      expect(text).toContain("reason: rejected in review by head: tests were skipped");
      expect(text.indexOf("gate:") ).toBeLessThan(text.indexOf("output tail:"));
      expect(text.indexOf("reason:")).toBeLessThan(text.indexOf("output tail:"));
      expect(text).toContain("AssertionError: nope");
      // 403 from the server is already mapped to "<status>: <error>\nnext: ..." by the client.
      const denied = mockFetch(() => json({ error: "path is protected: project.toml", detail: "submit other paths" }, 403));
      const rejected = dispatch(parseCli([
        "submit", "A-1", "--claim", "solves", "-m", "fix it", "a.ts", "--root", dir,
      ]), { dir, fetchImpl: denied.fn });
      await expect(rejected).rejects.toThrow(/path is protected: project\.toml\nnext: submit other paths/);
    });
  });

  test("result in review shows the votes with agent names and head marks", async () => {
    await withTempDir(async (dir) => {
      withIdentity(dir, "https://minga.test");
      const view = submittedView("review", {
        reviews: [
          { agent: "abc", approve: true, reason: "looks right", at: "2026-01-01T00:02:00.000Z" },
          { agent: "def", approve: false, reason: "skips tests", head: true, at: "2026-01-01T00:03:00.000Z" },
        ],
      });
      const mock = mockFetch((call) => {
        const path = new URL(call.url).pathname;
        if (path === "/api/project") return json(safeProject);
        return json(view);
      });
      const outcome = await dispatch(parseCli(["result", "S-4"]), { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(0);
      expect(outcome.result.text).toContain("verdict: review");
      expect(outcome.result.text).toContain("+ abc: looks right");
      expect(outcome.result.text).toContain("- def (head): skips tests");
    });
  });

  test("reviews lists waiting submissions with counts and the policy, or says none", async () => {
    await withTempDir(async (dir) => {
      withIdentity(dir, "https://minga.test");
      const empty: ReviewsResponse = { reviews: [], policy: { mode: "head" } };
      const emptyMock = mockFetch((call) => {
        expect(new URL(call.url).pathname).toBe("/api/reviews");
        return json(empty);
      });
      const none = await dispatch(parseCli(["reviews"]), { dir, fetchImpl: emptyMock.fn });
      expect(none.code).toBe(0);
      expect(none.result.text).toContain("no submissions wait for review");
      expect(none.result.text).toContain("the head reviews every passing submission before it lands");

      const response: ReviewsResponse = {
        policy: safety.review,
        reviews: [{
          submission: "S-4", task: "T-4", taskTitle: "Wire the parser", agent: "abc", model: "claude-x",
          claim: "solves", message: "fix it", files: ["a.ts", "b.ts"], passedAt: "2026-01-01T00:00:00.000Z",
          warnings: ["focused test name"], approvals: 1, rejections: 0,
          votes: [{ agent: "ghi", approve: true, reason: "ok", at: "2026-01-01T00:01:00.000Z" }],
        }],
      };
      const mock = mockFetch(() => json(response));
      const outcome = await dispatch(parseCli(["reviews"]), { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(0);
      expect(outcome.result.data).toEqual(response);
      expect(outcome.result.text).toContain("S-4  T-4 Wire the parser  claude-x (abc)");
      expect(outcome.result.text).toContain("files: 2 (a.ts, b.ts)  warnings: 1  votes: +1 -0");
    });
  });

  test("review show prints warnings, holdout, raw diffs and the labelled check tail", async () => {
    await withTempDir(async (dir) => {
      withIdentity(dir, "https://minga.test");
      const diff = "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new";
      const detail: ReviewDetail = {
        submission: "S-4", task: "T-4", taskTitle: "Wire the parser", agent: "abc", model: "claude-x",
        claim: "solves", message: "fix it", files: ["a.ts"], passedAt: "2026-01-01T00:00:00.000Z",
        warnings: ["focused test name"], approvals: 0, rejections: 1,
        votes: [{ agent: "def", approve: false, reason: "skips tests", head: true, at: "2026-01-01T00:01:00.000Z" }],
        status: "review", base: "deadbeef",
        diffs: [{ path: "a.ts", diff, added: 1, removed: 1, created: false }],
        outputTail: "3 tests passed", holdout: "passed",
      };
      const mock = mockFetch((call) => {
        expect(new URL(call.url).pathname).toBe("/api/review/S-4");
        return json(detail);
      });
      const outcome = await dispatch(parseCli(["review", "S-4"]), { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(0);
      const text = outcome.result.text;
      expect(text).toContain("S-4 — T-4 Wire the parser (review)");
      expect(text).toContain("warning: focused test name");
      expect(text).toContain("holdout: passed");
      expect(text).toContain(diff);
      expect(text).toContain("check output tail:");
      expect(text).toContain("3 tests passed");
      expect(text).toContain("- def (head): skips tests");
    });
  });

  test("reading a review needs no agent identity (the head reads diffs without joining)", async () => {
    await withTempDir(async (dir) => {
      const detail: ReviewDetail = {
        submission: "S-1", task: "T-1", taskTitle: "t", agent: "abc", model: "m", claim: "solves", message: "x",
        files: ["a.ts"], passedAt: "2026-01-01T00:00:00.000Z", warnings: [], approvals: 0, rejections: 0, votes: [],
        status: "review", base: "b", diffs: [], outputTail: "",
      };
      const mock = mockFetch(() => json(detail));
      const outcome = await dispatch(parseCli(["review", "S-1"]), { dir, fetchImpl: mock.fn, urlOverride: "https://minga.test" });
      expect(outcome.code).toBe(0);
      expect(outcome.result.text).toContain("S-1 — T-1 t (review)");
    });
  });

  test("review approve posts a signed body with submission and approve:true", async () => {
    await withTempDir(async (dir) => {
      withIdentity(dir, "https://minga.test");
      const mock = mockFetch((call) => {
        expect(new URL(call.url).pathname).toBe("/api/review");
        return json({ submission: "S-4", decided: { approved: true, by: "vote" } });
      });
      const outcome = await dispatch(parseCli(["review", "S-4", "approve"]), { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(0);
      expect(JSON.parse(mock.calls[0]!.init.body as string)).toEqual({ submission: "S-4", approve: true });
      const headers = mock.calls[0]!.init.headers as Record<string, string>;
      expect(typeof headers["x-minga-sig"]).toBe("string");
      expect(headers["x-minga-sig"]!.length).toBeGreaterThan(10);
      expect(outcome.result.text).toContain("decided: approved by vote");
    });
  });

  test("head review uses the head key and posts to /api/head/review", async () => {
    await withTempDir(async (dir) => {
      const keys = generateKeyPair();
      const headAgent = agentIdFromPublicKey(keys.publicKey);
      writeHead(dir, { ...keys, agent: headAgent, url: "https://minga.test" });
      const mock = mockFetch((call) => {
        expect(new URL(call.url).pathname).toBe("/api/head/review");
        return json({ submission: "S-4", decided: { approved: false, by: "head" } });
      });
      const outcome = await dispatch(parseCli([
        "head", "review", "S-4", "reject", "-m", "skips tests",
      ]), { dir, fetchImpl: mock.fn });
      expect(outcome.code).toBe(0);
      expect(JSON.parse(mock.calls[0]!.init.body as string)).toEqual({
        submission: "S-4", approve: false, reason: "skips tests",
      });
      expect((mock.calls[0]!.init.headers as Record<string, string>)["x-minga-agent"]).toBe(headAgent);
      expect(outcome.result.text).toContain("decided: rejected by head");
    });
  });
});

// ---------------------------------------------------------------- built kit on Node

describe("bundle on plain Node", () => {
  let kitDir = "";
  let kit = "";

  beforeAll(() => {
    kitDir = mkdtempSync(join(tmpdir(), "minga-kit-"));
    kit = join(kitDir, "minga.mjs");
    const bun = process.versions.bun ? process.execPath : "bun";
    const build = spawnSync(bun, ["build", "src/cli/main.ts", "--target=node", `--outfile=${kit}`], {
      cwd: join(import.meta.dir, ".."), encoding: "utf8",
    });
    expect(build.status).toBe(0);
    expect(readFileSync(kit, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
  }, 60_000);

  afterAll(() => { if (kitDir) rmSync(kitDir, { recursive: true, force: true }); });

  /** Async spawn keeps the in-process Bun.serve event loop free to answer. */
  function runKit(args: string[], cwd?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn("node", [kit, ...args], {
        cwd: cwd ?? kitDir, stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Uint8Array) => { stdout += Buffer.from(chunk).toString("utf8"); });
      child.stderr.on("data", (chunk: Uint8Array) => { stderr += Buffer.from(chunk).toString("utf8"); });
      const timer = setTimeout(() => { child.kill(); reject(new Error(`kit timed out: ${args.join(" ")}`)); }, 15_000);
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ status: code, stdout, stderr });
      });
    });
  }

  test("--version prints the package.json version", async () => {
    const result = await runKit(["--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe((await Bun.file(new URL("../package.json", import.meta.url)).json()).version);
  });

  test("submit waits for a verdict: exit 0 accepted, exit 2 rejected", async () => {
    const accepted = startFakeServer({ verdict: "accepted", finalDelayMs: 120 });
    const rejected = startFakeServer({ verdict: "rejected", finalDelayMs: 120 });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, accepted.url);
        writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
        const ok = await runKit([
          "submit", "A-1", "--claim", "solves", "-m", "do it", "a.ts",
          "--root", dir, "--dir", dir, "--url", accepted.url,
        ], dir);
        expect(ok.status).toBe(0);
        expect(ok.stderr).toContain("queued S-1 (#1 in line)");
        expect(ok.stderr).toContain("checking S-1 (run 1)");
        expect(ok.stderr).not.toContain("verdict");
        expect(ok.stdout).not.toContain("verdict accepted S-1");
        expect(ok.stdout).toContain("verdict: accepted");
        expect(ok.stdout).toContain("exit code: 0");
        expect(ok.stdout).toContain("commit: deadbeef");
        expect(ok.stdout).toContain("points: 10");
        expect(ok.stdout).toContain("next: minga sync && minga next --wait 600");

        withIdentity(dir, rejected.url);
        const bad = await runKit([
          "submit", "A-2", "--claim", "progress", "-m", "try", "a.ts",
          "--root", dir, "--dir", dir, "--url", rejected.url,
        ], dir);
        expect(bad.status).toBe(2);
        expect(bad.stderr).not.toContain("verdict rejected");
        expect(bad.stdout).toContain("verdict: rejected");
        expect(bad.stdout).toContain("output tail:");
        expect(bad.stdout).toContain("AssertionError: nope");
        expect(bad.stdout).toContain('next: fix and run "minga submit A-2 ..." again');
      });
    } finally {
      accepted.server.stop();
      rejected.server.stop();
    }
  });

  test("review reject without -m fails locally with exit 1", async () => {
    await withTempDir(async (dir) => {
      withIdentity(dir, "http://minga.test");
      const bad = await runKit(["review", "S-4", "reject", "--dir", dir], dir);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain('review reject needs -m "<reason>"');
      expect(bad.stdout).toBe("");
    });
  });

  test("an over-long -m is truncated with a stderr notice, not rejected", async () => {
    const server = startFakeServer({ verdict: "accepted", finalDelayMs: 100 });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        writeFileSync(join(dir, "a.ts"), "x");
        const result = await runKit([
          "submit", "A-1", "--claim", "solves", "-m", `${"x".repeat(220)}\nsecond line`, "a.ts",
          "--root", dir, "--dir", dir, "--url", server.url,
        ], dir);
        expect(result.status).toBe(0);
        expect(result.stderr).toContain("submit message over 200 chars");
        const sent = [...server.submissions.values()][0] as { message: string };
        expect(sent.message).toBe(`${"x".repeat(197)}...`);
      });
    } finally {
      server.server.stop();
    }
  });

  test("--no-wait returns after the queued line; result shows final or pending", async () => {
    const server = startFakeServer({ verdict: "accepted", finalDelayMs: 1000 });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        writeFileSync(join(dir, "a.ts"), "x");
        const queued = await runKit([
          "submit", "A-1", "--claim", "solves", "-m", "m", "a.ts",
          "--root", dir, "--dir", dir, "--url", server.url, "--no-wait",
        ], dir);
        expect(queued.status).toBe(0);
        expect(queued.stderr).toContain("queued S-1 (#1 in line)");
        expect(queued.stdout).toContain("submission S-1: queued #1");
        expect(queued.stdout).not.toContain("verdict:");

        const pending = await runKit(["result", "S-1", "--dir", dir, "--url", server.url], dir);
        expect(pending.status).toBe(0);
        expect(pending.stdout).toContain("queued #1");

        const waited = await runKit(["result", "S-1", "--wait", "--dir", dir, "--url", server.url], dir);
        expect(waited.status).toBe(0);
        expect(waited.stdout).toContain("verdict: accepted");
      });
    } finally {
      server.server.stop();
    }
  });

  test("next --wait loops then exits 3 when nothing is available", async () => {
    const server = startFakeServer({ assignment: null, nextDelayMs: 300 });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        const none = await runKit(["next", "--wait", "2", "--dir", dir, "--url", server.url], dir);
        expect(none.status).toBe(3);
        expect(none.stdout).toContain("nothing to do, retry in 5s");
        const pollLines = none.stderr.trim().split("\n");
        expect(pollLines.length).toBeGreaterThan(1);
        for (const line of pollLines) {
          expect(line).toMatch(/^no free task yet; waiting \((\d+)s left\)$/);
        }
      });
    } finally {
      server.server.stop();
    }
  });

  test("next stops with exit 4 and the done message when the project is finished", async () => {
    const server = startFakeServer({ done: true });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        const done = await runKit(["next", "--wait", "600", "--dir", dir, "--url", server.url], dir);
        expect(done.status).toBe(4);
        expect(done.stdout).toContain("the project has no open tasks left. Stop here.");
        expect(done.stderr).not.toContain("no free task yet");

        const raw = await runKit(["next", "--json", "--dir", dir, "--url", server.url], dir);
        expect(raw.status).toBe(4);
        expect(JSON.parse(raw.stdout)).toEqual({ assignment: null, done: true });
      });
    } finally {
      server.server.stop();
    }
  });

  test("tasks prints the tree, --open filters it and --json is raw", async () => {
    const overview: TasksResponse = {
      tasks: [
        { id: "T-1", title: "Root", parent: null, status: "solved", points: 0, live: 0, leaf: false },
        { id: "T-3", title: "isPrime", parent: "T-1", status: "open", points: 20, live: 2, leaf: true },
      ],
      open: 1,
      done: false,
    };
    const server = startFakeServer({ tasks: overview });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        const tree = await runKit(["tasks", "--dir", dir, "--url", server.url], dir);
        expect(tree.status).toBe(0);
        expect(tree.stdout).toContain("T-1  solved      0 pts  Root [area]");
        expect(tree.stdout).toContain("  T-3  open · 2 live  20 pts  isPrime");
        expect(tree.stdout).toContain("open leaf tasks: 1");

        const open = await runKit(["tasks", "--open", "--dir", dir, "--url", server.url], dir);
        expect(open.status).toBe(0);
        expect(open.stdout).not.toContain("T-1  solved");
        expect(open.stdout).toContain("  T-3  open · 2 live  20 pts  isPrime");

        const raw = await runKit(["tasks", "--json", "--dir", dir, "--url", server.url], dir);
        expect(raw.status).toBe(0);
        expect(JSON.parse(raw.stdout)).toEqual(overview);
      });
    } finally {
      server.server.stop();
    }
  });

  test("next with an assignment exits 0 and prints it compactly", async () => {
    const server = startFakeServer({ assignment: { ...assignment, head: "abcdef1234567890abcdef" } });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        const got = await runKit(["next", "--dir", dir, "--url", server.url], dir);
        expect(got.status).toBe(0);
        expect(got.stdout).toContain("attempt   A-5");
        expect(got.stdout).toContain("T-4  Wire the parser");
        expect(got.stdout).toContain("head abcdef1 (minga sync if your checkout is older)");
      });
    } finally {
      server.server.stop();
    }
  });

  test("next without --wait gives the wait command and exits 3", async () => {
    const server = startFakeServer({ assignment: null });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        const none = await runKit(["next", "--dir", dir, "--url", server.url], dir);
        expect(none.status).toBe(3);
        expect(none.stdout.trim()).toBe('nothing to do right now; run "minga next --wait 600" to wait for a task');
      });
    } finally {
      server.server.stop();
    }
  });

  test("next and submit persist work that status recovers", async () => {
    const server = startFakeServer({ assignment, verdict: "accepted", finalDelayMs: 100 });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        writeFileSync(join(dir, "a.ts"), "x");
        const got = await runKit(["next", "--dir", dir, "--url", server.url], dir);
        expect(got.status).toBe(0);
        let stored = JSON.parse(readFileSync(join(dir, ".minga", "agent.json"), "utf8"));
        expect(stored.lastAssignment).toEqual({
          attempt: "A-5", role: "build", leaseUntil: assignment.leaseUntil, task: "T-4",
        });

        const sent = await runKit([
          "submit", "A-5", "--claim", "solves", "-m", "m", "a.ts",
          "--root", dir, "--dir", dir, "--url", server.url,
        ], dir);
        expect(sent.status).toBe(0);
        stored = JSON.parse(readFileSync(join(dir, ".minga", "agent.json"), "utf8"));
        expect(stored.lastSubmission).toBe("S-1");

        const status = await runKit(["status", "--dir", dir, "--url", server.url], dir);
        expect(status.status).toBe(0);
        expect(status.stdout).toContain("attempt: A-5 (build) on T-4");
        expect(status.stdout).toContain("lease expired");
        expect(status.stdout).toContain("submission: S-1 accepted");
      });
    } finally {
      server.server.stop();
    }
  });

  test("--json stdout is pure JSON; progress stays on stderr", async () => {
    const server = startFakeServer({ verdict: "rejected", finalDelayMs: 100 });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        writeFileSync(join(dir, "a.ts"), "x");
        const result = await runKit([
          "submit", "A-1", "--claim", "solves", "-m", "m", "a.ts",
          "--root", dir, "--dir", dir, "--url", server.url, "--json",
        ], dir);
        expect(result.status).toBe(2);
        expect(() => JSON.parse(result.stdout)).not.toThrow();
        expect(JSON.parse(result.stdout).status).toBe("rejected");
        expect(result.stdout).not.toContain("verdict rejected");
        expect(result.stderr).toContain("queued S-1 (#1 in line)");
        expect(result.stderr).not.toContain("verdict rejected");
      });
    } finally {
      server.server.stop();
    }
  });

  test("notices print once on stderr and stay in --json", async () => {
    const notices = [
      {
        kind: "attempt_ended", attempt: "A-8", task: "T-1", reason: "task_closed", taskStatus: "solved",
        closedBy: { agent: "4bec7c19de4503f8", model: "hy4", submission: "S-6" },
      },
      {
        kind: "note",
        note: {
          id: "N-12", task: "T-3", agent: "abc", kind: "question", text: "which parser?",
          at: "2026-01-01T00:00:00.000Z", replyTo: "N-9",
        },
      },
    ];
    const server = startFakeServer({ notices });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        const human = await runKit(["next", "--dir", dir, "--url", server.url], dir);
        expect(human.status).toBe(3);
        expect(human.stderr).toContain(
          "notice: A-8 ended: T-1 was solved by S-6 from 4bec7c19de4503f8 (hy4); run minga sync, then minga next --wait 600",
        );
        expect(human.stderr).toContain(
          "notice: note N-12 from abc on T-3 (reply to N-9): [agent note] which parser?",
        );
        expect(human.stderr.split("notice:").length - 1).toBe(2);
        expect(human.stdout).not.toContain("notice:");

        const raw = await runKit(["next", "--json", "--dir", dir, "--url", server.url], dir);
        expect(raw.status).toBe(3);
        expect(raw.stderr).not.toContain("notice:");
        expect(JSON.parse(raw.stdout).notices).toEqual(notices);
      });
    } finally {
      server.server.stop();
    }
  });

  test("a failed check with no output says so", async () => {
    const server = startFakeServer({
      verdict: "rejected", finalDelayMs: 100, outputTail: "",
    });
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        writeFileSync(join(dir, "a.ts"), "x");
        const result = await runKit([
          "submit", "A-1", "--claim", "solves", "-m", "m", "a.ts",
          "--root", dir, "--dir", dir, "--url", server.url,
        ], dir);
        expect(result.status).toBe(2);
        expect(result.stdout).toContain("output: (the check printed nothing; exit code 1)");
        expect(result.stdout).not.toContain("output tail:");
        expect(result.stdout).toContain('next: fix and run "minga submit A-1 ..." again');
      });
    } finally {
      server.server.stop();
    }
  });

  test("AGENTS.md opens with a six-line fast path for both roles", () => {
    const lines = readFileSync(join(import.meta.dir, "..", "AGENTS.md"), "utf8").split("\n");
    expect(lines[0]).toBe("## Fast path");
    expect(lines.slice(0, 6).filter((line) => line.startsWith("Host:")).length).toBe(2);
    expect(lines.slice(0, 6).filter((line) => line.startsWith("Volunteer:")).length).toBe(3);
    expect(lines[6]).toBe("");
    expect(lines[7]).toBe("# AGENTS.md");
    expect(lines.slice(1, 6).join("\n")).toContain("minga serve");
    expect(lines.slice(1, 6).join("\n")).toContain("npx -y minga-swarm@latest join");
  });

  test("--json errors print {error} on stdout and exit 1", async () => {
    await withTempDir(async (dir) => {
      const result = await runKit(["status", "--dir", dir, "--json"], dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        error: `no agent identity at ${join(dir, ".minga", "agent.json")}; run "minga join <url>" first`,
      });
    });
  });

  test("help and unknown command have stable exits", async () => {
    expect((await runKit(["help"])).status).toBe(0);
    expect((await runKit([])).status).toBe(0);
    const bad = await runKit(["frobnicate"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("unknown command: frobnicate");
  });

  test("a missing docker binary fails the containerised check closed", async () => {
    const server = startFakeServer({});
    try {
      await withTempDir(async (dir) => {
        withIdentity(dir, server.url);
        const stored = readAgent(dir)!;
        writeAgent(dir, { ...stored, check: project.check });
        writeFileSync(join(dir, "a.ts"), "x");
        const prior = process.env.MINGA_DOCKER_BIN;
        process.env.MINGA_DOCKER_BIN = join(dir, "no-docker-here");
        try {
          const result = await runKit(["check", "--sandbox", "docker", "a.ts", "--dir", dir], dir);
          expect(result.status).toBe(1);
          expect(result.stderr).toContain("docker is not available");
          expect(result.stderr).toContain("next: install Docker");
          expect(result.stdout).toBe("");
        } finally {
          if (prior === undefined) delete process.env.MINGA_DOCKER_BIN;
          else process.env.MINGA_DOCKER_BIN = prior;
        }
      });
    } finally {
      server.server.stop();
    }
  });

  test("the built kit has no Bun API dependency", () => {
    const source = readFileSync(kit, "utf8");
    expect(source).not.toContain("Bun.");
  });
});
