import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { noiseFiltered } from "@aihot/backend/sources/filters";
import type { SourceRow } from "@aihot/backend/sources/types";
import sources from "../../../industry/sources.json" with { type: "json" };
import { filterSourceIds, productWatchWords } from "../filters.ts";
import { readObservation, runWatch } from "../monitor.ts";
import { watchPaths } from "../paths.ts";
import { advanceSnapshot } from "../snapshots.ts";

const app = watchPaths.find(path => path.product === "Azar" && path.kind === "app-store")!;
const play = watchPaths.find(path => path.product === "Azar" && path.kind === "play")!;
const lookup = watchPaths.find(path => path.product === "Azar" && path.kind === "lookup")!;
const help = watchPaths.find(path => path.product === "Hinge" && path.kind === "article")!;
const now = "2026-12-03T12:00:00Z";

function apple(version: string, price = "$1.99") {
  const release = { primarySubtitle: `Version ${version}`, secondarySubtitle: "2026-12-02T01:00:00Z", text: "Synthetic release notes" };
  const data = {
    lockup: { adamId: "972558973" },
    shelfMapping: {
      mostRecentVersion: { items: [release], seeAllAction: { pageData: { shelves: [{ items: [{ ...release, primarySubtitle: version }, { ...release, primarySubtitle: "6.0" }] }] } } },
      information: { items: [{ title: "In-App Purchases", items: [
        { $kind: "textPair", leadingText: "Gem Package", trailingText: price },
        { $kind: "button" },
      ] }] },
    },
  };
  return `<script id="serialized-server-data">${JSON.stringify({ data: [{ data }] })}</script>`;
}

test("store baseline and repeated observations are silent, a version-only change and an IAP change are distinct", async t => {
  const directory = await mkdtemp(join(tmpdir(), "product-watch-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let body = apple("7.0");
  const recorded: { title: string; url: string; bodyText: string }[] = [];
  let failing = false;
  const run = () => runWatch({
    directory, paths: [app],
    request: async () => ({ status: 200, body }),
    ingest: async (_path, items) => {
      recorded.push(...items);
      if (failing) throw new Error("simulated ingest interruption");
    },
  });
  assert.equal((await run())[0]?.baseline, true);
  assert.equal((await run())[0]?.events, 0);
  assert.equal(recorded.length, 0);
  body = apple("7.1");
  failing = true;
  await assert.rejects(run, /ingest interruption/);
  failing = false;
  await run();
  assert.match(recorded[0]!.title, /Azar App Store US 7\.1/);
  assert.equal(recorded[0]!.url, recorded[1]!.url);
  assert.equal((await run())[0]?.events, 0);

  body = apple("7.1", "$2.99");
  await run();
  const iap = recorded.at(-1)!;
  assert.match(iap.title, /7\.1 内购样例变化/);
  assert.match(iap.bodyText, /\$1\.99.*\$2\.99/);
  assert.ok(iap.bodyText.includes(app.url));
  assert.notEqual(iap.url, recorded[0]!.url);

  body = apple("7.1");
  await run();
  body = apple("7.1", "$2.99");
  await run();
  assert.notEqual(recorded.at(-1)!.url, iap.url);
});

test("Azar listing parse failure and recovery are separate from version and IAP facts", () => {
  const listed = readObservation(app, 200, apple("7.16.0"));
  const baseline = advanceSnapshot(app, null, listed, now);
  assert.equal(baseline.items.length, 0);
  const blocked = advanceSnapshot(app, baseline.next, { status: "HTTP 200，无法解析", facts: null }, now);
  assert.match(blocked.items[0]!.title, /7\.16\.0 在架状态变化/);
  assert.equal(blocked.items.length, 1);
  const restored = advanceSnapshot(app, blocked.next, listed, now);
  assert.match(restored.items[0]!.title, /在架状态变化/);
  assert.notEqual(restored.items[0]!.url, blocked.items[0]!.url);

  const missing = readObservation(lookup, 200, '{"resultCount":0,"results":[]}');
  const empty = advanceSnapshot(lookup, null, missing, now);
  const found = readObservation(lookup, 200, '{"resultCount":1,"results":[{"trackId":972558973,"version":"7.15.0"}]}');
  const recovered = advanceSnapshot(lookup, empty.next, found, now, "7.16.0");
  assert.match(recovered.items[0]!.bodyText, /resultCount=0.*resultCount=1/);
});

test("Play dates stay as observed and release notes can be absent", () => {
  const html = (date: string) => `<link rel="canonical" href="${play.url}">
    <section><header><h2>About this app</h2></header><div><div data-g-id="description">Synthetic description</div>
    <div><div>Updated on</div><div>${date}</div></div></div></section>`;
  const before = advanceSnapshot(play, null, readObservation(play, 200, html("Dec 2, 2026")), now);
  const after = advanceSnapshot(play, before.next, readObservation(play, 200, html("Dec 3, 2026")), now);
  assert.match(after.items[0]!.title, /Google Play US（版本号未公开）/);
  assert.match(after.items[0]!.bodyText, /Dec 2, 2026 → Dec 3, 2026/);
});

test("Zendesk uses the selected article, body hashes and edited_at", () => {
  const original = `https://help.hinge.co/hc/en-us/articles/${help.id}-Test`;
  const edited = "2026-12-03T10:00:00Z";
  const doc = (body: string, updated_at: string) => JSON.stringify({ article: {
    id: Number(help.id), title: "Test benefits", body, edited_at: edited, updated_at, html_url: original,
  } });
  const baseline = advanceSnapshot(help, null, readObservation(help, 200, doc("<p>old</p>", now)), now);
  const same = advanceSnapshot(help, baseline.next, readObservation(help, 200, doc("<p>old</p>", edited)), now);
  assert.equal(same.items.length, 0);
  const diff = advanceSnapshot(help, same.next, readObservation(help, 200, doc("<p>changed</p>", now)), now);
  assert.match(diff.items[0]!.bodyText, /正文哈希变化/);
  assert.equal(diff.items[0]!.raw.originalUrl, original);
  assert.equal(diff.items[0]!.publishedAt, edited);
  assert.throws(() => readObservation(help, 200, doc("<p>old</p>", now).replace(help.id!, "123")), /Zendesk/);
});

test("product vocabulary recovers WHIF and unrelated outbound headlines still drop", () => {
  for (const id of filterSourceIds) {
    const source = sources.sources.find(row => row.id === id) as unknown as SourceRow;
    const words = source.config.ingestNoiseFilter!.requireAnyMatch!;
    assert.ok(productWatchWords.every(word => words.includes(word)));
    for (const word of ["价格", "功能", "改版", "付费", "订阅", "收入"]) assert.ok(!words.includes(word));
    const filtered = (title: string) => noiseFiltered({ title, url: "https://example.com" }, source);
    assert.equal(filtered("韩国 Bunkerkids 的 AI 恋爱应用 WHIF 在东南亚的增长与变现"), false);
    for (const title of ["跨境电商独立站如何做红人营销", "休闲游戏买量成本再创新高", "Shopify 黑五转化率报告", "东南亚物流时效对比"]) {
      assert.equal(filtered(title), true);
    }
  }
});
