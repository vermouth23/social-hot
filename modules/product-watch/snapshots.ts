import type { WatchPath } from "./paths.ts";
import { hash, type AppStore, type HelpArticle, type Lookup, type Play } from "./parsers.ts";

export type Facts =
  | { kind: "app-store"; value: AppStore }
  | { kind: "lookup"; value: Lookup }
  | { kind: "play"; value: Play }
  | { kind: "tiers"; value: string }
  | { kind: "help"; value: HelpArticle[] };

export interface Observation {
  status: string;
  facts: Facts | null;
}

export interface Snapshot extends Observation {
  revision: number;
  missing?: number;
  pendingTiers?: string[];
  multiPriceNames?: string[];
}

function changed(before: unknown, after: unknown): boolean {
  return JSON.stringify(before) !== JSON.stringify(after);
}

interface Change {
  kind: string;
  label: string;
  summary: string;
  url?: string;
  editedAt?: string | null;
}

function helpChanges(before: HelpArticle[], after: HelpArticle[]): Change[] {
  const old = new Map(before.map(article => [article.id, article]));
  const changes: Change[] = [];
  for (const article of after) {
    const previous = old.get(article.id);
    old.delete(article.id);
    if (previous?.title === article.title && previous.bodyHash === article.bodyHash) continue;
    const fields = [
      previous && previous.title !== article.title ? `标题原为「${previous.title}」` : "",
      previous?.bodyHash !== article.bodyHash ? "正文哈希变化" : "",
    ].filter(Boolean);
    changes.push({ kind: "help", label: `${previous ? "更新" : "新增"}「${article.title}」`,
      summary: previous ? fields.join("，") : "监控范围内新增文章",
      url: article.url, editedAt: article.editedAt });
  }
  for (const article of old.values()) {
    changes.push({ kind: "help", label: `移出监控栏目「${article.title}」`, summary: "本次栏目返回的文章中未见该条目", url: article.url });
  }
  return changes;
}

export function missingListing(status: string): boolean {
  return /^HTTP (404|410)$|^HTTP 200，Lookup resultCount=0$/.test(status);
}

// Top IAP is a sample. A name can represent multiple durations or offers, with no SKU identifier.
function offers(items: AppStore["purchases"]) {
  const prices = new Map<string, Set<string>>();
  for (const item of items) {
    const name = item.name.toLowerCase().replace(/\s+/g, " ").trim();
    if (!prices.has(name)) prices.set(name, new Set());
    prices.get(name)!.add(item.price);
  }
  const tiers = [...prices.keys()].filter(name => /subscription|membership|premium|platinum|gold|plus|supreme|hinge(\+|x|one)|tinder select|会员|订阅/.test(name)).sort();
  return { prices, tiers };
}

function purchaseChanges(a: AppStore, b: AppStore, before: Snapshot, next: Snapshot): string[] {
  const old = offers(a.purchases), current = offers(b.purchases);
  const changes: string[] = [];
  // A later subset may contain just one of several known prices for the same display name.
  const ambiguous = new Set(before.multiPriceNames);
  for (const [name, prices] of [...old.prices, ...current.prices]) if (prices.size > 1) ambiguous.add(name);
  if (ambiguous.size) next.multiPriceNames = [...ambiguous].sort();
  for (const [name, prices] of current.prices) {
    const prior = old.prices.get(name);
    if (prior && !ambiguous.has(name) && !prior.has([...prices][0]!)) {
      changes.push(`${name} 标价 ${[...prior][0]} → ${[...prices][0]}`);
    }
  }
  // Keep the confirmed names through one rotation. Two matching samples confirm a tier change.
  const confirmed = before.pendingTiers ?? old.tiers;
  if (changed(confirmed, current.tiers)) {
    if (changed(old.tiers, current.tiers)) next.pendingTiers = confirmed;
    else {
      for (const name of current.tiers) if (!confirmed.includes(name)) changes.push(`样例新增订阅档位 ${name}`);
      for (const name of confirmed) if (!current.tiers.includes(name)) changes.push(`样例不再展示订阅档位 ${name}`);
    }
  }
  return changes;
}

function noteSummary(notes: string | null): string {
  return notes ? `新说明摘录：${notes.replace(/\s+/g, " ").slice(0, 180)}` : "本次未展示更新说明";
}

export function advanceSnapshot(
  path: WatchPath, before: Snapshot | null, observation: Observation, now: string, iosVersion?: string,
) {
  const facts = observation.facts ?? before?.facts ?? null;
  const next: Snapshot = { status: observation.status, facts, revision: (before?.revision ?? 0) + 1 };
  const changes: Change[] = [];
  const old = before?.facts;
  const current = observation.facts;
  let version = iosVersion;
  if (facts?.kind === "app-store") version = facts.value.current.version;
  if (path.listing) {
    const confirmed = before?.missing === 2;
    if (missingListing(observation.status)) {
      next.missing = Math.min(2, (before?.missing ?? 0) + 1);
      if (!confirmed && next.missing === 2 && old) {
        changes.push({ kind: "listing", label: "在架状态变化", summary: `连续两次确认未上架（${observation.status}）` });
      }
    } else if (!current) {
      // A failed observation interrupts a pending streak, never a confirmed delisting.
      if (confirmed) next.missing = 2;
      if (before) next.status = before.status;
    } else if (confirmed) {
      changes.push({ kind: "listing", label: "在架状态变化", summary: `连续两次确认未上架后恢复在架（${observation.status}）` });
    }
  }
  if (!current && before?.pendingTiers) next.pendingTiers = before.pendingTiers;
  if (!current && before?.multiPriceNames) next.multiPriceNames = before.multiPriceNames;
  if (current?.kind === "app-store" && old?.kind === "app-store") {
    const a = old.value, b = current.value;
    const summary: string[] = [];
    if (a.current.version !== b.current.version) summary.push(`版本 ${a.current.version} → ${b.current.version}`);
    if (a.current.date !== b.current.date) summary.push(`商品页发布日期 ${a.current.date} → ${b.current.date}`);
    if (a.current.notes !== b.current.notes) summary.push(noteSummary(b.current.notes));
    if (changed(a.history, b.history)) summary.push(`版本历史窗口变化（${a.history.length} → ${b.history.length} 条）`);
    if (summary.length) changes.push({ kind: "release", label: "版本与更新说明变化", summary: summary.join("。") });
    const purchases = purchaseChanges(a, b, before!, next);
    if (purchases.length) changes.push({ kind: "iap", label: "内购样例变化", summary: purchases.join("。") });
  }
  if (current?.kind === "lookup" && old?.kind === "lookup" && current.value.release && old.value.release && changed(old.value.release, current.value.release)) {
    const a = old.value.release, b = current.value.release;
    const lag = version && version !== b.version ? `。商品页最新版本为 ${version}，与 Lookup 存在时差` : "";
    const notes = a.notes !== b.notes ? `。${noteSummary(b.notes)}` : "";
    changes.push({ kind: "lookup", label: "Lookup 版本记录变化",
      summary: `Lookup ${a.version}（${a.date}）→ ${b.version}（${b.date}）${lag}${notes}` });
  }
  if (current?.kind === "play" && old?.kind === "play") {
    const a = old.value, b = current.value;
    const summary: string[] = [];
    version = b.version ?? undefined;
    if (a.version && b.version && a.version !== b.version) summary.push(`版本 ${a.version} → ${b.version}`);
    if (a.price && b.price && a.price !== b.price) summary.push(`内购价格 ${a.price} → ${b.price}`);
    if (a.title && b.title && a.title !== b.title) summary.push(`商品名称 ${a.title} → ${b.title}`);
    if (a.notes !== b.notes) summary.push(noteSummary(b.notes));
    if (a.descriptionHash !== b.descriptionHash) summary.push("商品简介正文变化");
    if (summary.length) changes.push({ kind: "release", label: "商店信息变化", summary: summary.join("。") });
  }
  if (current?.kind === "tiers" && old?.kind === "tiers" && current.value !== old.value) {
    changes.push({ kind: "tiers", label: "订阅档位说明变化", summary: "官方档位对比页正文哈希变化" });
  }
  if (current?.kind === "help" && old?.kind === "help") changes.push(...helpChanges(old.value, current.value));

  const items = changes.map(change => {
    const originalUrl = change.url ?? path.url;
    const url = new URL(originalUrl);
    // A retry of the same transition keeps its URL. A later reversal can recur as a new event.
    url.searchParams.set("socialhot_change", `${path.sourceId}-${change.kind}-${hash(JSON.stringify([path.url, next, originalUrl])).slice(0, 24)}`);
    const versionLabel = version ? ` ${version}` : path.kind === "play" ? "（版本号未公开）" :
      path.kind === "lookup" || path.kind === "app-store" ? "（商品页版本未知）" : "";
    return {
      title: `${path.product} ${path.label}${versionLabel} ${change.label}`,
      url: url.href,
      publishedAt: change.editedAt && Number.isFinite(Date.parse(change.editedAt)) ? change.editedAt : now,
      bodyText: `${change.summary}\n\n原文：${originalUrl}`,
      raw: { originalUrl, monitoredUrl: path.url, change: change.kind, editedAt: change.editedAt ?? null },
    };
  });
  if (before && !changed(before.facts, next.facts) && before.status === next.status &&
      before.missing === next.missing && !changed(before.pendingTiers, next.pendingTiers) &&
      !changed(before.multiPriceNames, next.multiPriceNames)) next.revision = before.revision;
  return { next, items };
}
