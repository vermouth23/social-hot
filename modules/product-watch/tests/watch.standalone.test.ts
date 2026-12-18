import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installModules } from "@aihot/backend/modules";
import { normalizeStructure, StructureSchema, type AnalyzeInputArticle } from "@aihot/backend/editorial/analyze";
import { noiseFiltered } from "@aihot/backend/sources/filters";
import type { SourceRow } from "@aihot/backend/sources/types";
import sources from "../../../industry/sources.json" with { type: "json" };
import { baijingWords, filterSourceIds, productWatchWords } from "../filters.ts";
import { readObservation, runWatch } from "../monitor.ts";
import { watchPaths } from "../paths.ts";
import { productWatch } from "../server.ts";
import { advanceSnapshot, type Snapshot } from "../snapshots.ts";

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

test("only two consecutive clean misses change the listing, including across worker restarts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "product-watch-listing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const recorded: string[] = [];
  async function run(status: number, body = apple("7.16.0")) {
    const [result] = await runWatch({ directory, paths: [app],
      request: async () => { if (!status) throw new Error("timeout"); return { status, body }; },
      ingest: async (_, items) => { recorded.push(...items.map(item => item.bodyText)); } });
    return result!;
  }
  await run(200);
  for (const status of [0, 403, 503, 200]) {
    assert.ok((await run(status, "unparseable")).error);
    await run(200);
  }
  await run(404);
  await run(0);
  await run(404);
  assert.deepEqual(recorded, []);
  await run(410);
  await run(404);
  await run(0);
  assert.equal(recorded.length, 1);
  assert.match(recorded[0]!, /连续两次/);
  await run(200);
  await run(200);
  assert.equal(recorded.length, 2);
  assert.match(recorded[1]!, /恢复在架/);
});

test("Lookup zero counts require confirmation and a legacy request failure is not a delisting", () => {
  const missing = readObservation(lookup, 200, '{"resultCount":0,"results":[]}');
  const found = readObservation(lookup, 200, '{"resultCount":1,"results":[{"trackId":972558973,"version":"7.15.0"}]}');
  const initial = advanceSnapshot(lookup, { ...found, status: "请求失败", revision: 1 }, found, now);
  assert.equal(initial.items.length, 0);
  const once = advanceSnapshot(lookup, initial.next, missing, now);
  assert.equal(once.items.length, 0);
  assert.equal(advanceSnapshot(lookup, once.next, found, now).items.length, 0);
  assert.equal(advanceSnapshot(lookup, once.next, missing, now).items.length, 1);
});

test("IAP rotation is silent, stable subscription tier additions and removals are reported once", () => {
  let previous: Snapshot | null = null;
  function sample(...names: string[]) {
    const observation = readObservation(app, 200, apple("7.1"));
    assert.ok(observation.facts?.kind === "app-store");
    observation.facts.value.purchases = names.map(pair => {
      const [name, price] = pair.split(":");
      return { name: name!, price: price! };
    });
    const { next, items } = advanceSnapshot(app, previous, observation, now);
    previous = next;
    return items.map(item => item.bodyText);
  }
  const gold = "Tinder Gold:$9", plus = "Tinder Plus:$4", other = "Tinder Gold:$19";
  assert.deepEqual(sample(gold, plus, other), []);
  assert.deepEqual(sample(other, gold, plus), []);
  assert.deepEqual(sample(gold, "Boost:$3"), []);
  assert.deepEqual(sample(gold, plus, other), []);
  assert.deepEqual(sample(gold, other), []);
  assert.match(sample(other, gold)[0]!, /不再展示订阅档位 tinder plus/);
  assert.deepEqual(sample(gold, plus), []);
  assert.match(sample(gold, plus)[0]!, /新增订阅档位 tinder plus/);
  assert.deepEqual(sample(plus, gold), []);
  assert.deepEqual(sample(other, plus), [], "one of several previously observed prices rotated in");
});

test("Play ignores update dates but retains substantive changes", () => {
  const html = `<link rel="canonical" href="${play.url}"><h1>Azar</h1>
    <section><header><h2>About this app</h2></header><div><div data-g-id="description">Synthetic description</div>
    <div><div>Updated on</div><div>Dec 2, 2026</div></div></div></section>
    <div>Current Version</div><div>7.1</div><div>In-app purchases</div><div>$1–$9</div>`;
  const before = advanceSnapshot(play, null, readObservation(play, 200, html), now);
  const update = (next: string) => advanceSnapshot(play, before.next, readObservation(play, 200, next), now).items;
  assert.deepEqual(update(html.replace("Dec 2", "Dec 3")), []);
  for (const text of ["Synthetic description", "7.1", "$1–$9", "Azar"]) {
    assert.equal(update(html.replace(text, text + " updated")).length, 1);
  }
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
  const official = { ...diff.items[0]!, source: { firstParty: true, kind: "external", tags: ["product-watch"] } };
  const confirm = productWatch.editorial!.confirmedUpdate!;
  assert.ok(confirm(official));
  assert.ok(!confirm({ ...official, url: official.url.replace("help.hinge.co", "example.org") }));
  assert.ok(!confirm({ ...official, source: { ...official.source, tags: [] } }));
  assert.throws(() => readObservation(help, 200, doc("<p>old</p>", now).replace(help.id!, "123")), /Zendesk/);
});

test("a confirmed official tier page edit establishes an occurrence, without inventing a price change", t => {
  installModules([productWatch]);
  t.after(() => installModules([]));
  const tiers = watchPaths.find(path => path.kind === "tiers")!;
  const page = (text: string) => readObservation(tiers, 200, `<html><head><title>Subscription Tiers</title></head><body><main><h1>Tinder</h1>${text}</main></body></html>`);
  const before = advanceSnapshot(tiers, null, page("Gold"), now);
  const [change] = advanceSnapshot(tiers, before.next, page("Gold and Plus"), now).items;
  const article: AnalyzeInputArticle = { ...change!, id: "tiers", revision: 1, author: null, publishedAt: null,
    media: [], xPost: null, excerpt: null, source: { name: "Tinder 官网", firstParty: true, tier: "T1", kind: "external", tags: ["product-watch"] } };
  const unknown = StructureSchema.parse({ scope: "unknown", fact: null });
  const normalized = normalizeStructure(unknown, article);
  assert.equal(normalized.scope, "single");
  assert.equal(normalized.fact, null);
  assert.equal(normalizeStructure(unknown, { ...article, url: "https://example.org" }).scope, "unknown");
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

test("Baijing matches domain terms in either headline or synopsis without broad financial keywords", () => {
  const source = sources.sources.find(row => row.id === "json-baijing") as unknown as SourceRow;
  assert.ok(baijingWords.every(word => source.config.ingestNoiseFilter!.requireAnyMatch!.includes(word)));
  for (const title of ["随机社交在东南亚增长", "语聊房出海", "Grindr 发布财报", "AI 陪伴新品榜"]) {
    assert.equal(noiseFiltered({ title, url: "https://example.com" }, source), false);
    assert.equal(noiseFiltered({ title: "本周收入", excerpt: title, url: "https://example.com" }, source), false);
  }
  assert.equal(noiseFiltered({ title: "游戏行业收入与价格变化", url: "https://example.com" }, source), true);
});
