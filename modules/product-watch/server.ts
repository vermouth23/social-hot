import { collectionEnabled } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { ingestItems, MAX_ITEMS } from "@aihot/backend/ingest/items";
import { defineServerModule } from "@aihot/backend/modules";
import { runWatch } from "./monitor.ts";
import { watchPaths } from "./paths.ts";

async function checkProducts() {
  const active = new Set<string>();
  const sources = new Map(watchPaths.map(path => [path.sourceId, path]));
  for (const [id, { product, label }] of sources) {
    const [source] = await sql<{ enabled: boolean }[]>`
      INSERT INTO sources (id, name, kind, config, tier, participation_mode, interval_minutes, enabled, health, tags)
      VALUES (${id}, ${product + " " + label}, 'external', '{}'::jsonb, 'T1', 'editorial', 60, true, 'ok', ${["product-watch"]})
      ON CONFLICT (id) DO UPDATE SET tier = 'T1', participation_mode = 'editorial'
        WHERE sources.kind = 'external'
      RETURNING enabled`;
    if (source?.enabled) active.add(id);
  }
  const results = await runWatch({
    paths: watchPaths.filter(path => active.has(path.sourceId)),
    ingest: async (path, items) => {
      for (let i = 0; i < items.length; i += MAX_ITEMS) {
        await ingestItems({ sourceId: path.sourceId, items: items.slice(i, i + MAX_ITEMS) }, { trustedBody: true });
      }
    },
  });
  // A source can have several paths. A successful sibling cannot clear a failed check.
  const degraded = [...new Set(results.filter(result => result.error).map(result => result.sourceId))];
  await sql`UPDATE sources SET health = CASE WHEN id = ANY(${degraded}::text[]) THEN 'degraded' ELSE 'ok' END
    WHERE id = ANY(${[...active]}::text[]) AND enabled AND kind = 'external'`;
  return { paths: results };
}

export const productWatch = defineServerModule({
  name: "product-watch",
  editorial: {
    confirmedUpdate({ source, url, title, bodyText }) {
      if (!source.firstParty || source.kind !== "external" || !source.tags?.includes("product-watch") || !bodyText) return false;
      const page = URL.parse(url);
      const change = page?.searchParams.get("socialhot_change");
      if (!page || !change) return false;
      return watchPaths.some(path => {
        if (page.origin !== new URL(path.url).origin) return false;
        if (path.kind === "tiers") return change.startsWith(`${path.sourceId}-tiers-`) && page.pathname === new URL(path.url).pathname;
        return (path.kind === "section" || path.kind === "article") && change.startsWith(`${path.sourceId}-help-`)
          && page.pathname.startsWith("/hc/en-us/articles/") && /帮助中心 (新增|更新)「/.test(title);
      });
    },
  },
  schedules: [{ name: "product-watch.check", cron: "23 * * * *", when: collectionEnabled, run: checkProducts }],
});
