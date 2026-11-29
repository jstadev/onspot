// `pins ship`: commit, gate, push, merge, release to staging, check and close one pin. By default the session's call
// commits and queues the rest in the release unit onspot-ship-<id> (`pins ship-unit`), so the session can end; `--wait`
// runs it all in one blocking call. Every step is safe to run again. The gate and the release run in one lane per
// project (a lock file).
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ID_RE } from "./id.js";

const BRANCH_RE = /^[\w./-]{1,100}$/;
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const DOMAIN_RE = /^[a-z0-9.-]{1,253}$/i;
const SHA_RE = /^[0-9a-f]{40}$/;
// Matched on each part of the path, and on the whole path. Any case: a checkout can be on a file system that ignores case.
const PART_REFUSED = [/^\.git$/i, /^\.env/i, /\.key$/i, /\.pem$/i, /secret/i];
const TREE_REFUSED = [/^\.github\/workflows(\/|$)/i, /^infra(\/|$)/i];
const CRED = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" };
const POLL_MS = 2000;
const STALE_MS = 30 * 60 * 1000;
// A guard file, and a lock file that names no process, are left behind when they are older than this.
const ORPHAN_MS = 60 * 1000;
// A release tries this long to get into the guard.
const RELEASE_WAIT_MS = 5000;
// A project's full gate can take longer than 8 minutes (headerX: about 2,600 tests, 8 to 14 minutes on a busy host). At
// 480 s every pin of such a project stopped in its gate with no failed test (2026-11-12 to 2026-11-21). 30 minutes
// still ends a hung step.
const GATE_MS = 30 * 60_000;
const RELEASE_MS = 30 * 60_000;
// The release unit waits this long for each lane. A call with --wait waits 4 minutes and then exits 3.
export const UNIT_WAIT_MS = 60 * 60_000;
// systemd stops the unit after this time: three lane waits (a busy lane gets one more wait), the two gate steps, the
// release and a margin.
export const UNIT_MAX_S = 5 * 3600;
// A lane holder touches its lock file this often, so a step that runs longer than 30 minutes keeps its lane.
const REFRESH_MS = 60_000;
export const QUEUED = "queued; this session can end";
export const unitName = (id) => `onspot-ship-${id}.service`;
const RUNNING = new Set(["active", "activating", "deactivating", "reloading"]);
// The run of a runner session. The runner retries or asks him when the unit stops; any other session has ended.
const RUNNER_RUN = /^triad:[1-9][0-9]*$/;
// A write to the pin is tried this often: the write limit (429 with Retry-After) and a short server restart pass.
const WRITE_TRIES = 4;
const NO_MANIFEST = "this project has no staging manifest: ship by hand";

class Busy extends Error {
  message = "the lane is busy";
}

function failure(reason, output = "") {
  return Object.assign(new Error(reason), { output });
}

function need(result, label) {
  if (result.code !== 0) throw failure(`${label} exited ${result.code}`, `${result.stdout}\n${result.stderr}`);
  return result;
}

const redact = (text) => text.replace(/(:\/\/[^/\s:@]+:)[^@\s]+@/g, "$1***@").replace(/\b(gh[pousr]_|github_pat_)\w+/g, "$1***");
const firstLine = (text) => String(text).trim().split("\n", 1)[0];
const is = (re, value) => typeof value === "string" && re.test(value);

const MAX_OUTPUT = 16 * 1024 * 1024;
const running = new Set();
const killGroup = (child) => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };

/** Runs a program without a shell. A non-zero exit, a timeout or a spawn error resolves with a code. */
export function run(file, args, { cwd, env, timeoutMs } = {}) {
  return new Promise((done) => {
    // spawn, not execFile: execFile drops `detached`. Its own process group lets a timeout stop the children of a test command.
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "" };
    let size = 0;
    let note = "";
    const stop = (why) => { note = why; killGroup(child); };
    for (const name of ["stdout", "stderr"]) {
      child[name].setEncoding("utf8").on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) stop("the output is larger than 16 MiB");
        else output[name] += chunk;
      });
    }
    const timer = timeoutMs ? setTimeout(() => stop(`timed out after ${Math.round(timeoutMs / 1000)} s`), timeoutMs) : null;
    running.add(child);
    let settled = false;
    const finish = (code, why = note) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(child);
      done({ code: why && code === 0 ? 1 : code, stdout: output.stdout, stderr: why ? `${output.stderr}\n${why}` : output.stderr });
    };
    child.once("error", (error) => finish(1, error.message));
    child.once("close", (code) => finish(code ?? 1));
  });
}

// The reason when the input is not safe to ship, else null.
function badInput({ id, dir, summary, message, paths }) {
  if (!is(ID_RE, id)) return "the pin id must be a positive integer of at most 12 digits";
  if (typeof summary !== "string" || !summary.trim() || summary.length > 4000) return "the summary must have 1 to 4000 characters";
  if (message !== undefined && (typeof message !== "string" || !firstLine(message) || message.length > 4000)) return "the message must have 1 to 4000 characters and a first line";
  if (typeof dir !== "string" || !isAbsolute(dir)) return "the folder must be an absolute path";
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 50) return "give 1 to 50 paths";
  for (const path of paths) {
    if (typeof path !== "string" || !path || path.length > 500 || isAbsolute(path)) return `${path} is not a relative path`;
  }
  return null;
}

// The path relative to root, or a reason why it is refused.
function checkPath(root, path) {
  const full = resolve(root, path);
  if (!full.startsWith(root + sep)) return { reason: `${path} is outside the folder` };
  const rel = relative(root, full).split(sep).join("/");
  if (rel.split("/").some((part) => PART_REFUSED.some((re) => re.test(part))) || TREE_REFUSED.some((re) => re.test(rel))) {
    return { reason: `${path} is a refused path (secrets, .git, .github/workflows or infra): commit it by hand` };
  }
  // A folder would stage every file inside it, also the refused ones.
  if (lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) return { reason: `${path} is a folder: list its files` };
  // root is a real path, so the folder of the file is real too unless a link is on the way. A missing folder holds a deleted file.
  let parent;
  try { parent = realpathSync(dirname(full)); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (parent !== undefined && parent !== dirname(full)) return { reason: `${path} goes through a link: give the real path` };
  return { rel };
}

function readManifest(text) {
  let m;
  try { m = JSON.parse(text); } catch { return null; }
  const domains = m?.channels?.staging?.domains;
  const command = (value) => typeof value === "string" && value.trim() !== "";
  const ok = is(KEY_RE, m?.key) && is(REPO_RE, m.repo) && (command(m.release?.build) || command(m.release?.test))
    && Array.isArray(domains) && domains.length > 0 && domains.every((d) => is(DOMAIN_RE, d));
  return ok ? m : null;
}

const gone = (pid) => {
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
};
// The lock folder holds the job files that the root unit trusts. Only a folder of this user that no other user can
// write is safe: /run/lock is world-writable, and after a reboot any user can make the folder first.
function lockFolder(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw failure(`the lock folder ${dir} must be a folder of this user with no group or other access`);
  }
}

// The job file of a release: never through a link, and only a file of this user.
function readJob(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid()) throw failure(`${file} is not a file of this user`);
    return JSON.parse(readFileSync(fd, "utf8")) ?? {};
  } finally {
    closeSync(fd);
  }
}

// Calls a write or read of the pin again after a 429 (its Retry-After), a 5xx or no answer. Other refusals throw at once.
async function retried(call, sleep) {
  for (let tries = 1; ; tries++) {
    try {
      return await call();
    } catch (error) {
      const status = error.status;
      if (tries >= WRITE_TRIES || (Number.isInteger(status) && status !== 429 && status < 500)) throw error;
      await sleep(Math.min(Number(error.retryAfter) || tries * 2000, 60_000));
    }
  }
}

// True while the release unit of the pin runs. A failed look counts as no unit.
async function unitRuns(exec, id) {
  const state = await exec("systemctl", ["show", "--property=ActiveState", "--value", unitName(id)], { cwd: "/tmp", timeoutMs: 30000 });
  return state.code === 0 && RUNNING.has(state.stdout.trim());
}

// A stop goes on the pin as a question only when the pin is working in the run that queued the release and that run
// is not a runner run: no runner looks at it. A pin that he sent back, or that another run has, gets a reply.
const asks = (pin, run) => pin?.status === "working" && (pin.run ?? null) === (run ?? null) && !RUNNER_RUN.test(pin.run ?? "");

// Writes a stop of the release unit on the pin: a reply, or a question, so the pin goes to "Needs you".
async function postStop({ api, id, body, ask, sleep }) {
  const text = body.length > 4000 ? `${body.slice(0, 3999)}…` : body;
  await retried(() => api.post(`/pins/${id}/${ask ? "ask" : "replies"}`, ask ? { question: text } : { body: text }), sleep);
}

// A sleep that does not return to the event loop: the release runs in a signal handler.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// What a lock file says, or null when the file is gone. It is stale when its process is gone or the file is older
// than 30 minutes. A lock with no pid (its maker died between create and write) can never show a dead process,
// so it is stale after ORPHAN_MS.
function holder(file) {
  let text, age;
  try {
    text = readFileSync(file, "utf8");
    age = Date.now() - statSync(file).mtimeMs;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let data = {};
  try { data = JSON.parse(text) ?? {}; } catch {}
  const { pid, pin } = data;
  const named = Number.isInteger(pid) && pid > 0;
  return { text, pin: Number.isInteger(pin) ? pin : "?", stale: (named && gone(pid)) || age > (named ? STALE_MS : ORPHAN_MS) };
}

/**
 * Runs work as the only process inside the guard of a lock, so a look at the lock and its removal are one step
 * for every process. False when another process is inside.
 * Each process makes a guard file with its pid in the name, then looks for the files of others. Two that come
 * together both see each other and both step back. Only its own process removes a guard file. The exception is
 * a file that was left behind (its process is gone, or the file is older than a minute): any process removes it,
 * by a name that no live process uses.
 */
function guarded(file, work) {
  const dir = dirname(file);
  const prefix = `${basename(file)}.takeover.`;
  const mine = `${prefix}${process.pid}`;
  writeFileSync(join(dir, mine), String(process.pid), { mode: 0o600 });
  try {
    let alone = true;
    for (const name of readdirSync(dir)) {
      if (name === mine || !name.startsWith(prefix)) continue;
      const other = join(dir, name);
      const pid = Number(name.slice(prefix.length));
      const made = statSync(other, { throwIfNoEntry: false })?.mtimeMs;
      // Gone by now: its process left the guard. Its name is never removed here: the process can come back with it.
      if (made === undefined) continue;
      if ((Number.isInteger(pid) && pid > 0 && gone(pid)) || Date.now() - made > ORPHAN_MS) rmSync(other, { force: true });
      else alone = false;
    }
    if (alone) work();
    return alone;
  } finally {
    rmSync(join(dir, mine), { force: true });
  }
}

// Removes the lock while it still holds this caller's text. Without the guard, a waiter can take an old lock over
// between the look and the remove, and the remove then hits the lock of the next holder. A guard is held for
// microseconds, so a busy one is tried again. If it stays busy, the lock stays: it is stale when this process ends.
function release(file, body) {
  const until = Date.now() + RELEASE_WAIT_MS;
  try {
    while (!guarded(file, () => { if (holder(file)?.text === body) rmSync(file, { force: true }); })) {
      if (Date.now() >= until) return;
      pause(1);
    }
  } catch (error) {
    // No lock folder, no lock.
    if (error.code !== "ENOENT") throw error;
  }
}

/**
 * Takes the lock file of a lane and resolves with the function that releases it. The file is created with wx,
 * so one process holds a lane. body is the JSON text { pid, pin, at }. A lock whose process is gone, or that is
 * older than 30 minutes (one minute when it names no process), is taken over.
 * Rejects when the lane stays busy for waitMs. onWait gets the pin of the holder one time.
 */
export async function takeLane(file, body, { waitMs, sleep, onWait = () => {} }) {
  let waited = 0;
  let told = false;
  while (true) {
    try {
      writeFileSync(file, body, { flag: "wx", mode: 0o600 });
      return () => release(file, body);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const held = holder(file);
    if (!held) continue;
    // The second look is inside the guard: by then the lock can be the fresh one of another waiter.
    if (held.stale && guarded(file, () => { if (holder(file)?.stale) rmSync(file, { force: true }); })) continue;
    if (waited >= waitMs) throw new Busy();
    if (!held.stale && !told) {
      onWait(held.pin);
      told = true;
    }
    await sleep(POLL_MS);
    waited += POLL_MS;
  }
}

/**
 * @param {{ id: string, dir: string, summary: string, message?: string, paths: string[], run?: string|null }} input
 * @param {{ api: { get(path), post(path, body) }, snapAfter: (pin) => Promise<{ ok: boolean|null, text: string, check?: string }>,
 *           out: (line: string) => void, exec?, lockDir?, waitMs?, gateMs?, sleep?, refreshMs?,
 *           queue?: { node: string, cli: string }, unit?: boolean, halted?: () => boolean, busyAgain?: boolean }} deps
 * queue: commit, then hand the rest to the release unit and return. unit: this process is the release unit; it acts
 * for input.run only (the run that queued it), writes every stop on the pin and leaves the pin open. halted: the unit
 * got a stop signal; no program starts and no stop is written. busyAgain: a busy lane writes no stop (the unit waits
 * one more time).
 * @returns {Promise<number>} 0 shipped and closed, or queued; 1 a step failed; 3 a lane is busy, run again; 4 live, but the element check failed
 */
export async function ship(input, deps) {
  const { api, snapAfter, out, queue } = deps;
  const halted = () => Boolean(deps.halted?.());
  const exec = (file, args, options) => (halted() ? Promise.resolve({ code: 1, stdout: "", stderr: "the release unit was stopped" }) : (deps.exec ?? run)(file, args, options));
  const lockDir = deps.lockDir ?? (process.env.PINS_LOCK_DIR || "/run/lock/onspot");
  const waitMs = deps.waitMs ?? 240000;
  const gateMs = deps.gateMs ?? GATE_MS;
  const refreshMs = deps.refreshMs ?? REFRESH_MS;
  const sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const id = String(input?.id ?? "");
  const queuedBy = input?.run ?? null;
  let step = "validate";
  let root, branch, holder, current;

  const git = async (args, { repo = root, check = true } = {}) => {
    const result = await exec("git", ["-C", repo, ...args], { cwd: "/tmp", env: GIT_ENV, timeoutMs: 120000 });
    return check ? need(result, `git ${args.find((a) => /^[a-z][a-z-]*$/.test(a))}`) : result;
  };
  const gh = async (args) => need(await exec("gh", args, { cwd: "/tmp", timeoutMs: 120000 }), `gh ${args[0]} ${args[1]}`);
  const head = async () => (await git(["rev-parse", "HEAD"])).stdout.trim();
  const note = async (text) => {
    try { await retried(() => api.post(`/pins/${id}/progress`, { text: text.slice(0, 120) }), sleep); } catch {}
  };
  const progress = async (text) => {
    out(text);
    await note(text);
  };
  // The pin must be working, and for the release unit it must still be in the run that queued it: after a Reopen or
  // another start the pin has a new owner, and that owner's work must not be merged, closed or deleted.
  const mine = async () => {
    // After a stop signal the unit merges and closes nothing.
    if (halted()) throw failure("the release unit was stopped");
    current = (await retried(() => api.get(`/pins/${id}`), sleep)).pin;
    if (current?.status !== "working") throw failure(`pin #${id} is ${current?.status ?? "missing"}`);
    if (deps.unit && (current.run ?? null) !== queuedBy) {
      throw Object.assign(failure(`pin #${id} is in ${current.run ?? "no run"} now, not in ${queuedBy ?? "no run"} that queued this release`), { owner: true });
    }
    return current;
  };
  // The release unit writes each stop on the pin: a step, then a reply with the reason, the end of the output and the
  // log. The pin stays open; the runner then retries it or asks the Chairman (docs/protocol.md, runner item 10). A pin
  // that is not in a runner run gets the stop as a question: no runner looks at it.
  const report = async (text, lines = [], { ask = true } = {}) => {
    if (!deps.unit || halted()) return;
    const unit = unitName(id);
    await note(text);
    const body = [`${text}. The pin stays open (unit ${unit}; log: journalctl -u ${unit}).`, ...lines].join("\n");
    let pin = current;
    if (!pin && ask) try { pin = (await retried(() => api.get(`/pins/${id}`), sleep)).pin; } catch {}
    try { await postStop({ api, id, body, ask: ask && asks(pin, queuedBy), sleep }); }
    catch (error) { out(`Note: the stop is not on the pin: ${redact(firstLine(error.message))}`); }
  };

  // One lane per project: the lock is released in finally and on SIGINT or SIGTERM.
  async function inLane(name, lane, work) {
    const file = join(lockDir, `${name}.lock`);
    const body = JSON.stringify({ pid: process.pid, pin: Number(id), at: new Date().toISOString() });
    const drop = await takeLane(file, body, {
      waitMs, sleep, onWait: (pin) => { holder = pin; out(`Waiting for the ${lane} lane (pin #${pin} holds it)`); },
    });
    // A lock older than 30 minutes counts as stale, and a gate or a release may run longer: the holder keeps it fresh.
    const fresh = setInterval(() => {
      try { if (readFileSync(file, "utf8") === body) utimesSync(file, new Date(), new Date()); } catch {}
    }, refreshMs);
    fresh.unref();
    const onSignal = (signal) => {
      drop();
      for (const child of running) killGroup(child);
      process.kill(process.pid, signal);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      return await work();
    } finally {
      clearInterval(fresh);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      drop();
    }
  }

  async function mergeCommit(number, repo) {
    const view = JSON.parse((await gh(["pr", "view", String(number), "-R", repo, "--json", "state,mergeCommit"])).stdout);
    if (view.state !== "MERGED" || !is(SHA_RE, view.mergeCommit?.oid)) throw failure(`PR #${number} is ${view.state}, not merged`);
    return view.mergeCommit.oid;
  }

  // 6. Base: the commit on top of origin/main.
  async function base(commit) {
    step = "base";
    await git([...CRED, "fetch", "-q", "origin", "main"]);
    const based = (await git(["merge-base", "--is-ancestor", "origin/main", "HEAD"], { check: false })).code === 0;
    if (!based) {
      const rebase = await git(["rebase", "-q", "origin/main"], { check: false });
      if (rebase.code !== 0) {
        await git(["rebase", "--abort"], { check: false });
        throw failure("main changed the same lines", `${rebase.stdout}\n${rebase.stderr}`);
      }
      commit = await head();
    }
    out(based ? "Base is origin/main" : `Rebased on origin/main: ${commit.slice(0, 7)}`);
    return commit;
  }

  try {
    // 1. Validate. No git write happens before the pin check.
    lockFolder(lockDir);
    const bad = badInput({ ...input, id });
    if (bad) throw failure(bad);
    const { dir, summary, paths } = input;
    const message = input.message ?? `Pin #${id}: ${firstLine(summary).slice(0, 72)}`;
    try { root = realpathSync(dir); } catch { throw failure(`${dir} does not exist`); }
    const checked = paths.map((path) => checkPath(root, path));
    const refused = checked.find((c) => c.reason);
    if (refused) throw failure(refused.reason);
    const files = [...new Set(checked.map((c) => c.rel))];
    if ((await git(["rev-parse", "--show-toplevel"])).stdout.trim() !== root) throw failure(`${dir} is not the top folder of a git checkout`);
    branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    if (["main", "master", "HEAD"].includes(branch) || !BRANCH_RE.test(branch)) throw failure(`ship needs a pin branch, not ${branch}`);
    out(`Branch ${branch}, paths: ${files.length}`);

    // 2. Pin.
    step = "pin";
    const pin = await mine();
    out(`Pin #${id} is working`);

    // 3. Manifest, from main, not from the working files.
    step = "manifest";
    const shown = await git(["show", "origin/main:deploy/project.json"], { check: false });
    const manifest = shown.code === 0 ? readManifest(shown.stdout) : null;
    if (!manifest) throw failure(NO_MANIFEST);
    const { key, repo } = manifest;
    const node = manifest.runtime?.node;
    if (node != null && (typeof node !== "string" || !isAbsolute(node) || node.includes(":"))) throw failure("runtime.node must be an absolute folder");
    const domain = manifest.channels.staging.domains[0];
    out(`Project ${key} (${repo}), staging ${domain}`);

    // One release unit per pin. While it runs it has the pin and its branch: a call changes nothing. The same call
    // again (no new change, the same run) is told that its release is queued; new work, another run or --wait stops,
    // so no change is left uncommitted behind a "queued" line.
    if (!deps.unit) {
      step = "queue";
      if (await unitRuns(exec, id)) {
        const busy = Object.assign(failure(`a release of pin #${id} runs; wait for its result`), { wait: true });
        if (!queue) throw busy;
        let job = {};
        try { job = readJob(join(lockDir, `ship-${id}.json`)); } catch {}
        const changed = (await git(["status", "--porcelain", "--", ...files])).stdout.trim() !== "";
        if (changed || (job.run ?? null) !== (pin.run ?? null)) throw busy;
        out(`The release of pin #${id} is queued already (unit ${unitName(id)}). Its result comes on the pin.`);
        out(QUEUED);
        return 0;
      }
    }

    // 4. Commit only the listed paths; other staged or changed files stop the ship.
    step = "commit";
    // A deletion that is staged already (git revert, git rm) is in no worktree and no index: git add refuses its path.
    const indexed = new Set((await git(["ls-files", "-z", "--", ...files])).stdout.split("\0"));
    const present = files.filter((rel) => indexed.has(rel) || lstatSync(join(root, rel), { throwIfNoEntry: false }));
    if (present.length) await git(["add", "--", ...present]);
    const staged = (await git(["diff", "--cached", "--quiet", "--", ...files], { check: false })).code === 1;
    if (staged) await git(["commit", "-q", "-m", message, "--", ...files]);
    else if ((await git(["rev-list", "--count", "origin/main..HEAD"])).stdout.trim() === "0") throw failure("nothing to ship");
    const left = (await git(["status", "--porcelain", "--untracked-files=no"])).stdout.trimEnd();
    if (left) throw failure("changed but not in the commit: add them to the command or restore them", left);
    let commit = await head();
    out(staged ? `Commit ${commit.slice(0, 7)}` : `No new changes, HEAD ${commit.slice(0, 7)}`);

    // 5. Resume: a merged PR that holds this HEAD goes straight to the release.
    step = "resume";
    const [pr] = JSON.parse((await gh(["pr", "list", "-R", repo, "--head", branch, "--state", "all", "--json", "number,state,headRefOid", "--limit", "1"])).stdout);
    let merged = null;
    if (pr?.state === "MERGED" && pr.headRefOid === commit) {
      merged = await mergeCommit(pr.number, repo);
      out(`PR #${pr.number} is merged already (${merged.slice(0, 7)}): go to the release`);
    } else out(pr?.state === "OPEN" ? `PR #${pr.number} is open` : "No open PR yet");

    // Queue: the base check tells a conflict to the session, which is still there. The release unit runs the gate,
    // the merge, the release, the check and the close. The session can end.
    if (queue) {
      if (!merged) commit = await base(commit);
      step = "queue";
      await startUnit({ id, input: { dir: input.dir, summary, message: input.message, paths, run: pin.run ?? null }, exec, lockDir, queue, out });
      await note(`Release queued (unit ${unitName(id)})`);
      out(`Queued in unit ${unitName(id)}: gate, merge, release to staging, check and close. The result comes on the pin. Log: journalctl -u ${unitName(id)}`);
      out(QUEUED);
      return 0;
    }

    if (!merged) {
      // 6 to 8 in the test lane: base, gate, pin check, push and merge. The next release of the project gets the lane
      // only when this merge is on main, so its base and its gate hold this change: no merge puts an untested
      // combination on main.
      step = "gate";
      merged = await inLane(`gate-${key}`, "test", async () => {
        commit = await base(commit);
        // 7. Gate. A marker skips a commit that passed before.
        step = "gate";
        const marker = join(lockDir, `passed-${key}-${id}`);
        let passedBefore = false;
        try { passedBefore = readFileSync(marker, "utf8").trim() === commit; } catch {}
        if (passedBefore) await progress(`Gate passes (${commit.slice(0, 7)} passed before)`);
        else {
          const env = { PATH: [node, "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(":"), HOME: process.env.HOME ?? "/root", CI: "1", LANG: "C.UTF-8" };
          const started = Date.now();
          for (const name of ["build", "test"]) {
            const script = manifest.release[name];
            if (typeof script === "string" && script.trim()) need(await exec("bash", ["-c", script], { cwd: root, env, timeoutMs: gateMs }), `release.${name}`);
          }
          // Remove, then create: the marker never follows a link.
          rmSync(marker, { force: true });
          writeFileSync(marker, `${commit}\n`, { flag: "wx", mode: 0o600 });
          await progress(`Gate passes (${Math.round((Date.now() - started) / 1000)} s)`);
        }
        // The gate tested this commit. A commit made since then was not tested, and the clean up would delete it.
        if (await head() !== commit) throw failure("the branch got a new commit while the gate ran: run ship again");

        // 8. The pin can close, or get a new run, while the release waits for its lanes: such a pin ships nothing.
        step = "pin";
        await mine();

        // Push and merge. --force only for this pin's own branch, checked in step 1.
        step = "merge";
        await git([...CRED, "push", "-q", "--force", "origin", `${commit}:refs/heads/${branch}`]);
        let number = pr?.state === "OPEN" ? pr.number : null;
        if (!number) {
          const created = await gh(["pr", "create", "-R", repo, "--head", branch, "--base", "main", `--title=${firstLine(message)}`, `--body=OnSpot pin #${id}.\n\n${summary}`]);
          number = Number(/\/pull\/(\d+)\s*$/.exec(created.stdout)?.[1]);
          if (!number) throw failure("gh pr create printed no PR link", created.stdout);
        }
        await gh(["pr", "merge", String(number), "-R", repo, "--squash", "--delete-branch"]);
        return mergeCommit(number, repo);
      });
      await progress(`Merged ${merged.slice(0, 7)}`);
    }

    // 9. Release to staging, in the release lane. The channel is a constant: never prod.
    step = "release";
    const version = await inLane(`release-${key}`, "release", async () => {
      const result = need(await exec("proj", ["release", key, "staging"], { cwd: "/tmp", timeoutMs: RELEASE_MS }), "proj release");
      const last = result.stdout.trim().split("\n").pop() ?? "";
      return /: staging runs (\S+) \(/.exec(last)?.[1];
    });
    await progress(version ? `Live on staging ${version}` : "Live on staging");

    // 10. Check the pinned element on the live page.
    step = "check";
    let shot;
    try { shot = await snapAfter(pin); } catch (error) { shot = { ok: null, text: `after shot failed: ${error.message}` }; }
    if (shot?.text) out(String(shot.text));
    // The deploy proof on the pin: the verdict of the "after" shot.
    const proof = shot?.check ? String(shot.check).replace(/^check: /, "") : String(shot?.text ?? "");
    if (proof) await note(`Live check: ${proof}`);
    if (shot?.ok === false) {
      out(`The pinned element did not change as the pin asks. Look at the live page. Then fix the change and run ship again, or close with: pins done ${id} --summary "..." --commit ${merged}`);
      await report(`Live on staging (${merged.slice(0, 7)}), but the pinned element did not change as the pin asks`, [
        redact(String(shot.text ?? "")),
        `Look at the live page. Then fix the change and run pins ship ${id} again, or close with: pins done ${id} --summary "..." --commit ${merged}`,
      ]);
      return 4;
    }

    // 11. Close, only while the pin is still this run's.
    step = "pin";
    await mine();
    step = "close";
    await retried(() => api.post(`/pins/${id}/resolve`, { summary, commit: merged }), sleep);
    out(`#${id} done · ${merged.slice(0, 7)} · https://${domain}`);

    // 12. Clean up, best effort: it never fails the ship.
    try {
      rmSync(join(lockDir, `passed-${key}-${id}`), { force: true });
      const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim();
      const main = dirname(common);
      for (const args of [["worktree", "remove", root], ["branch", "-D", branch]]) {
        const result = await git(args, { repo: main, check: false });
        if (result.code !== 0) {
          out(`Note: git ${args[0]} ${args[1]} failed: ${redact(firstLine(result.stderr || result.stdout))}`);
          break;
        }
      }
    } catch (error) {
      out(`Note: clean up failed: ${redact(firstLine(error.message))}`);
    }
    return 0;
  } catch (error) {
    if (error instanceof Busy) {
      out("The lane is busy. Run the same command again.");
      const lane = step === "gate" ? "test" : "release";
      const waited = waitMs >= 60000 ? `${Math.round(waitMs / 60000)} min` : `${Math.round(waitMs / 1000)} s`;
      if (deps.busyAgain) await note(`The ${lane} lane stayed busy for ${waited}: the release waits one more time`);
      else await report(`Release stopped: the ${lane} lane stayed busy for ${waited}${holder ? ` (pin #${holder} holds it)` : ""}`);
      return 3;
    }
    out(`ship stopped at ${step}: ${redact(String(error.message))}`);
    const lines = redact(String(error.output ?? "")).replace(/^\s*\n/, "").trimEnd();
    if (lines) for (const line of lines.split("\n").slice(-30)) out(line);
    if (!error.wait) out("Fix it and run the same command again.");
    // A pin that is not working has its owner already: no stop goes on it. A pin with a new run gets the reason, but
    // no question: the new run has it.
    if (step !== "pin" || error.owner) {
      await report(`Release stopped at ${step}: ${redact(firstLine(error.message))}`, lines ? lines.split("\n").slice(-10) : [], { ask: !error.owner });
    }
    return 1;
  }
}

// Hands the rest of the ship to the transient unit onspot-ship-<id>, which runs `pins ship-unit <id>`. The input goes in
// a job file, so no text of the session is on a command line (systemd-run expands $ in one) or in the process list.
async function startUnit({ id, input, exec, lockDir, queue, out }) {
  const job = join(lockDir, `ship-${id}.json`);
  rmSync(job, { force: true });
  writeFileSync(job, JSON.stringify(input), { flag: "wx", mode: 0o600 });
  const env = process.env;
  const set = { PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin", HOME: env.HOME || "/root", PINS_PORT: env.PINS_PORT || "4750",
    PINS_AGENT: env.PINS_AGENT || "agent", PINS_LOCK_DIR: lockDir };
  for (const name of ["PINS_FACTS_DIR", "PLAYWRIGHT_CORE"]) if (env[name]) set[name] = env[name];
  const result = await exec("systemd-run", [
    `--unit=${unitName(id)}`, "--collect", "--quiet", `--description=OnSpot release of pin #${id}`,
    `--property=RuntimeMaxSec=${UNIT_MAX_S}`, "--working-directory=/tmp",
    ...Object.entries(set).map(([name, value]) => `--setenv=${name}=${value}`),
    "--", queue.node, queue.cli, "ship-unit", id,
  ], { cwd: "/tmp", timeoutMs: 60000 });
  if (result.code !== 0) {
    // A client that timed out can leave a unit that systemd starts all the same: that unit needs its job file.
    if (await unitRuns(exec, id)) {
      out(`Note: systemd-run exited ${result.code}, but the unit ${unitName(id)} runs`);
      return;
    }
    rmSync(job, { force: true });
    throw failure(`systemd-run exited ${result.code}`, `${result.stdout}\n${result.stderr}`);
  }
}

/**
 * The release unit (`pins ship-unit <id>`): ships the pin from the job file of `pins ship`. It waits up to 60 minutes
 * for each lane, and one more time when a lane stays busy. It writes each stop on the pin, also a stop signal
 * (RuntimeMaxSec, systemctl stop), and removes the job file at the end. Same codes as ship(); exit(143) or exit(130)
 * after a signal. deps.exit replaces process.exit in tests.
 */
export async function shipUnit(id, deps) {
  const lockDir = deps.lockDir ?? (process.env.PINS_LOCK_DIR || "/run/lock/onspot");
  const job = join(lockDir, `ship-${id}.json`);
  const sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  // A missing or broken job file stops at validate, and that stop goes on the pin. ship() checks the folder first.
  let input = {};
  try { input = readJob(job); } catch {}
  let stopped = null;
  const onStop = (signal) => {
    if (stopped) return;
    stopped = signal;
    for (const child of running) killGroup(child);
    rmSync(job, { force: true });
    const unit = unitName(id);
    const body = `Release stopped: the release unit was stopped (${signal}). The pin stays open (unit ${unit}; log: journalctl -u ${unit}).`;
    retried(() => deps.api.get(`/pins/${id}`), sleep).then(({ pin }) => pin, () => null)
      .then((pin) => postStop({ api: deps.api, id, body, ask: asks(pin, input.run), sleep }))
      .catch((error) => deps.out(`Note: the stop is not on the pin: ${redact(firstLine(error.message))}`))
      .finally(() => (deps.exit ?? process.exit)(signal === "SIGINT" ? 130 : 143));
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  const once = (busyAgain) => ship({ ...input, id }, { waitMs: UNIT_WAIT_MS, ...deps, lockDir, queue: null, unit: true, halted: () => Boolean(stopped), busyAgain });
  try {
    // A lane that stays busy for 60 minutes gets one more wait, so no new session starts only to run ship again.
    const code = await once(true);
    return code === 3 && !stopped ? await once(false) : code;
  } finally {
    // After a stop the handler stays: the signal that a lane sends again must not end the process before the stop is
    // on the pin. The handler then calls exit.
    if (!stopped) {
      process.off("SIGINT", onStop);
      process.off("SIGTERM", onStop);
    }
    rmSync(job, { force: true });
  }
}
