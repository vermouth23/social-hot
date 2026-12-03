export type PathKind = "app-store" | "lookup" | "play" | "tiers" | "section" | "article";

export interface WatchPath {
  sourceId: string;
  product: string;
  label: string;
  kind: PathKind;
  url: string;
  id?: string;
  listing?: boolean;
}

const paths: WatchPath[] = [];

function stores(product: string, id: string, slug: string, app: string) {
  const sourceId = `watch-${product.toLowerCase()}`;
  const listing = product === "Azar";
  paths.push(
    { sourceId: `${sourceId}-ios`, product, label: "App Store US", kind: "app-store", id, listing,
      url: `https://apps.apple.com/us/app/${slug}/id${id}` },
    { sourceId: `${sourceId}-ios`, product, label: "App Store US", kind: "lookup", id, listing,
      url: `https://itunes.apple.com/lookup?id=${id}&country=us` },
    { sourceId: `${sourceId}-android`, product, label: "Google Play US", kind: "play", id: app, listing,
      url: `https://play.google.com/store/apps/details?id=${app}&hl=en_US&gl=US` },
  );
}

function help(product: string, host: string, sections: string[], articles: string[]) {
  const base = `https://${host}/api/v2/help_center/en-us`;
  const source = { sourceId: `watch-${product.toLowerCase()}-help`, product, label: "帮助中心" };
  for (const id of sections) paths.push({ ...source, kind: "section", id, url: `${base}/sections/${id}/articles.json` });
  for (const id of articles) paths.push({ ...source, kind: "article", id, url: `${base}/articles/${id}.json` });
}

stores("Tinder", "547702041", "tinder-dating-app-date-chat", "com.tinder");
stores("Hinge", "595287172", "hinge-dating-app-match-date", "co.hinge.app");
stores("Azar", "972558973", "azar-video-chat-meet-friends", "com.azarlive.android");
paths.push({ sourceId: "watch-tinder-subscription-tiers", product: "Tinder", label: "官网", kind: "tiers",
  url: "https://tinder.com/feature/subscription-tiers/" });
help("Tinder", "www.help.tinder.com", ["115001014406", "360006566172"], []);
help("Hinge", "help.hinge.co", ["36232243999379"], ["36311764345107", "13721759938835"]);
help("Azar", "help.azarlive.com", ["360000060013"], ["55979378092441", "56115920982297", "63459302679321", "56054647135001"]);

export const watchPaths: readonly WatchPath[] = paths;
