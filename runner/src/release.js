// The release unit of a pin (docs/protocol.md, `pins ship`, and Auto-fix runner, item 10). `pins ship` hands the
// gate, the merge and the staging release to the transient unit onspot-ship-<id>.service, and the session ends. While
// that unit runs, the pin waits for it: the unit closes the pin, or writes on the pin why it did not.
import { execFile } from "node:child_process";

const RUNNING = new Set(["active", "activating", "deactivating", "reloading"]);

/** (pinId) => Promise<boolean>: true while the release unit of the pin runs. It rejects when systemctl fails, so a
 *  host problem never counts as "no unit" (a second session on the pin). run is execFile. */
export const systemRelease = ({ run = execFile } = {}) => (id) => new Promise((resolve, reject) => {
  if (!Number.isSafeInteger(id) || id < 1) { reject(new Error("Invalid pin id")); return; }
  run("/usr/bin/systemctl", ["show", "--property=ActiveState", "--value", `onspot-ship-${id}.service`], { timeout: 10_000 },
    (error, stdout) => (error ? reject(error) : resolve(RUNNING.has(String(stdout).trim()))));
});
