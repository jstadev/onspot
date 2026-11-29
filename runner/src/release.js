// The release unit of a pin (docs/protocol.md, `pins ship`, and Auto-fix runner, item 10). `pins ship` hands the
// gate, the merge and the staging release to the transient unit onspot-ship-<id>.service, and the session ends. While
// that unit runs, the pin waits for it: the unit closes the pin, or writes on the pin why it did not.
import { execFile } from "node:child_process";

// One systemctl call lists every running release unit: a watch of any number of waiting pins starts one process.
const ARGS = ["list-units", "onspot-ship-*", "--state=active,activating,deactivating,reloading", "--plain", "--no-legend"];
const NAME = /^\s*onspot-ship-([1-9][0-9]{0,11})\.service(?:\s|$)/;

/** () => Promise<Set<number>>: the pin ids whose release unit runs. It rejects when systemctl fails, so a host problem
 *  never counts as "no unit" (a second session on the pin). run is execFile. */
export const systemRelease = ({ run = execFile } = {}) => () => new Promise((resolve, reject) => {
  run("/usr/bin/systemctl", ARGS, { timeout: 10_000 }, (error, stdout) => {
    if (error) { reject(error); return; }
    resolve(new Set(String(stdout).split("\n").map((line) => Number(NAME.exec(line)?.[1])).filter(Boolean)));
  });
});
