import { createHash } from "node:crypto";
import { parseHTML } from "linkedom";
import type { WatchPath } from "./paths.ts";

export function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export interface Release {
  version: string;
  date: string | null;
  notes: string | null;
}

export interface AppStore {
  current: Release;
  history: Release[];
  purchases: { name: string; price: string }[];
}

export interface Lookup {
  count: number;
  release: Release | null;
}

export interface Play {
  updatedOn: string;
  version?: string | null;
  price?: string | null;
  title?: string | null;
  notes: string | null;
  descriptionHash: string;
}

export interface HelpArticle {
  id: string;
  title: string;
  editedAt: string | null;
  bodyHash: string;
  url: string;
}

interface AppleRelease {
  primarySubtitle?: string;
  secondarySubtitle?: string;
  text?: string;
}

function parseRelease(item: AppleRelease): Release {
  const version = item.primarySubtitle?.match(/^(?:Version )?(\d[\w.+-]*)$/)?.[1];
  const date = Date.parse(item.secondarySubtitle ?? "");
  if (!version || !Number.isFinite(date)) throw new Error("App Store 版本或日期无法识别");
  return { version, date: new Date(date).toISOString(), notes: item.text?.trim() ?? null };
}

export function parseAppStore(html: string, id: string): AppStore {
  const { document } = parseHTML(html);
  const script = document.querySelector("#serialized-server-data")?.textContent;
  if (!script) throw new Error("App Store 缺少商品数据");
  interface ApplePage {
    lockup?: { adamId?: string; offerDisplayProperties?: { hasInAppPurchases?: boolean } };
    shelfMapping?: {
      mostRecentVersion?: { items: AppleRelease[]; seeAllAction?: { pageData?: { shelves?: { items: AppleRelease[] }[] } } };
      information?: { items: { title: string; items: { $kind?: string; leadingText?: string; trailingText?: string }[] }[] };
    };
  }
  const app = (JSON.parse(script) as { data?: { data: ApplePage }[] }).data?.find(entry => entry.data.lockup?.adamId === id)?.data;
  const shelf = app?.shelfMapping;
  const current = shelf?.mostRecentVersion?.items[0];
  const history = shelf?.mostRecentVersion?.seeAllAction?.pageData?.shelves?.[0]?.items;
  const information = shelf?.information?.items;
  if (!app || !current || !information) throw new Error("App Store 商品结构无法识别");
  const rows = information.find(item => item.title === "In-App Purchases")?.items;
  if (!rows && app.lockup?.offerDisplayProperties?.hasInAppPurchases) throw new Error("App Store 显示有内购但缺少样例结构");
  const purchases = (rows ?? []).filter(row => row.$kind !== "button").map(row => {
    if (!row.leadingText || !row.trailingText) throw new Error("App Store 内购名称或标价无法识别");
    return { name: row.leadingText.trim(), price: row.trailingText.trim() };
  });
  return { current: parseRelease(current), history: (history ?? [current]).slice(0, 25).map(parseRelease), purchases };
}

export function parseLookup(json: string, id: string): Lookup {
  const { resultCount, results } = JSON.parse(json) as {
    resultCount: number;
    results: { trackId: number; version?: string; currentVersionReleaseDate?: string; releaseNotes?: string }[];
  };
  if (!Array.isArray(results) || resultCount !== results.length) throw new Error("Lookup 缺少有效的 resultCount");
  if (resultCount === 0) return { count: 0, release: null };
  const item = results.find(row => String(row.trackId) === id);
  if (!item?.version) throw new Error("Lookup 缺少指定商品的版本");
  return { count: resultCount, release: { version: item.version, date: item.currentVersionReleaseDate ?? null, notes: item.releaseNotes?.trim() ?? null } };
}

export function parsePlay(html: string, id: string): Play {
  const { document } = parseHTML(html);
  const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href");
  if (!canonical || new URL(canonical).searchParams.get("id") !== id) throw new Error("Google Play 缺少指定商品");
  const headings = [...document.querySelectorAll("h2")];
  const section = (pattern: RegExp) => headings.find(h => pattern.test(clean(h.textContent)))?.closest("header")?.nextElementSibling;
  const about = section(/^About this app$/i);
  const updatedOn = [...(about?.querySelectorAll("div") ?? [])]
    .find(el => !el.children.length && clean(el.textContent) === "Updated on")?.nextElementSibling?.textContent.trim();
  const description = about?.querySelector("[data-g-id]")?.textContent;
  const notes = section(/^What['’]s new$/i)?.textContent;
  if (!updatedOn || !description) throw new Error("Google Play 缺少 Updated on 或商品简介");
  const field = (label: string) => [...document.querySelectorAll("div,span")]
    .find(el => !el.children.length && clean(el.textContent) === label)?.nextElementSibling?.textContent;
  const versionField = document.querySelector('[itemprop="softwareVersion"]');
  const version = versionField?.getAttribute("content") || versionField?.textContent || field("Current Version");
  const price = field("In-app purchases") || field("In-app products");
  const title = document.querySelector("h1")?.textContent;
  return { updatedOn, notes: notes ? clean(notes) : null, descriptionHash: hash(clean(description)),
    version: version ? clean(version) : null, price: price && /\d/.test(price) ? clean(price) : null, title: title ? clean(title) : null };
}

export function parseTiers(html: string): string {
  const { document } = parseHTML(html);
  const main = document.querySelector("main");
  if (!main || !/Subscription Tiers/i.test(document.title) || !main.querySelector("h1")) {
    throw new Error("Tinder 订阅档位页面无法识别");
  }
  for (const el of main.querySelectorAll("script,style,nav,[role=dialog]")) el.remove();
  return hash(clean(main.textContent));
}

export function parseHelp(json: string, path: WatchPath): HelpArticle[] {
  interface Article {
    id?: number;
    section_id?: number;
    title?: string;
    body?: string;
    edited_at?: string | null;
    html_url?: string;
  }
  const data = JSON.parse(json) as { articles?: Article[]; article?: Article; next_page?: string; links?: { next?: string }; meta?: { has_more?: boolean } };
  const section = path.kind === "section";
  const records = section ? data.articles : data.article && [data.article];
  if (!Array.isArray(records) || data.next_page || data.links?.next || data.meta?.has_more) {
    throw new Error("Zendesk 响应无法识别或超出已确认的单页范围");
  }
  return records.map(article => {
    if (!article.id || String(section ? article.section_id : article.id) !== path.id ||
        !article.title || typeof article.body !== "string" || !article.html_url) {
      throw new Error("Zendesk 文章字段或所属栏目无法识别");
    }
    const url = new URL(article.html_url);
    if (url.origin !== new URL(path.url).origin || !url.pathname.startsWith(`/hc/en-us/articles/${article.id}`) ||
        !/^(?:-|\/|$)/.test(url.pathname.slice(`/hc/en-us/articles/${article.id}`.length))) {
      throw new Error("Zendesk 原文地址与已确认的文章不符");
    }
    return { id: String(article.id), title: clean(article.title), editedAt: article.edited_at ?? null, bodyHash: hash(article.body), url: url.href };
  }).sort((a, b) => a.id.localeCompare(b.id));
}
