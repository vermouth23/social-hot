// Queue failed articles through the same 30-day recovery path as the admin runs page.
import { closeDb } from "@aihot/backend/db";
import { requeueFailed } from "@aihot/backend/jobs/content";
import { stopBoss } from "@aihot/backend/jobs/queue";

try {
  const { requeued } = await requeueFailed(null);
  console.log(JSON.stringify({ requeued }));
} catch {
  console.error("Failed to schedule article recovery. Check database and worker availability.");
  process.exitCode = 1;
} finally {
  await stopBoss();
  await closeDb();
}
