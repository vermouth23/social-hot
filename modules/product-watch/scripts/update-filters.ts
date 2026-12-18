import { closeDb, sql } from "@aihot/backend/db";
import { baijingWords, filterSourceIds, productWatchWords } from "../filters.ts";

try {
  await sql.begin(async tx => {
    for (const id of filterSourceIds) {
      const [row] = await tx<{ config: { ingestNoiseFilter?: { requireAnyMatch?: string[] } } }[]>`
        SELECT config FROM sources WHERE id = ${id} FOR UPDATE`;
      const filter = row?.config.ingestNoiseFilter;
      if (!row || !filter || !Array.isArray(filter.requireAnyMatch)) {
        throw new Error(`${id} 缺少 requireAnyMatch，未更新任何信源`);
      }
      const required = id === "json-baijing" ? [...productWatchWords, ...baijingWords] : productWatchWords;
      const missing = required.filter(word => !filter.requireAnyMatch!.includes(word));
      if (!missing.length) continue;
      const words = [...filter.requireAnyMatch, ...missing];
      await tx`UPDATE sources SET config = jsonb_set(config, '{ingestNoiseFilter,requireAnyMatch}', ${tx.json(words)}) WHERE id = ${id}`;
    }
  });
  console.log("三个信源的过滤词已核对并补齐");
} catch {
  console.error("过滤词更新失败。请检查数据库连接和三个信源的 requireAnyMatch 配置。");
  process.exitCode = 1;
} finally {
  await closeDb();
}
