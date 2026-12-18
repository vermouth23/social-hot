import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "@aihot/backend/config";
import { guardedFetch } from "@aihot/backend/lib/http-fetch";
import { watchPaths, type WatchPath } from "./paths.ts";
import { hash, parseAppStore, parseHelp, parseLookup, parsePlay, parseTiers } from "./parsers.ts";
import { advanceSnapshot, missingListing, type Facts, type Observation, type Snapshot } from "./snapshots.ts";

export function readObservation(path: WatchPath, status: number, body: string): Observation {
  if (status !== 200) return { status: `HTTP ${status}`, facts: null };
  let facts: Facts;
  switch (path.kind) {
    case "app-store":
      facts = { kind: "app-store", value: parseAppStore(body, path.id!) };
      break;
    case "lookup": {
      const lookup = parseLookup(body, path.id!);
      if (!lookup.release) return { status: `HTTP 200，Lookup resultCount=${lookup.count}`, facts: null };
      return { status: `HTTP 200，Lookup resultCount=${lookup.count}`, facts: { kind: "lookup", value: lookup } };
    }
    case "play":
      facts = { kind: "play", value: parsePlay(body, path.id!) };
      break;
    case "tiers":
      facts = { kind: "tiers", value: parseTiers(body) };
      break;
    case "section":
    case "article":
      facts = { kind: "help", value: parseHelp(body, path) };
      break;
  }
  return { status: "HTTP 200，可解析", facts };
}

async function fetchPath(path: WatchPath) {
  const response = await guardedFetch(path.url, {
    timeoutMs: 15_000,
    maxRedirects: 0,
    headers: { "accept-language": "en-US,en;q=0.9" },
  });
  return { status: response.status, body: response.text() };
}

type WatchItem = ReturnType<typeof advanceSnapshot>["items"][number];

interface RunOptions {
  directory?: string;
  paths?: readonly WatchPath[];
  request?: typeof fetchPath;
  ingest: (source: WatchPath, items: WatchItem[]) => Promise<void>;
}

export async function runWatch({
  directory = join(config.dataDir, "product-watch"), paths = watchPaths, request = fetchPath, ingest,
}: RunOptions) {
  await mkdir(directory, { recursive: true });
  const iosVersions = new Map<string, string>();
  const results = [];
  for (const path of paths) {
    if (results.length && request === fetchPath) await delay(750);
    const filename = join(directory, `${path.sourceId}-${hash(path.url).slice(0, 16)}.json`);
    const previous = await readFile(filename, "utf8").then(
      data => JSON.parse(data) as Snapshot,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    const response = await request(path).catch(() => ({ status: 0, body: "" }));
    let observation: Observation;
    let error: string | undefined;
    try {
      observation = response.status === 0 ? { status: "请求失败", facts: null } : readObservation(path, response.status, response.body);
    } catch (cause) {
      observation = { status: `HTTP ${response.status}，无法解析`, facts: null };
      // JSON parser errors can contain response text. Keep diagnostics to our fixed field checks.
      if (cause instanceof Error && /^(App Store|Lookup|Google Play|Tinder|Zendesk) /.test(cause.message)) error = cause.message;
    }
    if (observation.facts?.kind === "app-store") iosVersions.set(path.sourceId, observation.facts.value.current.version);
    else if (path.kind === "app-store" && previous?.facts?.kind === "app-store") {
      iosVersions.set(path.sourceId, previous.facts.value.current.version);
    }

    const { next, items } = advanceSnapshot(path, previous, observation, new Date().toISOString(), iosVersions.get(path.sourceId));
    const missing = path.listing && missingListing(observation.status);
    if (!observation.facts && !missing) error ??= observation.status;
    const observedListing = path.listing && (previous || missing);
    if (observation.facts || observedListing) {
      if (items.length) await ingest(path, items);
      if (next.revision !== previous?.revision) {
        const pending = `${filename}.tmp`;
        await writeFile(pending, JSON.stringify(next));
        await rename(pending, filename);
      }
    }
    results.push({ sourceId: path.sourceId, url: path.url, status: observation.status, error, events: items.length, baseline: !previous && Boolean(observation.facts || observedListing),
      lookupLag: observation.facts?.kind === "lookup" && iosVersions.has(path.sourceId) &&
        iosVersions.get(path.sourceId) !== observation.facts.value.release?.version
        ? { listing: iosVersions.get(path.sourceId), lookup: observation.facts.value.release?.version } : undefined });
  }
  return results;
}
