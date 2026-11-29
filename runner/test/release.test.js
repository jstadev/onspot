import test from "node:test";
import assert from "node:assert/strict";
import { systemRelease } from "../src/release.js";

test("the release unit look is one systemctl list-units call with an argument array; it gives the pin ids of running units", async () => {
  const calls = [];
  let answer = { error: null, stdout: "" };
  const releasing = systemRelease({ run: (file, args, options, done) => { calls.push({ file, args, options }); done(answer.error, answer.stdout); } });
  assert.deepEqual(await releasing(), new Set());
  assert.deepEqual(calls[0], { file: "/usr/bin/systemctl",
    args: ["list-units", "onspot-ship-*", "--state=active,activating,deactivating,reloading", "--plain", "--no-legend"], options: { timeout: 10_000 } });
  answer = { error: null, stdout: [
    "onspot-ship-12.service loaded active running OnSpot release of pin #12",
    "  onspot-ship-7.service loaded activating start OnSpot release of pin #7",
    "onspot-ship-0.service loaded active running bad id",
    "onspot-ship-x.service loaded active running bad id",
    "other-onspot-ship-5.service loaded active running not ours",
    "onspot-ship-9.timer loaded active waiting not a service",
    "onspot-ship-1234567890123.service loaded active running 13 digits",
    "",
  ].join("\n") };
  assert.deepEqual(await releasing(), new Set([12, 7]));
  answer = { error: new Error("Failed to connect to bus"), stdout: "" };
  await assert.rejects(releasing(), /Failed to connect to bus/);
  assert.equal(calls.length, 3);
});
