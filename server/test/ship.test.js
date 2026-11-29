import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { QUEUED, UNIT_MAX_S, UNIT_WAIT_MS, run, ship, shipUnit, takeLane } from "../src/ship.js";

const NODE_DIR = dirname(process.execPath);

async function git(cwd, ...args) {
  const result = await run("git", ["-C", cwd, ...args]);
  assert.equal(result.code, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

const ok = (stdout) => ({ code: 0, stdout, stderr: "" });

// A bare origin, a main clone with the manifest, a worktree wt on pin12, and a clone that does the fake GitHub merges.
async function fixture(t, { manifest: edit } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pins-ship-"));
  const origin = join(root, "origin.git");
  const main = join(root, "main");
  const wt = join(root, "wt");
  const merger = join(root, "merger");
  const lockDir = join(root, "locks");
  const failFlag = join(root, "fail");
  const manifest = {
    key: "demo",
    repo: "jstadev/demo",
    release: { build: null, test: `test "\${PATH%%:*}" = ${NODE_DIR} || { echo "wrong PATH $PATH"; exit 9; }; if test -e ${failFlag}; then echo "check failed: app is broken"; exit 1; fi` },
    runtime: { node: NODE_DIR },
    channels: { staging: { domains: ["demo.koglabs.com"] } },
  };
  edit?.(manifest);
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, "init", "-q", "-b", "main", main);
  for (const repo of [main]) {
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.com");
  }
  mkdirSync(join(main, "deploy"));
  mkdirSync(join(main, "config"));
  writeFileSync(join(main, "deploy/project.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(main, "app.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(main, "other.txt"), "x\n");
  writeFileSync(join(main, "config/site.txt"), "y\n");
  await git(main, "add", ".");
  await git(main, "commit", "-q", "-m", "init");
  await git(main, "remote", "add", "origin", origin);
  await git(main, "push", "-q", "-u", "origin", "main");
  await git(main, "worktree", "add", "-q", "-b", "pin12", wt);
  await git(root, "clone", "-q", origin, merger);
  await git(merger, "config", "user.name", "GitHub");
  await git(merger, "config", "user.email", "gh@example.com");
  const start = await git(origin, "rev-parse", "main");

  // A runner run has the pin, as after `pins start` by the runner.
  const pin = { id: 12, status: "working", run: "triad:101", url: "https://demo.koglabs.com/", targets: [{ selector: "h1", label: "h1" }] };
  const pins = new Map([[12, pin]]);
  const calls = [];
  const prs = [];
  const gets = [];
  const posts = [];
  const lines = [];
  const state = { projFails: 0, projMs: 0, projRuns: [], version: 0, unit: "inactive", systemdRun: null, postFails: [], shot: { ok: true, text: 'found h1 "Demo" 200x40 · color rgb(255, 0, 0)' } };

  // GitHub merges one PR at a time; so does this fake (two release units can merge close together).
  let ghTurn = Promise.resolve();
  const fakeGh = (args) => (ghTurn = ghTurn.then(() => fakeGhNow(args), () => fakeGhNow(args)));
  async function fakeGhNow(args) {
    const flag = (name) => args[args.indexOf(name) + 1];
    const value = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
    const byNumber = () => prs.find((p) => p.number === Number(args[2]));
    if (args[1] === "list") {
      const pr = prs.filter((p) => p.head === flag("--head")).at(-1);
      return ok(JSON.stringify(pr ? [{ number: pr.number, state: pr.state, headRefOid: pr.headRefOid ?? null }] : []));
    }
    if (args[1] === "create") {
      const pr = { number: prs.length + 1, head: flag("--head"), base: flag("--base"), state: "OPEN", title: value("--title"), body: value("--body") };
      prs.push(pr);
      return ok(`https://github.com/jstadev/demo/pull/${pr.number}\n`);
    }
    if (args[1] === "merge") {
      const pr = byNumber();
      await git(merger, "fetch", "-q", "origin");
      await git(merger, "checkout", "-q", "-B", "main", "origin/main");
      pr.headRefOid = await git(merger, "rev-parse", `origin/${pr.head}`);
      await git(merger, "merge", "-q", "--squash", `origin/${pr.head}`);
      await git(merger, "commit", "-q", "-m", `${pr.title} (#${pr.number})`);
      await git(merger, "push", "-q", "origin", "main");
      await git(merger, "push", "-q", "origin", "--delete", pr.head);
      pr.mergeCommit = await git(merger, "rev-parse", "HEAD");
      pr.state = "MERGED";
      return ok("");
    }
    if (args[1] === "view") {
      const pr = byNumber();
      return ok(JSON.stringify({ state: pr.state, mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null }));
    }
    return { code: 1, stdout: "", stderr: `fake gh: unknown ${args.join(" ")}` };
  }

  async function fakeProj(args) {
    if (state.projFails > 0) {
      state.projFails--;
      return { code: 1, stdout: "", stderr: "proj: demo staging v0.1.1 failed: health 502 at http://127.0.0.1:1/" };
    }
    const began = Date.now();
    if (state.projMs) await delay(state.projMs);
    state.projRuns.push([began, Date.now()]);
    const sha = await git(origin, "rev-parse", "main");
    state.version++;
    return ok(`${args[1]}: staging runs v0.1.${state.version} (${sha.slice(0, 12)})\n`);
  }

  const exec = async (file, args, options) => {
    calls.push({ file, args });
    if (file === "gh") return fakeGh(args);
    if (file === "proj") return fakeProj(args);
    // The tests never reach the real systemd: a queued release is a recorded call here.
    if (file === "systemctl") return ok(`${state.unit}\n`);
    if (file === "systemd-run") return state.systemdRun ? state.systemdRun(args) : ok("");
    return run(file, args, options);
  };
  const pinOf = (path) => pins.get(Number(path.split("/")[2]));
  const api = {
    get: async (path) => { gets.push(path); const found = pinOf(path); return { pin: found ? { ...found } : null }; },
    post: async (path, body) => {
      // A queued failure (an error with status and retryAfter) is thrown before the write.
      if (state.postFails.length) throw state.postFails.shift();
      posts.push({ path, body });
      if (path.endsWith("/resolve")) pinOf(path).status = "done";
      return {};
    },
  };

  const base = { api, exec, lockDir, out: (line) => lines.push(line), snapAfter: async () => state.shot, sleep: async () => {} };
  const go = (input = {}, deps = {}) => ship({ id: "12", dir: wt, summary: "Make the title red", paths: ["app.txt"], ...input }, { ...base, ...deps });
  // The release unit of a pin, after a queue call wrote its job file.
  const unit = (id = "12", deps = {}) => shipUnit(id, { ...base, ...deps });
  const write = (file, text) => writeFileSync(join(wt, file), text);
  const projCalls = () => calls.filter((c) => c.file === "proj");
  const gitCalls = (sub) => calls.filter((c) => c.file === "git" && c.args.includes(sub));
  const originFile = (file) => git(origin, "show", `main:${file}`);
  const resolved = () => posts.filter((p) => p.path === "/pins/12/resolve");
  const replies = () => posts.filter((p) => p.path === "/pins/12/replies").map((p) => p.body.body);
  const asks = () => posts.filter((p) => p.path === "/pins/12/ask").map((p) => p.body.question);
  const steps = () => posts.filter((p) => p.path === "/pins/12/progress").map((p) => p.body.text);
  const text = () => lines.join("\n");

  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const call of projCalls()) assert.ok(!call.args.includes("prod"), `proj called with prod: ${call.args.join(" ")}`);
  });
  return { root, origin, main, wt, merger, lockDir, failFlag, start, pin, pins, calls, prs, gets, posts, lines, state, go, unit, write, projCalls, gitCalls, originFile, resolved, replies, asks, steps, text };
}

// Each expected start appears in this order in the lines.
function inOrder(lines, starts) {
  let at = 0;
  for (const start of starts) {
    const found = lines.findIndex((line, i) => i >= at && line.startsWith(start));
    assert.ok(found >= 0, `missing "${start}" after line ${at} in:\n${lines.join("\n")}`);
    at = found + 1;
  }
}

test("(a) happy path: commit, gate, merge, staging, check, close and clean up", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go(), 0, f.text());
  const [pr] = f.prs;
  assert.deepEqual(f.resolved().map((p) => p.body), [{ summary: "Make the title red", commit: pr.mergeCommit }]);
  inOrder(f.lines, ["Branch pin12, paths: 1", "Pin #12 is working", "Project demo (jstadev/demo), staging demo.koglabs.com", "Commit ",
    "No open PR yet", "Base is origin/main", "Gate passes (", `Merged ${pr.mergeCommit.slice(0, 7)}`, "Live on staging v0.1.1",
    'found h1 "Demo"', `#12 done · ${pr.mergeCommit.slice(0, 7)} · https://demo.koglabs.com`]);
  assert.ok(!f.lines.some((line) => line.startsWith("Note:")), f.text());
  assert.equal(await f.originFile("app.txt"), "one\nTWO\nthree");
  assert.equal(await git(f.origin, "rev-parse", "main"), pr.mergeCommit);
  assert.deepEqual({ title: pr.title, body: pr.body, base: pr.base }, { title: "Pin #12: Make the title red", body: "OnSpot pin #12.\n\nMake the title red", base: "main" });
  assert.equal(existsSync(f.wt), false);
  assert.equal(await git(f.main, "branch", "--list", "pin12"), "");
  assert.deepEqual(readdirSync(f.lockDir), [], "no lock and no marker is left");
  assert.deepEqual(f.posts.filter((p) => p.path.endsWith("/progress")).map((p) => p.body.text.split(" (")[0]),
    ["Gate passes", `Merged ${pr.mergeCommit.slice(0, 7)}`, "Live on staging v0.1.1", 'Live check: found h1 "Demo" 200x40 · color rgb(255, 0, 0)']);
  assert.deepEqual(f.replies(), [], "a blocking ship writes no reply");
  const push = f.gitCalls("push")[0].args;
  assert.deepEqual(push.slice(2, 6), ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"]);
  assert.deepEqual(f.projCalls().map((c) => c.args), [["release", "demo", "staging"]]);
});

test("(a2) a revert that deletes a file and its folder ships: git revert stages the deletion, ship commits it", async (t) => {
  const f = await fixture(t);
  // An earlier pin added a file in a new folder and changed app.txt; it is on main.
  mkdirSync(join(f.main, "parts"));
  writeFileSync(join(f.main, "parts/badge.txt"), "badge\n");
  writeFileSync(join(f.main, "app.txt"), "one\nTWO\nthree\n");
  await git(f.main, "add", ".");
  await git(f.main, "commit", "-q", "-m", "Pin #11: badge");
  const fix = await git(f.main, "rev-parse", "HEAD");
  await git(f.main, "push", "-q", "origin", "main");
  await git(f.wt, "fetch", "-q", "origin");
  await git(f.wt, "reset", "-q", "--hard", "origin/main");
  await git(f.wt, "revert", "--no-commit", fix);
  assert.equal(existsSync(join(f.wt, "parts")), false, "the folder is gone with its only file");
  assert.equal(await f.go({ summary: "Back to the page before pin #11", message: "Revert pin #12: badge", paths: ["app.txt", "parts/badge.txt"] }), 0, f.text());
  const [pr] = f.prs;
  assert.equal(pr.title, "Revert pin #12: badge");
  assert.equal(await f.originFile("app.txt"), "one\ntwo\nthree");
  assert.notEqual((await run("git", ["-C", f.origin, "cat-file", "-e", "main:parts/badge.txt"])).code, 0, "the file is gone on main");
  assert.deepEqual(f.resolved().map((p) => p.body), [{ summary: "Back to the page before pin #11", commit: pr.mergeCommit }]);
});

test("(a3) a path that is in no worktree, no index and no commit stops the commit step with the git error", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({ paths: ["app.txt", "missing.txt"] }), 1);
  assert.match(f.text(), /ship stopped at commit: git commit exited/);
  assert.equal(f.prs.length, 0);
});

test("(b) a failing release.test stops at the gate: nothing pushed, no release, no resolve", async (t) => {
  const f = await fixture(t);
  writeFileSync(f.failFlag, "");
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go(), 1);
  inOrder(f.lines, ["ship stopped at gate: release.test exited 1", "check failed: app is broken", "Fix it and run the same command again."]);
  assert.equal(f.lines.at(-1), "Fix it and run the same command again.");
  assert.equal((await run("git", ["-C", f.origin, "rev-parse", "--verify", "-q", "refs/heads/pin12"])).code, 1);
  assert.equal(await git(f.origin, "rev-parse", "main"), f.start);
  assert.equal(f.gitCalls("push").length, 0);
  assert.equal(f.projCalls().length, 0);
  assert.equal(f.resolved().length, 0);
  assert.deepEqual(readdirSync(f.lockDir), [], "the gate lock is removed after a failure");
});

test("(c) the same command after the fix passes with one commit and one PR", async (t) => {
  const f = await fixture(t);
  writeFileSync(f.failFlag, "");
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go(), 1);
  rmSync(f.failFlag);
  f.lines.length = 0;
  assert.equal(await f.go(), 0, f.text());
  assert.ok(f.lines.some((line) => line.startsWith("No new changes, HEAD ")), f.text());
  assert.equal(f.gitCalls("commit").length, 1);
  assert.equal(f.prs.length, 1);
  assert.equal(await git(f.origin, "rev-list", "--count", `${f.start}..main`), "1");
  assert.equal(f.resolved().length, 1);
});

test("(d) a changed tracked file that is not in the list stops at the commit step", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  f.write("other.txt", "changed\n");
  assert.equal(await f.go(), 1);
  inOrder(f.lines, ["ship stopped at commit: changed but not in the commit: add them to the command or restore them", " M other.txt"]);
  assert.equal(f.gitCalls("push").length, 0);
  assert.equal(f.calls.filter((c) => c.file === "gh").length, 0);
});

test("(e) refused paths and a main checkout stop at validate before any git write or API call", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  // A folder link that leaves the worktree, and one that stays inside it.
  mkdirSync(join(f.root, "outside"));
  writeFileSync(join(f.root, "outside/passwd"), "x\n");
  symlinkSync(join(f.root, "outside"), join(f.wt, "link"));
  symlinkSync("config", join(f.wt, "alias"));
  const refused = [".env", "deploy/.env.local", "a/.git/x", "../x", "x/../../y", ".github/workflows/ci.yml", "infra/x", "keys/server.pem",
    "id.key", "src/secrets.js", "config", "/etc/passwd", "",
    "./.env", "a/./../.ENV", ".GitHub/workflows/ci.yml", ".github/WORKFLOWS/ci.yml", "./.github//workflows/ci.yml", "INFRA/x.tf", "Infra/x.tf",
    "a/.GIT/config", "keys/SERVER.PEM", "src/My_Secrets.js", "link/passwd", "link/new.txt", "alias/site.txt"];
  for (const path of refused) {
    f.lines.length = 0;
    assert.equal(await f.go({ paths: ["app.txt", path] }), 1, path);
    assert.match(f.lines[0], /^ship stopped at validate: /, path);
  }
  for (const input of [{ paths: [] }, { paths: Array(51).fill("app.txt") }, { id: "0" }, { summary: " " }, { dir: "wt" }, { dir: f.main }]) {
    f.lines.length = 0;
    assert.equal(await f.go(input), 1, JSON.stringify(input).slice(0, 80));
    assert.match(f.lines[0], /^ship stopped at validate: /);
  }
  assert.match(f.text(), /ship needs a pin branch, not main/);
  assert.equal(f.gets.length, 0);
  assert.equal(f.calls.filter((c) => c.args.includes("add") || c.args.includes("commit")).length, 0);
  assert.equal(await git(f.wt, "status", "--porcelain", "--untracked-files=no"), "M app.txt");
});

test("(f) a pin that is not working stops before any git change", async (t) => {
  const f = await fixture(t);
  f.pin.status = "done";
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go(), 1);
  assert.equal(f.lines[1], "ship stopped at pin: pin #12 is done");
  assert.equal(await git(f.wt, "status", "--porcelain"), "M app.txt");
  assert.equal(await git(f.wt, "rev-parse", "HEAD"), f.start);
  assert.equal(f.calls.filter((c) => c.args.includes("add") || c.file !== "git").length, 0);
});

test("(g) a failed element check exits 4 after the release; a fix and the same command then ship a second PR", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  f.state.shot = { ok: false, text: 'found h1 "Demo" 200x40 · color rgb(0, 0, 0)' };
  assert.equal(await f.go(), 4, f.text());
  const merged = f.prs[0].mergeCommit;
  assert.equal(f.lines.at(-1), `The pinned element did not change as the pin asks. Look at the live page. Then fix the change and run ship again, or close with: pins done 12 --summary "..." --commit ${merged}`);
  assert.equal(f.projCalls().length, 1);
  assert.equal(f.resolved().length, 0);
  assert.equal(f.pin.status, "working");
  assert.ok(existsSync(f.wt));

  f.write("app.txt", "one\nRED\nthree\n");
  f.state.shot = { ok: null, text: "element not found, viewport saved" };
  f.lines.length = 0;
  assert.equal(await f.go(), 0, f.text());
  assert.equal(f.prs.length, 2);
  assert.equal(await f.originFile("app.txt"), "one\nRED\nthree");
  assert.deepEqual(f.resolved().map((p) => p.body.commit), [f.prs[1].mergeCommit]);
});

test("(g2) a throwing after shot counts as no verdict and the pin closes", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { snapAfter: async () => { throw new Error("browser died"); } }), 0, f.text());
  assert.ok(f.lines.includes("after shot failed: browser died"));
  assert.equal(f.resolved().length, 1);
});

test("(h) a live lock makes ship wait and return 3; a lock of a dead process is taken over", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  mkdirSync(f.lockDir, { mode: 0o700 });
  const lock = join(f.lockDir, "gate-demo.lock");
  const live = JSON.stringify({ pid: process.pid, pin: 7, at: new Date().toISOString() });
  writeFileSync(lock, live);
  let sleeps = 0;
  assert.equal(await f.go({}, { waitMs: 4000, sleep: async (ms) => { assert.equal(ms, 2000); sleeps++; } }), 3);
  assert.equal(sleeps, 2);
  assert.equal(f.lines.filter((line) => line === "Waiting for the test lane (pin #7 holds it)").length, 1);
  assert.equal(f.lines.at(-1), "The lane is busy. Run the same command again.");
  assert.equal(readFileSync(lock, "utf8"), live, "the lock of a live process stays");
  assert.equal(f.gitCalls("push").length, 0);

  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(lock, JSON.stringify({ pid: dead, pin: 7, at: new Date().toISOString() }));
  f.lines.length = 0;
  assert.equal(await f.go({}, { waitMs: 0 }), 0, f.text());
  assert.equal(existsSync(lock), false);
});

test("(i) a manifest without staging stops with the ship by hand text", async (t) => {
  const f = await fixture(t, { manifest: (m) => { m.channels.staging = null; } });
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go(), 1);
  assert.equal(f.lines[2], "ship stopped at manifest: this project has no staging manifest: ship by hand");
  assert.equal(f.calls.filter((c) => c.args.includes("add")).length, 0);
});

test("(j) main moved: a clean rebase ships; a conflict stops and leaves no rebase behind", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.merger, "other.txt"), "from main\n");
  await git(f.merger, "commit", "-q", "-am", "other change");
  await git(f.merger, "push", "-q", "origin", "main");
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go(), 0, f.text());
  assert.ok(f.lines.some((line) => line.startsWith("Rebased on origin/main: ")), f.text());
  assert.equal(await f.originFile("other.txt"), "from main");
  assert.equal(await f.originFile("app.txt"), "one\nTWO\nthree");

  const g = await fixture(t);
  writeFileSync(join(g.merger, "app.txt"), "one\nMAIN\nthree\n");
  await git(g.merger, "commit", "-q", "-am", "same line");
  await git(g.merger, "push", "-q", "origin", "main");
  g.write("app.txt", "one\nPIN\nthree\n");
  assert.equal(await g.go(), 1);
  assert.ok(g.lines.includes("ship stopped at base: main changed the same lines"), g.text());
  for (const name of ["rebase-merge", "rebase-apply"]) assert.equal(existsSync(await git(g.wt, "rev-parse", "--path-format=absolute", "--git-path", name)), false);
  assert.equal(await git(g.wt, "rev-parse", "--abbrev-ref", "HEAD"), "pin12");
  assert.equal(await git(g.wt, "status", "--porcelain", "--untracked-files=no"), "");
  assert.equal(g.gitCalls("push").length, 0);
});

test("(k) a PR that is already merged resumes at the release", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  f.state.projFails = 1;
  assert.equal(await f.go(), 1);
  inOrder(f.lines, ["Merged ", "ship stopped at release: proj release exited 1", "proj: demo staging v0.1.1 failed"]);
  f.lines.length = 0;
  assert.equal(await f.go(), 0, f.text());
  inOrder(f.lines, ["PR #1 is merged already", "Live on staging v0.1.1", "#12 done"]);
  assert.equal(f.gitCalls("push").length, 1);
  assert.equal(f.gitCalls("fetch").length, 1);
  assert.equal(f.prs.length, 1);
  assert.equal(f.projCalls().length, 2);
  assert.deepEqual(f.resolved().map((p) => p.body.commit), [f.prs[0].mergeCommit]);
});

test("run: a non-zero exit, a timeout and a missing program resolve with a code", async () => {
  assert.deepEqual(await run("bash", ["-c", "echo hi; exit 3"]), { code: 3, stdout: "hi\n", stderr: "" });
  const started = Date.now();
  const slow = await run("bash", ["-c", "sleep 30 & sleep 30; wait"], { timeoutMs: 200 });
  assert.notEqual(slow.code, 0);
  assert.match(slow.stderr, /timed out after 0 s/);
  assert.ok(Date.now() - started < 5000, "the timeout also stops the children");
  const missing = await run("/nonexistent/prog", []);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /ENOENT/);
});

const laneWorker = fileURLToPath(new URL("./lane-worker.js", import.meta.url));

// Six processes fight for one lane for two seconds and leave it in the given ways.
async function contend(t, modes) {
  const dir = mkdtempSync(join(tmpdir(), "pins-lane-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const results = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [laneWorker, dir, String(dead), "2000", modes], { stdio: ["ignore", "pipe", "inherit"] });
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { text += chunk; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(JSON.parse(text)) : reject(new Error(`lane worker exited ${code}`)));
  })));
  const total = (key) => results.reduce((sum, result) => sum + result[key], 0);
  assert.ok(total("holds") >= 50, `only ${total("holds")} holds ran`);
  assert.equal(total("violations"), 0, `${total("violations")} of ${total("holds")} holds had a second process in the lane`);
}

test("(l) holders that die while others wait: never two processes in one lane", { timeout: 60000 }, (t) => contend(t, "die"));

test("(l2) holders that release, release an old lock, die, or die inside the guard: never two processes in one lane", { timeout: 60000 }, (t) => contend(t, "release,old,die,guard"));

test("(m) takeLane: wx create, release only its own lock, wait behind a live holder and behind a takeover guard", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pins-lane-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "gate-demo.lock");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  // The guard file of another process that lives (the test runner), and the one of a process that is gone.
  const guard = `${file}.takeover.${process.ppid}`;
  const deadGuard = `${file}.takeover.${dead}`;
  const stale = JSON.stringify({ pid: dead, pin: 7, at: "then" });
  const sleeps = [];
  const options = (waitMs) => ({ waitMs, sleep: async (ms) => { sleeps.push(ms); } });

  // A free lane: the file holds the given text; release removes it.
  const release = await takeLane(file, "mine", options(0));
  assert.equal(readFileSync(file, "utf8"), "mine");
  // A second caller waits and gives up; it names the pin of the holder one time.
  const told = [];
  writeFileSync(file, JSON.stringify({ pid: process.pid, pin: 9, at: "now" }));
  await assert.rejects(takeLane(file, "other", { ...options(4000), onWait: (pin) => told.push(pin) }), /busy/);
  assert.deepEqual([told, sleeps], [[9], [2000, 2000]]);
  // The lock changed hands: the first holder's release leaves the other lock alone.
  release();
  assert.equal(existsSync(file), true);

  // A stale lock is taken over, and the guard is gone after it.
  writeFileSync(file, stale);
  (await takeLane(file, "next", options(0)))();
  assert.deepEqual(readdirSync(dir), []);

  // Another process is inside the takeover guard: this caller removes nothing and waits.
  writeFileSync(file, stale);
  writeFileSync(guard, String(process.ppid));
  sleeps.length = 0;
  await assert.rejects(takeLane(file, "next", options(4000)), /busy/);
  assert.deepEqual(sleeps, [2000, 2000]);
  assert.equal(readFileSync(file, "utf8"), stale, "only the guard holder removes a stale lock");
  // A guard older than one minute was left behind: it goes, and the stale lock goes in the same step.
  const old = new Date(Date.now() - 61000);
  utimesSync(guard, old, old);
  (await takeLane(file, "next", options(0)))();
  assert.deepEqual(readdirSync(dir), []);
  // The guard of a process that is gone does not wait for the minute. A file with another name is not a guard.
  writeFileSync(file, stale);
  writeFileSync(deadGuard, String(dead));
  writeFileSync(`${file}.takeover`, "1");
  (await takeLane(file, "next", options(0)))();
  assert.deepEqual(readdirSync(dir), ["gate-demo.lock.takeover"]);
});

test("(n) release takes the takeover guard: it waits while the guard is busy and gives up after 5 s", { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pins-lane-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "gate-demo.lock");
  const guard = `${file}.takeover.${process.pid}`;
  // A child takes the lane and releases it when it gets a line on stdin.
  const code = `import { takeLane } from ${JSON.stringify(new URL("../src/ship.js", import.meta.url).href)};
    const release = await takeLane(${JSON.stringify(file)}, JSON.stringify({ pid: process.pid, pin: 1, at: "now" }), { waitMs: 0, sleep: async () => {} });
    console.log("held");
    process.stdin.once("data", () => { release(); console.log("released"); process.exit(0); });`;
  const start = async () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["pipe", "pipe", "inherit"] });
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    const said = async (word, ms) => {
      for (let waited = 0; !out.includes(word) && waited < ms; waited += 10) await delay(10);
      return out.includes(word);
    };
    assert.ok(await said("held", 10000));
    return { child, said, closed: once(child, "close") };
  };
  // This process lives, so its guard file is not one that was left behind.
  const hold = () => writeFileSync(guard, String(process.pid), { flag: "wx" });

  const first = await start();
  const lock = readFileSync(file, "utf8");
  hold();
  first.child.stdin.write("go\n");
  assert.equal(await first.said("released", 500), false, "the release waits for the guard");
  assert.equal(readFileSync(file, "utf8"), lock, "the lock stays while the guard is busy");
  rmSync(guard);
  assert.ok(await first.said("released", 10000));
  await first.closed;
  assert.deepEqual(readdirSync(dir), []);

  // The guard stays busy: the release gives up and the lock stays. It is stale when its process is gone.
  const second = await start();
  hold();
  const began = Date.now();
  second.child.stdin.write("go\n");
  await second.closed;
  assert.ok(Date.now() - began >= 4900, `the release gave up after ${Date.now() - began} ms`);
  assert.deepEqual(readdirSync(dir).sort(), ["gate-demo.lock", `gate-demo.lock.takeover.${process.pid}`]);
  rmSync(guard);
  (await takeLane(file, "next", { waitMs: 0, sleep: async () => {} }))();
  assert.deepEqual(readdirSync(dir), []);
});

test("(o) a lock that names no process is taken over after one minute, not after thirty", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pins-lane-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "gate-demo.lock");
  const options = { waitMs: 0, sleep: async () => {} };
  const age = (ms) => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
  // Empty: the maker died between create and write, or the disk was full.
  for (const text of ["", "{", '{"pin":7}', '{"pid":"12"}', "null"]) {
    writeFileSync(file, text);
    // A fresh one can belong to a process that is between create and write.
    await assert.rejects(takeLane(file, "next", options), /busy/, `fresh ${JSON.stringify(text)}`);
    age(50000);
    await assert.rejects(takeLane(file, "next", options), /busy/, `50 s ${JSON.stringify(text)}`);
    age(61000);
    (await takeLane(file, "next", options))();
    assert.deepEqual(readdirSync(dir), [], JSON.stringify(text));
  }
  // A lock that names a live process keeps the 30 minutes.
  writeFileSync(file, JSON.stringify({ pid: process.pid, pin: 7, at: "then" }));
  age(29 * 60000);
  await assert.rejects(takeLane(file, "next", options), /busy/);
  age(31 * 60000);
  (await takeLane(file, "next", options))();
  assert.deepEqual(readdirSync(dir), []);
});

// The queue (the default of `pins ship`) and the release unit (`pins ship-unit`).
const QUEUE = { node: "/opt/node/bin/node", cli: "/srv/pins/server/bin/pins.js" };
const UNIT = "onspot-ship-12.service";
const job = (f, id = 12) => join(f.lockDir, `ship-${id}.json`);
const unitRuns = (f) => f.calls.filter((c) => c.file === "systemd-run");

test("(p) queue: commit, check the base, write the job, start the release unit, print queued; no gate, push, release or close", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  inOrder(f.lines, ["Branch pin12, paths: 1", "Pin #12 is working", "Project demo", "Commit ", "No open PR yet", "Base is origin/main",
    `Queued in unit ${UNIT}: gate, merge, release to staging, check and close. The result comes on the pin. Log: journalctl -u ${UNIT}`]);
  assert.equal(f.lines.at(-1), QUEUED);
  assert.equal(await git(f.wt, "status", "--porcelain", "--untracked-files=no"), "", "the change is in a commit");
  const [call] = unitRuns(f);
  const args = call.args;
  assert.deepEqual(args.slice(0, 6), [`--unit=${UNIT}`, "--collect", "--quiet", "--description=OnSpot release of pin #12", `--property=RuntimeMaxSec=${UNIT_MAX_S}`, "--working-directory=/tmp"]);
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", QUEUE.node, QUEUE.cli, "ship-unit", "12"]);
  assert.ok(args.includes(`--setenv=PINS_LOCK_DIR=${f.lockDir}`) && args.some((a) => a.startsWith("--setenv=PATH=")) && args.some((a) => a.startsWith("--setenv=PINS_AGENT=")));
  assert.ok(!args.some((a) => a.includes("Make the title red")), "no session text on the command line");
  assert.deepEqual(JSON.parse(readFileSync(job(f), "utf8")), { dir: f.wt, summary: "Make the title red", paths: ["app.txt"], run: "triad:101" });
  assert.equal(statSync(job(f)).mode & 0o777, 0o600);
  assert.deepEqual(f.steps(), [`Release queued (unit ${UNIT})`]);
  assert.equal(f.calls.filter((c) => c.file === "bash").length, 0, "no gate");
  assert.deepEqual([f.gitCalls("push").length, f.projCalls().length, f.resolved().length, f.prs.length], [0, 0, 0, 0]);

  // The unit runs: the same call again changes nothing and starts no second unit.
  f.state.unit = "active";
  f.lines.length = 0;
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  assert.deepEqual(f.lines.slice(-2), [`The release of pin #12 is queued already (unit ${UNIT}). Its result comes on the pin.`, QUEUED]);
  // A new change, a call of another run, and --wait stop with exit 1 and no queued line: no work is left behind it.
  const busy = "ship stopped at queue: a release of pin #12 runs; wait for its result";
  f.write("app.txt", "one\nLATER\nthree\n");
  for (const [label, deps] of [["new change", { queue: QUEUE }], ["--wait", {}]]) {
    f.lines.length = 0;
    assert.equal(await f.go({}, deps), 1, label);
    assert.deepEqual(f.lines, ["Branch pin12, paths: 1", "Pin #12 is working", "Project demo (jstadev/demo), staging demo.koglabs.com", busy], label);
  }
  await git(f.wt, "checkout", "--", "app.txt");
  f.pin.run = "triad:102";
  f.lines.length = 0;
  assert.equal(await f.go({}, { queue: QUEUE }), 1, "another run");
  assert.equal(f.lines.at(-1), busy);
  f.pin.run = "triad:101";
  assert.equal(unitRuns(f).length, 1);
  assert.equal(f.gitCalls("commit").length, 1);
  assert.equal(f.calls.filter((c) => c.file === "bash").length, 0, "--wait ran no gate");

  // systemd refuses the unit: the call stops and leaves no job.
  f.state.unit = "inactive";
  f.state.systemdRun = () => ({ code: 1, stdout: "", stderr: "Failed to start transient service unit: Unit onspot-ship-12.service already exists." });
  f.lines.length = 0;
  assert.equal(await f.go({ paths: ["app.txt"] }, { queue: QUEUE }), 1);
  inOrder(f.lines, ["ship stopped at queue: systemd-run exited 1", "Failed to start transient service unit"]);
  assert.equal(existsSync(job(f)), false);
});

test("(q) the release unit ships the queued pin: gate, merge, staging, the live check on the pin, close; the job file goes", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  f.lines.length = 0;
  f.state.shot = { ok: true, text: '#12 after: found h1 "Demo" · check: changed text', check: "check: changed text" };
  assert.equal(await f.unit(), 0, f.text());
  const [pr] = f.prs;
  assert.deepEqual(f.resolved().map((p) => p.body), [{ summary: "Make the title red", commit: pr.mergeCommit }]);
  assert.deepEqual(f.steps().map((s) => s.split(" (")[0]), ["Release queued", "Gate passes", `Merged ${pr.mergeCommit.slice(0, 7)}`, "Live on staging v0.1.1", "Live check: changed text"]);
  assert.deepEqual(f.replies(), []);
  assert.equal(existsSync(job(f)), false);
  assert.equal(existsSync(f.wt), false);
  assert.deepEqual(readdirSync(f.lockDir), []);
});

test("(r) a failed gate in the release unit: the reason and the end of the output on the pin, the pin stays working, nothing ships", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  writeFileSync(f.failFlag, "");
  assert.equal(await f.unit(), 1, f.text());
  assert.equal(f.steps().at(-1), "Release stopped at gate: release.test exited 1");
  const [reply] = f.replies();
  assert.match(reply, new RegExp(`^Release stopped at gate: release\\.test exited 1\\. The pin stays open \\(unit ${UNIT}; log: journalctl -u ${UNIT}\\)\\.\\n`));
  assert.match(reply, /check failed: app is broken/);
  assert.equal(f.pin.status, "working");
  assert.equal(f.posts.filter((p) => /\/(ask|reopen|resolve)$/.test(p.path)).length, 0, "the runner decides the next step");
  assert.deepEqual([f.gitCalls("push").length, f.projCalls().length], [0, 0]);
  assert.equal(existsSync(job(f)), false);
  // A job file that is gone stops at validate, and that stop is on the pin too.
  assert.equal(await f.unit(), 1);
  assert.match(f.replies().at(-1), /^Release stopped at validate: the summary must have 1 to 4000 characters\. The pin stays open/);
});

test("(s) two release units of one project run one after the other: one gate and one release at a time", { timeout: 60000 }, async (t) => {
  const log = join(tmpdir(), `pins-gates-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(log, { force: true }));
  // The first gate is long, so the second unit meets it in the test lane; the first release is slow, so it meets that too.
  const f = await fixture(t, { manifest: (m) => { m.release.test = `w=$(basename $PWD); echo "s $w" >> ${log}; if [ $w = wt ]; then sleep 3; else sleep 0.3; fi; echo "e $w" >> ${log}`; } });
  const wt2 = join(f.root, "wt2");
  await git(f.main, "worktree", "add", "-q", "-b", "pin13", wt2);
  f.pins.set(13, { ...f.pin, id: 13 });
  f.state.projMs = 2500;
  f.write("app.txt", "one\nTWO\nthree\n");
  writeFileSync(join(wt2, "other.txt"), "thirteen\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  assert.equal(await f.go({ id: "13", dir: wt2, summary: "Other line", paths: ["other.txt"] }, { queue: QUEUE }), 0, f.text());
  const sleep = () => delay(10);
  const first = f.unit("12", { sleep });
  // The second unit starts while the first holds the test lane.
  while (!existsSync(join(f.lockDir, "gate-demo.lock"))) await delay(5);
  const second = f.unit("13", { sleep });
  assert.deepEqual(await Promise.all([first, second]), [0, 0], f.text());
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["s wt", "e wt", "s wt2", "e wt2"], "the gates never overlap");
  const [a, b] = f.state.projRuns;
  assert.ok(a[1] <= b[0], "the releases never overlap");
  for (const lane of ["test", "release"]) assert.ok(f.lines.includes(`Waiting for the ${lane} lane (pin #12 holds it)`), f.text());
  assert.deepEqual([f.pins.get(12).status, f.pins.get(13).status], ["done", "done"]);
  assert.equal(await f.originFile("app.txt"), "one\nTWO\nthree");
  assert.equal(await f.originFile("other.txt"), "thirteen");
});

test("(t) the release unit waits at most 60 minutes for a lane, then writes the stop on the pin; a session call waits 4 minutes", async (t) => {
  assert.equal(UNIT_WAIT_MS, 60 * 60_000);
  assert.ok(UNIT_MAX_S * 1000 > 3 * UNIT_WAIT_MS + 3 * 30 * 60_000, "systemd stops the unit only after every limit in the code (a busy lane gets one more wait)");
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  const lock = join(f.lockDir, "gate-demo.lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, pin: 7, at: new Date().toISOString() }));
  let sleeps = 0;
  assert.equal(await f.unit("12", { sleep: async () => { sleeps++; } }), 3, f.text());
  assert.equal(sleeps, 2 * UNIT_WAIT_MS / 2000, "the unit polls the lane for 60 minutes, two times");
  assert.deepEqual(f.steps().slice(-2), ["The test lane stayed busy for 60 min: the release waits one more time", "Release stopped: the test lane stayed busy for 60 min (pin #7 holds it)"]);
  assert.equal(f.replies().length, 1, "one stop after the second wait");
  assert.match(f.replies()[0], /^Release stopped: the test lane stayed busy for 60 min \(pin #7 holds it\)\. The pin stays open/);
  assert.equal(f.pin.status, "working");
  assert.equal(f.gitCalls("push").length, 0);
  // A blocking call keeps its 4 minutes and exit code 3, and writes nothing on the pin.
  sleeps = 0;
  f.posts.length = 0;
  assert.equal(await f.go({}, { sleep: async () => { sleeps++; } }), 3);
  assert.equal(sleeps, 240000 / 2000);
  assert.deepEqual(f.replies(), []);
});

test("(u) the release unit: a negative element check leaves the pin working with the verdict and the next step on it", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  f.state.shot = { ok: false, text: '#12 after: found h1 "Demo" · check: the text did not change', check: "check: the text did not change" };
  assert.equal(await f.unit(), 4, f.text());
  const merged = f.prs[0].mergeCommit;
  assert.deepEqual(f.steps().slice(-2), ["Live check: the text did not change", `Live on staging (${merged.slice(0, 7)}), but the pinned element did not change as the pin asks`]);
  const [reply] = f.replies();
  assert.match(reply, /check: the text did not change/);
  assert.ok(reply.endsWith(`or close with: pins done 12 --summary "..." --commit ${merged}`), reply);
  assert.equal(f.resolved().length, 0);
  assert.equal(f.pin.status, "working");
});

test("(v) a pin that closes while its gate runs ships nothing, and no stop goes on it", async (t) => {
  const flag = join(tmpdir(), `pins-dismissed-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(flag, { force: true }));
  const f = await fixture(t, { manifest: (m) => { m.release.test = `touch ${flag}`; } });
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  const get = f.pins.get(12);
  Object.defineProperty(get, "status", { get: () => (existsSync(flag) ? "dismissed" : "working"), set() {} });
  assert.equal(await f.unit(), 1);
  assert.ok(f.lines.includes("ship stopped at pin: pin #12 is dismissed"), f.text());
  assert.deepEqual([f.gitCalls("push").length, f.prs.length, f.projCalls().length, f.replies().length], [0, 0, 0, 0]);
});

test("(w) a commit on the branch while the gate runs stops before the push: an untested commit never ships", async (t) => {
  const f = await fixture(t, { manifest: (m) => { m.release.test = "git -c user.name=x -c user.email=x@example.com commit -q --allow-empty -m later"; } });
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go(), 1);
  assert.ok(f.lines.includes("ship stopped at gate: the branch got a new commit while the gate ran: run ship again"), f.text());
  assert.equal(f.gitCalls("push").length, 0);
});

test("(x) a lane holder keeps its lock fresh, so a gate that runs longer than 30 minutes keeps its lane", async (t) => {
  // The gate makes its own lock 31 minutes old, waits, and passes only when the lock is fresh again (cwd wt, locks ../locks).
  const gate = (m) => { m.release.test = 'L=../locks/gate-demo.lock; touch -d "31 minutes ago" $L; sleep 0.5; test -n "$(find $L -mmin -1)"'; };
  const f = await fixture(t, { manifest: gate });
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { refreshMs: 50 }), 0, f.text());
  // Without a refresh in that time the lock stays old, and the same gate fails.
  const g = await fixture(t, { manifest: gate });
  g.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await g.go({}, { refreshMs: 60_000 }), 1);
  assert.ok(g.lines.includes("ship stopped at gate: release.test exited 1"), g.text());
});

// Review 2026-11-29 (RV3). Items 1 to 3 are the reviewer's probes.
test("(y) item 1: a Reopen and a new run while the gate runs: the unit merges nothing, closes nothing and keeps the worktree", async (t) => {
  const flag = join(tmpdir(), `pins-newrun-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(flag, { force: true }));
  const f = await fixture(t, { manifest: (m) => { m.release.test = `touch ${flag}`; } });
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  // He presses Reopen while the gate runs, and the runner starts session triad:102, which claims the pin.
  Object.defineProperty(f.pins.get(12), "run", { get: () => (existsSync(flag) ? "triad:102" : "triad:101"), set() {} });
  assert.equal(await f.unit(), 1, f.text());
  assert.ok(f.lines.includes("ship stopped at pin: pin #12 is in triad:102 now, not in triad:101 that queued this release"), f.text());
  assert.deepEqual([f.gitCalls("push").length, f.prs.length, f.projCalls().length, f.resolved().length], [0, 0, 0, 0]);
  assert.equal(existsSync(f.wt), true, "the new session's worktree stays");
  assert.match(f.replies()[0], /^Release stopped at pin: pin #12 is in triad:102 now/);
  assert.deepEqual(f.asks(), [], "the new run has the pin: no question");

  // The run changes during the release: the pin stays open and the worktree stays.
  const g = await fixture(t);
  g.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await g.go({}, { queue: QUEUE }), 0, g.text());
  assert.equal(await g.unit("12", { snapAfter: async () => { g.pin.run = "triad:102"; return g.state.shot; } }), 1, g.text());
  assert.deepEqual([g.prs.length, g.projCalls().length, g.resolved().length], [1, 1, 0]);
  assert.equal(existsSync(g.wt), true);
  assert.ok(g.lines.includes("ship stopped at pin: pin #12 is in triad:102 now, not in triad:101 that queued this release"), g.text());
});

test("(z) item 2: two queued units of one project: the second gate tests main with the first merge, and main is what it tested", { timeout: 60000 }, async (t) => {
  const log = join(tmpdir(), `pins-tested-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(log, { force: true }));
  // The first gate is slow, so the second unit queues behind it.
  const f = await fixture(t, { manifest: (m) => { m.release.test = `w=$(basename $PWD); [ $w = wt ] && sleep 1; printf '%s %s\\n' $w "$(tr '\\n' ' ' < app.txt)" >> ${log}`; } });
  const wt2 = join(f.root, "wt2");
  await git(f.main, "worktree", "add", "-q", "-b", "pin13", wt2);
  f.pins.set(13, { ...f.pin, id: 13 });
  f.write("app.txt", "one\nTWO\nthree\n");
  writeFileSync(join(wt2, "app.txt"), "one\ntwo\nthree\nfour\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  assert.equal(await f.go({ id: "13", dir: wt2, summary: "Add four", paths: ["app.txt"] }, { queue: QUEUE }), 0, f.text());
  const sleep = () => delay(10);
  const first = f.unit("12", { sleep });
  while (!existsSync(join(f.lockDir, "gate-demo.lock"))) await delay(5);
  const second = f.unit("13", { sleep });
  assert.deepEqual(await Promise.all([first, second]), [0, 0], f.text());
  const tested = readFileSync(log, "utf8").trim().split("\n").map((line) => line.trimEnd());
  assert.deepEqual(tested, ["wt one TWO three", "wt2 one TWO three four"], "the second gate tests the first merge too");
  assert.equal(await f.originFile("app.txt"), "one\nTWO\nthree\nfour", "main is the tested combination");
});

test("(aa) item 4: a stop on a pin that no runner run has goes to the Chairman as a question; a runner pin gets a reply", async (t) => {
  for (const run of [null, "maestro"]) {
    const f = await fixture(t);
    f.pin.run = run;
    f.write("app.txt", "one\nTWO\nthree\n");
    assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
    writeFileSync(f.failFlag, "");
    assert.equal(await f.unit(), 1, f.text());
    assert.deepEqual(f.replies(), [], String(run));
    assert.match(f.asks()[0], /^Release stopped at gate: release\.test exited 1\. The pin stays open \(unit onspot-ship-12\.service/);
  }
});

test("(ab) item 5: the lock folder must be private and this user's; a linked job file is not read; the marker never follows a link", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  mkdirSync(f.lockDir, { mode: 0o755 });
  spawnSync("chmod", ["0755", f.lockDir]);
  assert.equal(await f.go(), 1);
  assert.equal(f.lines[0], `ship stopped at validate: the lock folder ${f.lockDir} must be a folder of this user with no group or other access`);
  assert.equal(f.gets.length, 0);
  // A link in place of the folder is refused too.
  rmSync(f.lockDir, { recursive: true });
  const real = join(f.root, "real-locks");
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, f.lockDir);
  f.lines.length = 0;
  assert.equal(await f.go(), 1);
  assert.match(f.lines[0], /^ship stopped at validate: the lock folder .* must be a folder of this user/);
  rmSync(f.lockDir);

  // A job file that is a link: the unit reads nothing through it and stops at validate.
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  const other = join(f.root, "planted.json");
  writeFileSync(other, readFileSync(job(f)));
  rmSync(job(f));
  symlinkSync(other, job(f));
  assert.equal(await f.unit(), 1);
  assert.match(f.replies().at(-1), /^Release stopped at validate: the summary must have 1 to 4000 characters/);
  assert.equal(f.calls.filter((c) => c.file === "bash").length, 0, "no gate ran for the planted job");

  // A link at the place of the marker: the gate writes its own file and the target stays as it was.
  const target = join(f.root, "target.txt");
  writeFileSync(target, "keep\n");
  symlinkSync(target, join(f.lockDir, "passed-demo-12"));
  f.lines.length = 0;
  assert.equal(await f.go({}, { snapAfter: async () => { assert.equal(readFileSync(target, "utf8"), "keep\n"); return f.state.shot; } }), 0, f.text());
  assert.equal(readFileSync(target, "utf8"), "keep\n");
});

test("(ac) item 6: the resolve, the stop reply and a step are tried again after a 429 (with its Retry-After) and a refused connection", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  const waits = [];
  const limited = () => Object.assign(new Error("write limit exceeded"), { status: 429, retryAfter: 5000 });
  const down = () => Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  // The first step write gets a 429, then works.
  f.state.postFails.push(limited());
  // No verdict text: no "Live check" step, so the next write after the shot is the resolve.
  f.state.shot = { ok: true, text: "" };
  const deps = { sleep: async (ms) => { waits.push(ms); } };
  const snap = async () => { f.state.postFails.push(down(), limited(), down()); return f.state.shot; };
  assert.equal(await f.unit("12", { ...deps, snapAfter: snap }), 0, f.text());
  assert.equal(f.resolved().length, 1, "the resolve went through on the 4th try");
  assert.equal(f.posts.at(-1).path, "/pins/12/resolve");
  assert.equal(f.pin.status, "done");
  assert.deepEqual(waits, [5000, 2000, 5000, 6000], "Retry-After, else 2, 4, 6 s");
  // A 409 is a refusal: no second try.
  const g = await fixture(t);
  g.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await g.go({}, { queue: QUEUE }), 0, g.text());
  writeFileSync(g.failFlag, "");
  g.state.postFails.push(limited());
  const gWaits = [];
  assert.equal(await g.unit("12", { sleep: async (ms) => { gWaits.push(ms); } }), 1);
  assert.equal(g.replies().length, 1, "the stop reply is on the pin after a 429");
  assert.deepEqual(gWaits, [5000]);
  // The next write (the stop step) gets a 409: no wait, no second try; the reply still goes on the pin.
  g.state.postFails.push(Object.assign(new Error("conflict"), { status: 409 }));
  writeFileSync(join(g.lockDir, "ship-12.json"), JSON.stringify({ dir: g.wt, summary: "x", paths: ["app.txt"], run: "triad:101" }), { mode: 0o600 });
  assert.equal(await g.unit("12", { sleep: async (ms) => { gWaits.push(ms); } }), 1);
  assert.deepEqual(gWaits, [5000], "a 409 is not tried again");
  assert.equal(g.state.postFails.length, 0);
  assert.equal(g.replies().length, 2);
});

test("(ad) item 8: systemd-run fails, but the unit runs: the job file stays and the call reports queued; no unit: the job goes", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  f.state.systemdRun = () => { f.state.unit = "activating"; return { code: 1, stdout: "", stderr: "timed out after 60 s" }; };
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  assert.ok(f.lines.includes(`Note: systemd-run exited 1, but the unit ${UNIT} runs`), f.text());
  assert.equal(f.lines.at(-1), QUEUED);
  assert.equal(existsSync(job(f)), true, "the unit needs its job file");
  assert.equal(f.calls.filter((c) => c.file === "systemctl").length, 2, "one look before and one look after the failure");
});

test("(ae) item 9: a lane that stays busy for the first wait: the unit waits one more time and ships; no stop, no reopen", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  assert.equal(await f.go({}, { queue: QUEUE }), 0, f.text());
  const lock = join(f.lockDir, "gate-demo.lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, pin: 7, at: new Date().toISOString() }));
  let sleeps = 0;
  const sleep = async () => { if (++sleeps === UNIT_WAIT_MS / 2000 + 5) rmSync(lock); };
  assert.equal(await f.unit("12", { sleep }), 0, f.text());
  assert.ok(f.steps().includes("The test lane stayed busy for 60 min: the release waits one more time"));
  assert.deepEqual([f.replies(), f.asks()], [[], []]);
  assert.equal(f.resolved().length, 1);
});

test("(af) item 7: a stop signal during the after shot: the unit resolves nothing and writes no second stop", async (t) => {
  const f = await fixture(t);
  f.write("app.txt", "one\nTWO\nthree\n");
  let stopped = false;
  const snapAfter = async () => { stopped = true; return f.state.shot; };
  assert.equal(await f.go({ run: "triad:101" }, { unit: true, halted: () => stopped, snapAfter }), 1, f.text());
  assert.ok(f.lines.includes("ship stopped at pin: the release unit was stopped"), f.text());
  assert.deepEqual([f.resolved().length, f.replies().length, f.asks().length], [0, 0, 0]);
  assert.equal(f.pin.status, "working");
});
