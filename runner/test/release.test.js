import test from "node:test";
import assert from "node:assert/strict";
import { systemRelease } from "../src/release.js";

test("the release unit check is one systemctl call with an argument array; running states count, others do not", async () => {
  const calls = [];
  let answer = { error: null, stdout: "active\n" };
  const releasing = systemRelease({ run: (file, args, options, done) => { calls.push({ file, args, options }); done(answer.error, answer.stdout); } });
  assert.equal(await releasing(12), true);
  assert.deepEqual(calls[0], { file: "/usr/bin/systemctl", args: ["show", "--property=ActiveState", "--value", "onspot-ship-12.service"], options: { timeout: 10_000 } });
  for (const [state, running] of [["activating", true], ["deactivating", true], ["reloading", true], ["inactive", false], ["failed", false], ["", false]]) {
    answer = { error: null, stdout: `${state}\n` };
    assert.equal(await releasing(12), running, state);
  }
  answer = { error: new Error("Failed to connect to bus"), stdout: "" };
  await assert.rejects(releasing(12), /Failed to connect to bus/);
  for (const bad of [0, -1, 1.5, "12", NaN]) await assert.rejects(releasing(bad), /Invalid pin id/);
  assert.equal(calls.length, 8, "a bad id runs no program");
});
