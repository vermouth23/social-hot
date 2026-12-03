import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWatch } from "../monitor.ts";

// Probe all confirmed paths without opening a database or changing the worker's snapshots.
const directory = await mkdtemp(join(tmpdir(), "socialhot-product-watch-"));
try {
  console.table(await runWatch({ directory, ingest: async () => {} }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
