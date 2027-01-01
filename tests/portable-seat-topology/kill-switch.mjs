// The fixture kill switch: engaged while a file named "kill" exists in the
// control directory, and whenever that directory cannot be read. Read on every
// call, outside the database, with no cache.
import { readdirSync } from "node:fs";

export function fileKillSwitch(directory) {
  if (typeof directory !== "string" || !directory.startsWith("/")) throw new TypeError("An absolute control directory is required");
  return () => {
    try {
      return readdirSync(directory).includes("kill");
    } catch {
      return true;
    }
  };
}
