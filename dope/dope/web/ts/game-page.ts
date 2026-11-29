import { icon } from "./icons_gen.js";
import S from "./i18nstrings.js";
// Game-page plumbing shared by od/si/host/viewer: the window globals contract
// (init payloads, menu chrome), route parsing, breadcrumbs, the menu jump/
// download mounts, the localStorage snapshot cache and the init/cache/fetch
// game-data loader.

// Page globals the bundle environment provides (menu.js's dopeMenu, the
// server-inlined __GAME_INIT__). Accessed via a structural cast so this module
// stays importable — and type-checkable — standalone.
export interface DopeMenuJump {
  label: string;
  href: string;
  title?: string;
  external?: boolean;
  icon?: string;
}

export interface DopeMenuExtra {
  label: string;
  href: string;
  title?: string;
  download?: boolean;
  icon?: string;
}

interface DopeMenuLike {
  setJump(jump: DopeMenuJump): void;
  setExtras?(items: DopeMenuExtra[]): void;
}

export interface GameInitLike {
  scheme?: unknown;
  state?: unknown;
  fest?: unknown;
  [key: string]: unknown;
}

interface PageGlobals {
  dopeMenu?: DopeMenuLike;
  __GAME_INIT__?: GameInitLike | null;
}

export interface GameVenue {
  id: number;
  title: string;
  gameLabel: string;
}

// gameVenue reads the venue off a game's init payload.
export function gameVenue(init: Record<string, unknown> | null | undefined): GameVenue | null {
  const v = init?.venue as GameVenue | undefined;
  return v && typeof v.id === "number" ? v : null;
}

// venuePageURL is a venue's page, its hosts' way to its teams and numbers.
export function venuePageURL(festID: string | number, venue: GameVenue): string {
  return `/fest/${festID}/venue/${venue.id}`;
}

export interface GameBreadcrumbsOptions {
  festTitle?: string;
  gameTitle?: string;
  currentTitle?: string;
  festHref?: string;
  gameHref?: string;
  // A Game of a synch fest sits under its venue's page, the host's way to the
  // venue's teams and numbers.
  venue?: GameVenue | null;
}

// renderGameBreadcrumbs paints the header path, mirroring the URL: 🏠, then one
// crumb per navigable prefix, ending in the page you are on as plain text. It
// emits the kit's .crumb classes, so it looks the same as the server-rendered
// pages' trail.
export function renderGameBreadcrumbs(root: HTMLElement | null | undefined, options: GameBreadcrumbsOptions = {}): void {
  if (!root) return;
  const festTitle = String(options.festTitle || S.screen.title.fest()).trim() || S.screen.title.fest();
  const gameTitle = String(options.gameTitle || S.screen.title.game()).trim() || S.screen.title.game();
  const currentTitle = String(options.currentTitle || "").trim();

  const trail: Array<{ text: string; href?: string; home?: boolean }> = [
    { text: "", href: "/", home: true },
  ];
  trail.push({ text: festTitle, href: options.festHref || "/" });
  let shownGame = gameTitle;
  if (options.venue && options.festHref) {
    trail.push({ text: options.venue.title, href: `${options.festHref}/venue/${options.venue.id}` });
    if (gameTitle === options.venue.title) shownGame = options.venue.gameLabel || gameTitle;
  }
  if (options.gameHref && currentTitle && currentTitle !== gameTitle) {
    trail.push({ text: shownGame, href: options.gameHref });
    trail.push({ text: currentTitle });
  } else {
    trail.push({ text: currentTitle && currentTitle !== gameTitle ? currentTitle : shownGame });
  }

  root.replaceChildren();
  trail.forEach((crumb, i) => {
    if (i > 0) root.appendChild(breadcrumbSeparator());
    const last = i === trail.length - 1;
    const node = document.createElement(crumb.href && !last ? "a" : "span");
    node.className = "crumb" + (crumb.home ? " crumb-home" : " u-clip-fade") + (last ? " crumb-current" : "");
    // The home crumb is a glyph with no words; the rest say what they are.
    if (crumb.home) {
      node.appendChild(icon("house"));
      node.setAttribute("aria-label", S.screen.trail.home());
      node.title = S.screen.trail.home();
    } else {
      node.textContent = crumb.text;
    }
    if (crumb.href && !last) node.setAttribute("href", crumb.href);
    if (last) node.setAttribute("aria-current", "page");
    root.appendChild(node);
  });
}

function breadcrumbSeparator(): HTMLElement {
  const sep = document.createElement("span");
  sep.className = "crumb-sep";
  sep.textContent = "/";
  sep.setAttribute("aria-hidden", "true");
  return sep;
}

// mountUnnumberedBanner shows a sticky notice when the fest has teams without
// numbers. Team number is the universal team identity, so the server blocks
// result editing until every team is numbered (409); this points the host at
// the numbers page. Idempotent — re-mounting is a no-op while the banner is up.
export function mountUnnumberedBanner(festID: string | number | null | undefined, venue: GameVenue | null = null): HTMLElement | null {
  if (!festID || document.querySelector("[data-unnumbered-banner]")) return null;
  const bar = document.createElement("div");
  bar.dataset.unnumberedBanner = "";
  Object.assign(bar.style, {
    position: "sticky",
    top: "0",
    zIndex: "2147483600",
    background: "var(--warn-bg)",
    color: "var(--warn-text)",
    font: "13px/1.4 system-ui, sans-serif",
    padding: "8px 12px",
    textAlign: "center",
  });
  bar.append(S.screen.banner.unassignedLead());
  const link = document.createElement("a");
  link.href = venue ? venuePageURL(festID, venue) : "#entrants";
  link.textContent = venue ? S.screen.banner.venue() : S.screen.banner.assign();
  Object.assign(link.style, {color: "inherit", fontWeight: "600", textDecoration: "underline"});
  bar.appendChild(link);
  document.body.prepend(bar);
  return bar;
}

// hostsGame says the init payload lets this visitor edit the game or one of
// its venue sheets.
export function hostsGame(init: GameInitLike | null | undefined): boolean {
  const sheets = Array.isArray(init?.sheets) ? init.sheets as Array<{editable?: boolean}> : [];
  return Boolean(init?.canEdit) || sheets.some((sheet) => sheet.editable);
}

// previewing says the URL asks for the page as a viewer sees it (?viewer=1).
export function previewing(search: string = window.location.search): boolean {
  return new URLSearchParams(search).get("viewer") === "1";
}

// viewSwitchHref is this page as a viewer sees it, or, while previewing, as
// its host does: the same address with or without ?viewer=1.
export function viewSwitchHref(preview: boolean, location: {pathname: string; search: string; hash: string} = window.location): string {
  const params = new URLSearchParams(location.search);
  if (preview) params.delete("viewer");
  else params.set("viewer", "1");
  const query = params.toString();
  return `${location.pathname}${query ? `?${query}` : ""}${location.hash}`;
}

// mountViewSwitch puts the switch between the host's page and the viewer's
// next to the header's sync dot: an eye for a host, a pencil back while
// previewing. It follows the tab the page is on, whose hash it keeps.
export function mountViewSwitch(preview: boolean): HTMLElement | null {
  const actions = document.querySelector(".game-host-top .host-actions");
  if (!actions) return null;
  const link = document.createElement("a");
  link.className = "action-icon view-switch";
  const label = preview ? S.screen.viewSwitch.back() : S.screen.viewSwitch.viewer();
  link.title = label;
  link.setAttribute("aria-label", label);
  link.replaceChildren(icon(preview ? "pencil" : "eye"));
  const sync = () => { link.href = viewSwitchHref(preview); };
  sync();
  link.addEventListener("pointerenter", sync);
  link.addEventListener("focus", sync);
  link.addEventListener("click", sync);
  actions.prepend(link);
  return link;
}

// mountGameDownloads registers the game's archive download links in the ☰ menu:
// "Download XLSX" for everyone, and "Download .json.gz" (current state + edit
// history) for hosts only. apiBase is the game's /api/fest/.../games/... base.
export function mountGameDownloads(opts: {apiBase?: string; canEdit?: boolean; venuesHref?: string} | null | undefined): void {
  const apiBase = opts && opts.apiBase;
  const menu = (window as Window & PageGlobals).dopeMenu;
  if (!apiBase || !menu?.setExtras) return;
  const items: DopeMenuExtra[] = [];
  // The fest's venues page, for a Game whose bouts are played at them.
  if (opts.venuesHref) items.push({label: S.host.festVenues.link(), href: opts.venuesHref, icon: "list"});
  items.push({
    label: S.screen.downloads.xlsx(),
    href: `${apiBase}/export.xlsx`,
    title: S.screen.downloads.xlsxTitle(),
    download: true,
    icon: "file-down",
  });
  if (opts.canEdit) {
    items.push({
      label: S.screen.downloads.archive(),
      href: `${apiBase}/export.json.gz`,
      title: S.screen.downloads.archiveTitle(),
      download: true,
      icon: "package",
    });
  }
  menu.setExtras(items);
}

export interface GameRoute {
  viewer?: boolean;
  // preview says a host is looking at the page as a viewer (?viewer=1).
  preview?: boolean;
  festID?: string;
  gameID?: string;
  apiBase?: string;
}

export function parseGameRoute(pathname: string = window.location.pathname, search: string = window.location.search): GameRoute {
  const match = pathname.match(/^\/fest\/([^/]+)\/game\/([^/]+)/);
  if (!match) return {};
  // One address for host and viewer: the page is the host's when the server
  // lets this visitor edit the game or one of its venue sheets, unless they
  // asked to see it as a viewer does.
  const hosts = hostsGame((window as Window & PageGlobals).__GAME_INIT__);
  const preview = hosts && previewing(search);
  return {
    viewer: !hosts || preview,
    preview,
    festID: match[1],
    gameID: match[2],
    apiBase: `/api/fest/${match[1]}/games/${match[2]}`,
  };
}

export interface LocalCache {
  key: string;
  read(): unknown;
  write(value: unknown): void;
}

// createLocalCache wraps one localStorage slot in the read/write-with-try/catch
// discipline every page used to copy verbatim: reads degrade to null and writes
// are silently dropped when storage is unavailable (private mode, quota, disabled
// cookies). The page owns the key string and what JSON shape it stores.
export function createLocalCache(key: string): LocalCache {
  return {
    key,
    read() {
      try {
        const raw = window.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
      } catch (_err) {
        return null;
      }
    },
    write(value) {
      if (value == null) return;
      try {
        window.localStorage.setItem(key, JSON.stringify(value));
      } catch (_err) {
        // ignore (quota / disabled / private mode)
      }
    },
  };
}

// notifyEmbeddedResize posts the current document height to the parent frame so
// an embedding host can size its iframe to the content. A no-op outside an
// embed (no parent, or not the ?embed=1 view).
export function notifyEmbeddedResize(embedded: boolean): void {
  if (!embedded || window.parent === window) return;
  window.requestAnimationFrame(() => {
    window.parent.postMessage({
      type: "dope:resize",
      height: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
    }, window.location.origin);
  });
}

export interface GameDataSnapshot {
  scheme: unknown;
  state: unknown;
  fest: unknown;
}

// fetchGameData loads the three cold payloads a game page needs — scheme, state,
// and (when the route is fest-scoped) the fest view — in parallel, throwing the
// server's error text on any non-OK response. The fest fetch is skipped when the
// route carries neither an apiBase nor a festID.
export async function fetchGameData(route: GameRoute): Promise<GameDataSnapshot> {
  const festURL = route.apiBase || (route.festID ? `/api/fest/${route.festID}` : "");
  const [schemeResp, stateResp, festResp] = await Promise.all([
    fetch(`${route.apiBase}/scheme`),
    fetch(`${route.apiBase}/state`),
    festURL ? fetch(festURL) : Promise.resolve(null),
  ]);
  if (!schemeResp.ok) throw new Error(await schemeResp.text());
  if (!stateResp.ok) throw new Error(await stateResp.text());
  if (festResp && !festResp.ok) throw new Error(await festResp.text());
  return {
    scheme: await schemeResp.json(),
    state: await stateResp.json(),
    fest: festResp ? await festResp.json() : null,
  };
}

export type GameDataSource = "init" | "cache" | "fetch";

export interface AdoptedGameSnapshot extends GameDataSnapshot {
  init?: GameInitLike;
}

export interface GameDataLoaderOptions {
  route: GameRoute;
  cachePrefix: string;
  adopt: (snapshot: AdoptedGameSnapshot, source: GameDataSource) => void;
  revalidate?: () => unknown;
}

export interface GameDataLoader {
  load(): Promise<void>;
  cache: LocalCache;
  writeSnapshot(snap: GameDataSnapshot | null | undefined): void;
}

// createGameDataLoader centralizes the stale-while-revalidate hydration flow the
// OD and KSI pages share: render instantly from the server-inlined __GAME_INIT__
// payload, else from the localStorage snapshot, else from a cold parallel fetch;
// and in the first two cases kick a background revalidation. The page supplies
// `adopt(snapshot, source)` — which assigns its own scheme/state/fest closures and
// renders — and an optional `revalidate()`. `source` is "init" | "cache" | "fetch";
// on "init" the snapshot also carries the raw `init` payload for seq/epoch/banner
// wiring that only the inlined path has. Returns {load, cache} where `load()`
// mirrors the old loadAll(): it resolves synchronously off init/cache (revalidation
// runs detached) and awaits the network only on a cold start.
export function createGameDataLoader({route, cachePrefix, adopt, revalidate}: GameDataLoaderOptions): GameDataLoader {
  const cache = createLocalCache(`${cachePrefix}:game:${route.festID || ""}:${route.gameID || ""}`);
  function writeSnapshot(snap: GameDataSnapshot | null | undefined): void {
    if (snap && snap.scheme && snap.state) cache.write({scheme: snap.scheme, state: snap.state, fest: snap.fest ?? null});
  }
  function kickRevalidate(): void {
    if (revalidate) Promise.resolve().then(revalidate).catch((error: unknown) => console.error(error));
  }
  async function load(): Promise<void> {
    const init = (window as Window & PageGlobals).__GAME_INIT__;
    if (init && init.scheme && init.state) {
      (window as Window & PageGlobals).__GAME_INIT__ = null;
      const snap = {scheme: init.scheme, state: init.state, fest: init.fest || null};
      adopt({...snap, init}, "init");
      writeSnapshot(snap);
      kickRevalidate();
      return;
    }
    const cached = cache.read() as {scheme?: unknown; state?: unknown; fest?: unknown} | null;
    if (cached && cached.scheme && cached.state) {
      adopt({scheme: cached.scheme, state: cached.state, fest: cached.fest || null}, "cache");
      kickRevalidate();
      return;
    }
    const fresh = await fetchGameData(route);
    adopt(fresh, "fetch");
    writeSnapshot(fresh);
  }
  return {load, cache, writeSnapshot};
}
