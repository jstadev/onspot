// `pins ship` through the real CLI: real git, a real pins server, and fake gh, proj, systemd-run and systemctl programs
// on PATH. The fake systemd-run starts the release unit's command as systemd does; no test reaches the real systemd.
// The module's own cases are in ship.test.js; this file proves that the CLI wires it (API shape, exit code, after shot).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createApp } from "../src/app.js";
import { openStore } from "../src/store.js";

const bin = fileURLToPath(new URL("../bin/pins.js", import.meta.url));
const run = promisify(execFile);
const git = async (repo, ...args) => (await run("git", ["-C", repo, ...args])).stdout.trim();

const FAKE_GH = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, "utf8"));
const git = (...a) => execFileSync("git", ["-C", process.env.FAKE_MERGER, ...a], { encoding: "utf8" }).trim();
const flag = (name) => args[args.indexOf(name) + 1];
const value = (name) => args.find((a) => a.startsWith(name + "="))?.slice(name.length + 1);
const byNumber = () => state.prs.find((p) => p.number === Number(args[2]));
if (args[1] === "list") {
  const pr = state.prs.filter((p) => p.head === flag("--head")).at(-1);
  console.log(JSON.stringify(pr ? [{ number: pr.number, state: pr.state, headRefOid: pr.headRefOid ?? null }] : []));
} else if (args[1] === "create") {
  const pr = { number: state.prs.length + 1, head: flag("--head"), state: "OPEN", title: value("--title"), body: value("--body") };
  state.prs.push(pr);
  console.log("https://github.com/jstadev/demo/pull/" + pr.number);
} else if (args[1] === "merge") {
  const pr = byNumber();
  git("fetch", "-q", "origin");
  git("checkout", "-q", "-B", "main", "origin/main");
  pr.headRefOid = git("rev-parse", "origin/" + pr.head);
  git("merge", "-q", "--squash", "origin/" + pr.head);
  git("commit", "-q", "-m", pr.title + " (#" + pr.number + ")");
  git("push", "-q", "origin", "main");
  git("push", "-q", "origin", "--delete", pr.head);
  pr.mergeCommit = git("rev-parse", "HEAD");
  pr.state = "MERGED";
} else if (args[1] === "view") {
  const pr = byNumber();
  console.log(JSON.stringify({ state: pr.state, mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null }));
} else {
  console.error("fake gh: unknown " + args.join(" "));
  process.exit(1);
}
fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state));
`;
const FAKE_PROJ = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_PROJ_LOG, args.join(" ") + "\\n");
if (args[0] !== "release" || args[2] !== "staging") process.exit(9);
console.log("staging: v0.1.1 at 0123456789ab");
console.log(args[1] + ": staging runs v0.1.1 (0123456789ab)");
`;
// Records its arguments, then starts the command after "--" detached, with only the --setenv variables (and the FAKE_*
// plumbing of this test), in --working-directory, with its output in a log. It returns at once, as systemd-run does.
const FAKE_SYSTEMD_RUN = `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_UNIT_LOG, JSON.stringify(args) + "\\n");
const at = args.indexOf("--");
const env = {};
for (const arg of args.slice(0, at)) if (arg.startsWith("--setenv=")) { const pair = arg.slice(9); env[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1); }
for (const [name, value] of Object.entries(process.env)) if (name.startsWith("FAKE_")) env[name] = value;
const cwd = args.find((arg) => arg.startsWith("--working-directory=")).split("=")[1];
const out = fs.openSync(process.env.FAKE_UNIT_OUT, "a");
const child = spawn(args[at + 1], args.slice(at + 2), { cwd, env, detached: true, stdio: ["ignore", out, out] });
fs.writeFileSync(process.env.FAKE_UNIT_PID, String(child.pid));
child.unref();
`;
const FAKE_SYSTEMCTL = "#!/bin/sh\necho inactive\n";

async function fixture(t, { gate = "grep -q two app.txt" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pins-ship-cli-"));
  const [origin, main, wt, merger, fakes] = ["origin.git", "main", "wt", "merger", "bin"].map((name) => join(root, name));
  const store = openStore({ file: ":memory:", shotsDir: join(root, "shots") });
  const app = createApp({ store, version: "test" });
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    app.close();
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, "init", "-q", "-b", "main", main);
  await git(main, "config", "user.name", "Test");
  await git(main, "config", "user.email", "test@example.com");
  mkdirSync(join(main, "deploy"));
  writeFileSync(join(main, "deploy/project.json"), JSON.stringify({
    key: "demo", repo: "jstadev/demo", release: { build: null, test: gate }, channels: { staging: { domains: ["demo.koglabs.com"] } },
  }));
  writeFileSync(join(main, "app.txt"), "one\ntwo\n");
  await git(main, "add", ".");
  await git(main, "commit", "-q", "-m", "init");
  await git(main, "remote", "add", "origin", origin);
  await git(main, "push", "-q", "-u", "origin", "main");
  await git(main, "worktree", "add", "-q", "-b", "pin1", wt);
  await git(root, "clone", "-q", origin, merger);
  await git(merger, "config", "user.name", "GitHub");
  await git(merger, "config", "user.email", "gh@example.com");
  mkdirSync(fakes);
  for (const [name, text] of [["gh", FAKE_GH], ["proj", FAKE_PROJ], ["systemd-run", FAKE_SYSTEMD_RUN], ["systemctl", FAKE_SYSTEMCTL]]) {
    writeFileSync(join(fakes, name), text);
    chmodSync(join(fakes, name), 0o755);
  }
  const stateFile = join(root, "gh.json"), projLog = join(root, "proj.log");
  const unitLog = join(root, "unit.log"), unitOut = join(root, "unit.out"), unitPid = join(root, "unit.pid");
  writeFileSync(stateFile, JSON.stringify({ prs: [] }));
  writeFileSync(projLog, "");
  const env = {
    PATH: `${fakes}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, PINS_PORT: String(server.address().port), PINS_AGENT: "claude",
    PINS_LOCK_DIR: join(root, "locks"), PINS_FACTS_DIR: join(root, "facts"), PLAYWRIGHT_CORE: join(root, "no-playwright.mjs"),
    FAKE_STATE: stateFile, FAKE_MERGER: merger, FAKE_PROJ_LOG: projLog, FAKE_UNIT_LOG: unitLog, FAKE_UNIT_OUT: unitOut, FAKE_UNIT_PID: unitPid,
  };
  // The end of the release unit that the fake systemd-run started. A unit that is still alive at the end is stopped.
  const unitPidNow = () => (existsSync(unitPid) ? Number(readFileSync(unitPid, "utf8")) : 0);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  t.after(() => { const pid = unitPidNow(); if (pid && alive(pid)) process.kill(pid, "SIGKILL"); });
  const unitEnd = async () => {
    for (let waited = 0; waited < 60000; waited += 50) {
      const pid = unitPidNow();
      if (pid && !alive(pid)) return readFileSync(unitOut, "utf8");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the release unit did not end in 60 s");
  };
  const cli = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env, stdio: ["ignore", "pipe", "pipe"], timeout: 60000 });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  const pin = store.createPin({ url: "https://demo.koglabs.com/", title: "Demo", note: "Change two", targets: [{ selector: "h1", label: 'h1 "Demo"' }] });
  return { store, pin, origin, main, wt, cli, projLog, stateFile, unitLog, unitEnd, unitPidNow, lockDir: env.PINS_LOCK_DIR };
}

test("pins ship --wait through the CLI: commit, gate, merge, release to staging, close the pin, remove the worktree", { timeout: 90000 }, async (t) => {
  const f = await fixture(t);
  const id = String(f.pin.id);
  f.store.transition(f.pin.id, "start", { agent: "claude", kind: "agent", run: "triad:1" });
  writeFileSync(join(f.wt, "app.txt"), "one\ntwo\nthree\n");
  const result = await f.cli(["ship", id, "--dir", f.wt, "--summary", "The list has a third line", "--wait", "app.txt"]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const lines = result.stdout.trimEnd().split("\n");
  for (const [index, pattern] of [/^Gate passes \(\d+ s\)$/, /^Merged [0-9a-f]{7}$/, /^Live on staging v0\.1\.1$/, /^after shot failed: /, new RegExp(`^#${id} done · [0-9a-f]{7} · https://demo\\.koglabs\\.com$`)].entries()) {
    const at = lines.findIndex((line) => pattern.test(line));
    assert.ok(at >= 0, `missing line ${pattern}: ${result.stdout}`);
    if (index) assert.ok(at > lines.findIndex((line) => /^Gate passes/.test(line)), "the gate comes first");
  }
  const merge = await git(f.origin, "rev-parse", "main");
  const pin = f.store.getPin(f.pin.id);
  assert.deepEqual([pin.status, pin.commit, pin.summary, pin.agent], ["done", merge, "The list has a third line", "claude"]);
  assert.equal(await git(f.origin, "show", "main:app.txt"), "one\ntwo\nthree");
  assert.equal(readFileSync(f.projLog, "utf8"), "release demo staging\n", "one release, to staging only");
  assert.equal(existsSync(f.wt), false, "the worktree is gone");
  // A second run has nothing to do: the pin is done.
  const again = await f.cli(["ship", id, "--dir", f.main, "--summary", "x", "app.txt"]);
  assert.equal(again.code, 1);
  assert.equal(readFileSync(f.projLog, "utf8"), "release demo staging\n");
  assert.equal(existsSync(f.unitLog), false, "--wait starts no unit");
});

test("pins ship --wait through the CLI: a failed gate exits 1, pushes nothing and leaves the pin working; bad usage exits 2", { timeout: 90000 }, async (t) => {
  const f = await fixture(t);
  const id = String(f.pin.id);
  f.store.transition(f.pin.id, "start", { agent: "claude", kind: "agent", run: "triad:1" });
  writeFileSync(join(f.wt, "app.txt"), "one\n");
  const failed = await f.cli(["ship", id, "--dir", f.wt, "--summary", "Shorter list", "--wait", "app.txt"]);
  assert.equal(failed.code, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /^ship stopped at gate: release\.test exited 1$/m);
  assert.match(failed.stdout, /^Fix it and run the same command again\.$/m);
  assert.equal(f.store.getPin(f.pin.id).status, "working");
  assert.equal(JSON.parse(readFileSync(f.stateFile, "utf8")).prs.length, 0, "no PR");
  assert.equal(readFileSync(f.projLog, "utf8"), "", "no release");
  for (const args of [["ship"], ["ship", id], ["ship", id, "app.txt"], ["ship", id, "--dir", f.wt, "app.txt"], ["ship", id, "--dir", "wt", "--summary", "x", "app.txt"],
    ["ship", "0", "--dir", f.wt, "--summary", "x", "app.txt"], ["ship", id, "--dir", f.wt, "--summary", "x", "--message", "x".repeat(4001), "app.txt"],
    ["ship", id, "--dir", f.wt, "--summary", "x", "--wait", "--wait", "app.txt"], ["ship-unit"], ["ship-unit", "0"], ["ship-unit", id, "x"]]) {
    const usage = await f.cli(args);
    assert.equal(usage.code, 2, args.join(" "));
    assert.match(usage.stderr, /pins ship <id> --dir <worktree> --summary/);
  }
});

test("pins ship through the CLI queues the release unit and returns; the unit ships the pin and closes it", { timeout: 90000 }, async (t) => {
  const f = await fixture(t);
  const id = String(f.pin.id);
  f.store.transition(f.pin.id, "start", { agent: "claude", kind: "agent", run: "triad:1" });
  writeFileSync(join(f.wt, "app.txt"), "one\ntwo\nthree\n");
  const queued = await f.cli(["ship", id, "--dir", f.wt, "--summary", "The list has a third line costs $5 and 100%", "app.txt"]);
  assert.equal(queued.code, 0, queued.stdout + queued.stderr);
  assert.equal(queued.stdout.trimEnd().split("\n").at(-1), "queued; this session can end");
  assert.doesNotMatch(queued.stdout, /Gate passes|Merged/, "the call runs no gate and no merge");
  const [args] = readFileSync(f.unitLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(args.includes(`--unit=onspot-ship-${id}.service`) && args.includes("--collect"), args.join(" "));
  assert.deepEqual(args.slice(args.indexOf("--") + 1), [process.execPath, bin, "ship-unit", id]);
  assert.equal(f.store.getPin(f.pin.id).status, "working", "the pin waits for the unit");

  const out = await f.unitEnd();
  const merge = await git(f.origin, "rev-parse", "main");
  const pin = f.store.getPin(f.pin.id);
  assert.deepEqual([pin.status, pin.commit, pin.summary], ["done", merge, "The list has a third line costs $5 and 100%"], out);
  assert.deepEqual(f.store.listSteps(f.pin.id).map((step) => step.body.replace(/ \(\d+ s\)$/, "").replace(/[0-9a-f]{7}$/, "<sha>").split(":")[0]),
    [`Release queued (unit onspot-ship-${id}.service)`, "Gate passes", "Merged <sha>", "Live on staging v0.1.1", "Live check"]);
  assert.match(out, new RegExp(`^#${id} done · [0-9a-f]{7} · https://demo\\.koglabs\\.com$`, "m"));
  assert.equal(readFileSync(f.projLog, "utf8"), "release demo staging\n");
  assert.equal(existsSync(f.wt), false, "the worktree is gone");
  assert.equal(existsSync(join(f.lockDir, `ship-${id}.json`)), false, "the job file is gone");
});

test("pins ship through the CLI: a failed gate in the release unit leaves the pin working with the reason on it", { timeout: 90000 }, async (t) => {
  const f = await fixture(t);
  const id = String(f.pin.id);
  f.store.transition(f.pin.id, "start", { agent: "claude", kind: "agent", run: "triad:1" });
  writeFileSync(join(f.wt, "app.txt"), "one\n");
  const queued = await f.cli(["ship", id, "--dir", f.wt, "--summary", "Shorter list", "app.txt"]);
  assert.equal(queued.code, 0, queued.stdout + queued.stderr);
  await f.unitEnd();
  assert.equal(f.store.getPin(f.pin.id).status, "working");
  assert.equal(f.store.listSteps(f.pin.id).at(-1).body, "Release stopped at gate: release.test exited 1");
  const [reply] = f.store.listReplies(f.pin.id);
  assert.equal(reply.kind, "agent");
  assert.match(reply.body, new RegExp(`^Release stopped at gate: release\\.test exited 1\\. The pin stays open \\(unit onspot-ship-${id}\\.service; log: journalctl -u onspot-ship-${id}\\.service\\)\\.`));
  assert.equal(JSON.parse(readFileSync(f.stateFile, "utf8")).prs.length, 0, "no PR");
  assert.equal(readFileSync(f.projLog, "utf8"), "", "no release");
});

test("pins ship through the CLI: a release unit that gets SIGTERM writes the stop on the pin, frees the lane and removes its job file", { timeout: 90000 }, async (t) => {
  const f = await fixture(t, { gate: "sleep 30" });
  const id = String(f.pin.id);
  f.store.transition(f.pin.id, "start", { agent: "claude", kind: "agent", run: "triad:1" });
  writeFileSync(join(f.wt, "app.txt"), "one\ntwo\nthree\n");
  const queued = await f.cli(["ship", id, "--dir", f.wt, "--summary", "Third line", "app.txt"]);
  assert.equal(queued.code, 0, queued.stdout + queued.stderr);
  // The unit is in its gate (it holds the test lane), as when RuntimeMaxSec or systemctl stop ends it.
  const lock = join(f.lockDir, "gate-demo.lock");
  for (let waited = 0; !existsSync(lock) && waited < 30000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(existsSync(lock), "the gate runs");
  const began = Date.now();
  process.kill(f.unitPidNow(), "SIGTERM");
  await f.unitEnd();
  assert.ok(Date.now() - began < 20000, "the unit ends at once, not after its 30 s gate");
  assert.equal(f.store.getPin(f.pin.id).status, "working");
  const replies = f.store.listReplies(f.pin.id).map((reply) => reply.body);
  assert.deepEqual(replies, [`Release stopped: the release unit was stopped (SIGTERM). The pin stays open (unit onspot-ship-${id}.service; log: journalctl -u onspot-ship-${id}.service).`]);
  assert.equal(existsSync(join(f.lockDir, `ship-${id}.json`)), false, "the job file is gone");
  assert.equal(existsSync(lock), false, "the test lane is free");
  assert.equal(JSON.parse(readFileSync(f.stateFile, "utf8")).prs.length, 0, "no PR");

  // A pin that no runner run has (a manual `pins start`): the stop goes on the pin as a question, so it needs him.
  f.store.transition(f.pin.id, "reopen", { kind: "user", author: "test" });
  f.store.transition(f.pin.id, "start", { agent: "claude", kind: "agent" });
  assert.equal(f.store.getPin(f.pin.id).run ?? null, null);
  const again = await f.cli(["ship", id, "--dir", f.wt, "--summary", "Third line", "app.txt"]);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  for (let waited = 0; !existsSync(lock) && waited < 30000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(existsSync(lock), "the second gate runs");
  process.kill(f.unitPidNow(), "SIGTERM");
  await f.unitEnd();
  assert.equal(f.store.getPin(f.pin.id).status, "waiting", "Needs you");
  assert.equal(f.store.listReplies(f.pin.id).at(-1).body, replies[0]);
});
