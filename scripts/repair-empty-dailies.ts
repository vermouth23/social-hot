// Explicit correction only. Preserve manual revisions and never replace a quiet issue with another.
import { closeDb, sql } from "@aihot/backend/db";
import { composeDaily } from "@aihot/backend/reports/compose";
import { dailyEdition } from "@aihot/backend/reports/edition";

try {
  const empty = await sql<{ key: string; window_start: Date; window_end: Date }[]>`
    SELECT key, window_start, window_end FROM reports
    WHERE kind = 'daily' AND revision = 1 AND content->'metrics'->>'totalEvents' = '0' ORDER BY key`;
  for (const issue of empty) {
    const edition = await dailyEdition(issue.key, issue.window_start, issue.window_end);
    if (edition.entries.length) console.log(await composeDaily(issue.key, "补入原刊遗漏的公开动态"));
  }
} catch {
  console.error("Daily repair failed. Check database availability and rerun.");
  process.exitCode = 1;
} finally {
  await closeDb();
}
