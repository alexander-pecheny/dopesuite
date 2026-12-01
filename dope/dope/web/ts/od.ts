// od.ts — the OD/ChGK game page (host + viewer): tabbed results/input sheets,
// entry-cell navigation, shootout rounds, the Screen projector board, SSE state
// sync. Converted from the legacy od.js; boots itself on import (ADR-0001).
import {cssEscape, questionNumberNode, td, th} from "./cells.js";
import type {CellAttrs} from "./cells.js";
import {buildFlatScoreTable, computePlaces, scoreSheetPins} from "./score-table.js";
import type {ScoreTableRow, ScoreTableTheme, ScoreTableThemeRow} from "./score-table.js";
import type {CellSpec} from "./cells.js";
import {nameCell} from "./name-cell.js";
import {resultsPins, resultsTeamCell} from "./standings.js";
import {sheetHead} from "./sheet-pins.js";
import {createTeamLens} from "./team-lens.js";
import {buildRosterView} from "./fest-roster.js";
import {buildPersonalView, buildPlayersView, captureDraft, restoreDraft, showRefusal, tablesOf} from "./kd-view.js";
import type {PlayersDraft} from "./kd-view.js";
import {keyedPlayers as kdKeyedPlayers, players as kdPlayers} from "./kd-protocol.js";
import type {KDSeat, KDState} from "./kd-protocol.js";
import type {PatchPath} from "./state-sync.js";
import {mountGameDocument, mountGamePage} from "./game-shell.js";
import {gameVenue, parseGameRoute, venuePageURL} from "./game-page.js";
import type {GameDataSnapshot, GameInitLike} from "./game-page.js";
import {fitScrollFade, installVirtualKeypad, renderTabBar, tabPicker} from "./widgets.js";
import {createSheetCursor} from "./sheet-cursor.js";
import type {CellCoord, CellEdit, Mark} from "./sheet-cursor.js";
import type {EditPlace, VirtualKeypad} from "./widgets.js";
import { gameTabs } from "./game-tabs.js";
import {createGameTeamsTab} from "./game-teams.js";
import { DopeEntryModel } from "./entry-model.js";
import { icon } from "./icons_gen.js";
import * as od from "./od-protocol.js";
import type {ContestedText, MinusRules, ODContested, ODScheme, ODState, ODTeam, QuestionStat, RankKey, ShootoutMark, ShootoutRound} from "./od-protocol.js";
import {buildContestedView, fetchContested, openContestedDialog, sendContested} from "./od-contested.js";
import {SCREEN_DEFAULTS, normalizeScreenSettings, planScreen, readCityCountry, teamFlag} from "./screen-board.js";
import type {ScreenMetrics, ScreenSettings} from "./screen-board.js";
import {param, setHashTab, setParam, tabFromHash} from "./url-state.js";
import {flushOutbox, mountOfflineBar, OFFLINE_PENDING_TTL_MS, projectODState, readOutbox} from "./offline.js";
import S from "./i18nstrings.js";

// The results sheet and the screen board pin the place, the team and the total.
const RESULTS_PINS = resultsPins({total: true});

// Width of the sticky row marker; a column whose center is this close to the
// frozen edge counts as scrolled under it.
const STICKY_MARKER_PX = 12;
// The shootout controls cell spans the round, number and lock header rows.
const SHOOTOUT_HEAD_ROWS = 3;
const ENTRY_INPUT_MAX_LENGTH = 80;
// Space kept between a focused cell and the virtual keypad.
const KEYPAD_MARGIN_PX = 8;
const ENTRY_SUGGEST_LIMIT = 8;
const ENTRY_SUGGEST_MIN_WIDTH_PX = 220;
const SCREEN_SAVE_DEBOUNCE_MS = 400;
// The screen overlay shows in the top-right cell of a 3x3 grid.
const SCREEN_CORNER_GRID = 3;
const SCREEN_FONT_SCALE_MIN = 0.4;
const SCREEN_FONT_SCALE_MAX = 2;
// Columns a screen table always has: place, team, total and the tour.
const SCREEN_TABLE_COLS = 4;
// Columns the results table always has: place, team, total and rating.
const RESULTS_FIXED_COLS = 4;

interface GameSheet {
  id: number;
  title: string;
  editable?: boolean;
}

interface ODPageGlobals {
  __GAME_INIT__?: GameInitLike | null;
}

interface FestInfo {
  title?: string;
  gameName?: string;
  // The divisions this game does not offer (games.hidden_divisions).
  hiddenDivisions?: string[];
  // The divisions whose teams this game ranks out of competition (games.outside_divisions).
  outsideDivisions?: string[];
}

interface EntrySuggestOption {
  number: number;
  label: string;
}

interface EntrySuggestState {
  input: HTMLInputElement;
  list: HTMLDivElement;
  items: EntrySuggestOption[];
  active: number;
}

interface UndoEntry {
  kind: "entry-column";
  venue: number;
  qIndex: number;
  previous: number[];
}

interface ScreenRowItem {
  tr: HTMLTableRowElement;
  group: number;
}

interface ScreenWrapper extends HTMLDivElement {
  _screenRows?: ScreenRowItem[];
  _screenTourLabel?: string;
  _screenSettingsBtn?: HTMLButtonElement;
  _screenChromeBtn?: HTMLButtonElement;
}

function closestFromTarget(target: EventTarget | null, selector: string): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(selector) : null;
}

const odRoot = document.getElementById("odTable") as HTMLElement;
const odTabsRoot = document.getElementById("odTabs") as HTMLElement;
const statusNode = document.getElementById("status");
const pageHeading = document.querySelector(".host-top h1");
const breadcrumbsNode = document.getElementById("gameBreadcrumbs");

const entryModel = DopeEntryModel;
const teamNameCollator = new Intl.Collator("ru", {numeric: true, sensitivity: "base"});
const route = parseGameRoute();
const gameInit = (window as Window & ODPageGlobals).__GAME_INIT__;
// Screen (projector board) settings ship in the init payload (shared per game so
// every host sees the same board). Capture before the loader nulls __GAME_INIT__.
const initScreenSettings: unknown = (gameInit?.screenSettings &&
  typeof gameInit.screenSettings === "object")
  ? gameInit.screenSettings
  : {};
// The country of each city on the roster, as the server resolved it through
// buff's mirror of rating.chgk.info.
const cityCountry = readCityCountry(gameInit?.cityCountry);
const shell = mountGamePage({
  app: "od",
  root: odRoot,
  statusNode,
  breadcrumbsNode,
  festID: route.festID,
  gameID: route.gameID,
  viewer: Boolean(route.viewer),
  apiBase: route.apiBase,
  init: gameInit,
  chrome: () => ({festTitle: fest?.title || "", gameTitle: fest?.gameName || scheme?.title || S.od.title()}),
  cursorKinds: {
    "shootout-entry": {selector: '.entry-cell[data-entry-kind="shootout"], .shootout-entry-checkbox', keys: ["round", "question", "row"]},
    entry: {selector: '.entry-cell:not([data-entry-kind]), .entry-input', keys: ["venue", "q", "row"]},
    "team-name": {selector: ".venue-input", keys: ["team"]},
  },
  activeCursorElement: () => sheet.activeCell,
  recorderState: () => state,
});
const {viewer, indicator} = shell;
let scheme!: ODScheme;
let state!: ODState;
// minus is the scheme's minus block: a wrong answer is entered as −number and
// costs points (Tminnoe pole). null is a plain ChGK.
let minus: MinusRules | null = null;
// The input tab enters entrySheet: the document itself, or in a synch fest
// one venue's sheet under its numbers (ADR-0033), whose arrays it shares with
// docState. Every other tab reads state. On a venue's view (?venue=) that is
// the venue's sheet, an OD of its own; on the whole fest's, the venues
// flattened into one sheet under the fest's numbers.
let docState!: ODState;
let entrySheet!: ODState;
let sheetVenue = 0;
let pageVenue = 0;
let entryStatsCache: QuestionStat[] | null = null;
let entryIndexCache: Map<number, number> | null = null;
let fest: FestInfo | null = null;
let tourLengths: number[] = [];
let totalQuestions = 0;
let renderedTab: string | null = null;
let questionStatsCache: QuestionStat[] | null = null;
let activeEntryEditor: {cell: HTMLElement; input: HTMLInputElement} | null = null;
let activeEntryRows: Element[] = [];
const tabCache = new Map<string, HTMLElement>();
// playersDraft is what the host had typed into a friendship cup's add row
// when a redraw took the row away; render puts it back once the tab is drawn.
let playersDraft: PlayersDraft | null = null;
const tabScroll = new Map<string, {top: number; left: number}>();
const resultsExpandedTours = new Set<number>();
const resultsExpandedShootouts = new Set<number>();
let numberToIndexCache: Map<number, number> | null = null;
let entrySuggest: EntrySuggestState | null = null;
let invertOverlay: HTMLButtonElement | null = null; // floating yin-yang "Invert" button, positioned over the active column
let entryKeypad: VirtualKeypad | null = null; // floating virtual numeric keypad shown for cell entry on touch devices
const coarsePointer = typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse)").matches;
const undoStack: UndoEntry[] = [];

// Two-tone yin-yang for the "Invert" button. The dark lobe/dot use
// currentColor and the light lobe/dot use the surface colour, so it reads on
// both themes (inverted on dark, which still looks like a yin-yang).
const YINYANG_SVG = '<svg viewBox="0 0 100 100" aria-hidden="true" focusable="false">'
  + '<circle class="yy-ring yy-light" cx="50" cy="50" r="48"/>'
  + '<path class="yy-dark" d="M50 2a48 48 0 0 1 0 96 24 24 0 0 1 0-48 24 24 0 0 0 0-48z"/>'
  + '<circle class="yy-light" cx="50" cy="26" r="6"/>'
  + '<circle class="yy-dark" cx="50" cy="74" r="6"/>'
  + '</svg>';
const UNDO_LIMIT = 100;

// Screen (the projector board) is a host-only tab; tabFromHash filters against
// TABS, so a viewer can't reach it by hash either.
// A friendship cup (ADR-0026) rides this page: its document is an OD one whose
// teams are the tables, and it adds the personal standings and its players.
const kdGame = (gameInit?.scheme as {gameType?: unknown} | null | undefined)?.gameType === "kd";
// The minefield enters on the detailed sheet: a host marks each team's
// answers there and ticks a team's tour once it is entered, which is when
// the tour scores (od.questionStats). It has no input tab.
const mpGame = (gameInit?.scheme as {gameType?: unknown} | null | undefined)?.gameType === "mp";
const mpEditor = mpGame && !viewer;
// What this visitor may do with the Game's contested answers (the init payload): record
// them, rule on them. Only they read the answers' text, which the document
// leaves out. Answers are recorded on the host's page only. The jury rules on
// either page: a juror runs no Game, so sees the viewer's page.
const contestedRights = (gameInit as {contested?: {enter?: boolean; judge?: boolean; manage?: boolean}} | null | undefined)?.contested;
const contestedEnter = !viewer && Boolean(contestedRights?.enter);
const contestedJudge = Boolean(contestedRights?.judge);
const contestedManage = !viewer && Boolean(contestedRights?.manage);
let contestedTexts: ContestedText[] = [];
let contestedSeen: string | null = null;
let contestedRowsCache: Array<Map<number, ODContested>> | null = null;
// The entry tab's button for contested answers, renamed when the selected cell holds one.
let contestedButton: HTMLButtonElement | null = null;
// A host who records contested answers reads the tab too; only the jury rules.
const TABS = gameTabs([], {game: pageGameKind(), viewer, contested: contestedEnter || contestedJudge});
// The host's entrants tab: who plays this Game (game-teams.ts).
const gameTeams = !viewer && route.apiBase ? createGameTeamsTab(route.apiBase) : null;

let activeTab = tabFromHash(TABS) || openingTab();

// pageGameKind is which of the formats on this page the Game is.
function pageGameKind(): "kd" | "mp" | "od" {
  if (kdGame) return "kd";
  return mpGame ? "mp" : "od";
}

// openingTab is the tab the page opens on when the URL names none: a
// viewer's standings, a host's sheet to enter on.
function openingTab(): string {
  if (viewer) return kdGame ? "personal" : "results";
  return mpGame ? "detailed" : "input";
}
// The teams as the viewer looks at them: the Division chosen in the URL
// (ADR-0020), its members, badges and chips, and the detailed sheet's order.
const lens = createTeamLens({
  teams: () => state ? state.teams.map((team, index) => ({flags: team.flags, number: teamNumber(index)})) : null,
  hidden: () => fest?.hiddenDivisions,
  outside: () => fest?.outsideDivisions,
  moved: () => invalidateTabCache("results", "detailed", "screen"),
  render: () => render(),
});
lens.follow(() => {
  if (docState && od.isSynch(docState) && askedVenue() !== pageVenue) {
    projectState();
    invalidateAllCaches();
    invalidateTabCache("roster");
    return true;
  }
  const next = tabFromHash(TABS);
  if (!next || next === activeTab) return false;
  activeTab = next;
  return true;
});

window.addEventListener("resize", () => {
  if (renderedTab === "screen") scheduleScreenFit();
});

// Chrome-hide ("Hide chrome"): the host explicitly drops the site chrome
// so only the board shows, and we request native fullscreen for maximum space.
// (Replaces the old auto-detect-fullscreen heuristic — projection is now an
// intentional toggle, not something inferred from window geometry.)
let chromeHidden = false;
function setChromeHidden(on: boolean): void {
  chromeHidden = on;
  document.body.classList.toggle("is-fullscreen", on);
  if (renderedTab === "screen") {
    scheduleScreenFit();
    updateScreenControls();
  }
}
async function toggleChrome(): Promise<void> {
  if (!chromeHidden) {
    setChromeHidden(true);
    try {
      await document.documentElement.requestFullscreen?.();
    } catch {
      // Fullscreen may be denied (no user gesture / unsupported); chrome is
      // still hidden, which is the part that matters for projection.
    }
  } else {
    try {
      if (document.fullscreenElement) await document.exitFullscreen?.();
    } catch {
      // ignore — we clear the hidden state regardless below
    }
    setChromeHidden(false);
  }
}
// Leaving native fullscreen (e.g. Esc) while chrome is hidden should bring the
// chrome back, so the host is never stranded without the controls.
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && chromeHidden) setChromeHidden(false);
});

// A venue of a synch fest works without a network: its changes to its
// teams wait in the fest's outbox, and its answers wait for them (offline.ts).
const offlineFest = Number((gameInit as {festID?: number} | null)?.festID || 0);
const offlineAPI = `/api/fest/${offlineFest}`;

const doc = mountGameDocument({
  route,
  cachePrefix: "od",
  shell,
  adopt: adoptGameSnapshot,
  apply: applyRemoteState,
  // The live base is the document, not the view a venue's page shows.
  current: () => ({scheme, state: docState ?? state, fest}),
  base: (raw) => offlineFest ? projectODState(raw, readOutbox(offlineFest)) : raw,
  pendingTTLMs: () => docState && od.isSynch(docState) ? OFFLINE_PENDING_TTL_MS : undefined,
  before: async () => !offlineFest || readOutbox(offlineFest).ops.length === 0 || (await flushOutbox(offlineFest, offlineAPI)).empty,
  // A friendship cup's registration can be refused (another host took the
  // card a moment ago): the players tab says why, and the document is fetched
  // again, which takes back the player the page already showed.
  describeEdit: describeEntryEdit,
  onRejected: kdGame ? (message) => {
    showRefusal(message);
    invalidateTabCache("players");
    if (activeTab === "players") render();
  } : undefined,
});

// storedQuestions is how many questions the server's last document had
// columns for (od.questionsStored).
let storedQuestions: number | null = null;

// adoptGameSnapshot takes a fresh document — the first snapshot, or a
// revalidation that found a change — and renders it.
function adoptGameSnapshot({scheme: nextScheme, state: nextState, fest: nextFest}: GameDataSnapshot): void {
  storedQuestions = od.questionsStored(nextState);
  scheme = nextScheme as ODScheme;
  state = nextState as ODState;
  fest = (nextFest as FestInfo | null) || null;
  initFromScheme();
  ensureState();
  invalidateAllCaches();
  render();
}


function initFromScheme(): void {
  tourLengths = od.tourLengthsOf(scheme);
  totalQuestions = tourLengths.reduce((acc, n) => acc + n, 0);
  minus = od.minusRulesOf(scheme);
}

// The Protocol's arithmetic lives in od-protocol.ts; these read the page's
// state and cache the question fold between renders.
function ensureState(): void {
  docState = od.parseState(state, scheme, totalQuestions);
  projectState();
  lens.adopt();
  const seen = JSON.stringify(docState.contested);
  if (seen !== contestedSeen) {
    contestedSeen = seen;
    void loadContestedTexts();
  }
}

// loadContestedTexts reads the contested answers with their text, for whoever may read
// it, each time the document's list of them changes.
async function loadContestedTexts(): Promise<void> {
  if (!(contestedEnter || contestedJudge) || !route.apiBase) return;
  const list = await fetchContested(route.apiBase);
  if (list) adoptContestedTexts(list);
}

function adoptContestedTexts(list: ContestedText[]): void {
  contestedTexts = list;
  invalidateTabCache("contested", "detailed", "results");
  if (activeTab === "input") repaintEntrySheet();
  render();
}

// projectState is what the tabs read of docState on the view the URL asks for.
function projectState(): void {
  state = docState;
  entrySheet = docState;
  if (od.isSynch(docState)) {
    pageVenue = askedVenue();
    const keep = shownSheets().some((venue) => venue.id === sheetVenue);
    sheetVenue = pageVenue || (keep ? sheetVenue : defaultSheetVenue());
    entrySheet = od.venueSheet(docState, sheetVenue);
    state = viewedState();
  }
  entryStatsCache = null;
  entryIndexCache = null;
  contestedRowsCache = null;
}

// The venues of a synch fest's OD the page knows, and the ones this visitor
// writes, from the init payload.
const gameSheets: GameSheet[] = Array.isArray(gameInit?.sheets) ? gameInit.sheets as GameSheet[] : [];

// shownSheets are the venues whose sheets the input tab offers: the ones this
// visitor writes, or all of them for someone who writes none.
function shownSheets(): GameSheet[] {
  const editable = gameSheets.filter((venue) => venue.editable);
  return editable.length ? editable : gameSheets;
}

// stackedSheets are the venues the input tab draws one under another on the
// whole fest's view; none when it enters one venue's sheet. Each is drawn
// live, and the one a host clicks into becomes the sheet the tab enters
// (useSheet).
function stackedSheets(): GameSheet[] {
  const shown = shownSheets();
  return od.isSynch(docState) && !pageVenue && shown.length > 1 ? shown : [];
}

// useSheet makes a venue's sheet the one the input tab enters.
function useSheet(venue: number): void {
  sheetVenue = venue;
  entrySheet = od.venueSheet(docState, venue);
  entryStatsCache = null;
  entryIndexCache = null;
  contestedRowsCache = null;
}

// eachSheet runs fn with every drawn sheet entered in turn, and leaves the
// active one entered.
function eachSheet(fn: () => void): void {
  const stacked = stackedSheets();
  if (stacked.length === 0) return fn();
  const active = sheetVenue;
  for (const venue of stacked) {
    useSheet(venue.id);
    fn();
  }
  useSheet(active);
}

// entryRoot holds the entered sheet's cells: its venue's block when the
// input tab stacks several.
function entryRoot(): ParentNode {
  return odRoot.querySelector(`[data-venue-sheet="${cssEscape(String(sheetVenue))}"]`) || odRoot;
}

// A click or a focus in another venue's block enters its sheet before the
// cursor reads the cell.
function enterSheetOf(event: Event): void {
  const block = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-venue-sheet]") : null;
  const venue = Number(block?.dataset.venueSheet);
  if (!block || venue === sheetVenue) return;
  sheet.clear();
  useSheet(venue);
  syncContestedButton();
}
for (const type of ["pointerdown", "mousedown", "focusin"]) odRoot.addEventListener(type, enterSheetOf, true);

// askedVenue is the venue whose view ?venue= asks for, 0 for the whole fest's.
function askedVenue(): number {
  const asked = Number(param("venue"));
  return gameSheets.some((venue) => venue.id === asked) ? asked : 0;
}

// defaultSheetVenue is the sheet the input tab opens on the whole fest's view.
function defaultSheetVenue(): number {
  return shownSheets()[0]?.id ?? Number(Object.keys(docState.venues || {})[0] || 0);
}

function viewedState(): ODState {
  return pageVenue ? entrySheet : od.flattenVenues(docState);
}

// spansVenues: the tables list the teams of several venues, which share no
// numbers, so the detailed sheet goes by name.
function spansVenues(): boolean {
  return od.isSynch(docState) && !pageVenue;
}

// teamPlace is the line under a team's name, which tells it from its
// neighbours: its venue in a table of several venues, its city otherwise.
function teamPlace(index: number): string {
  const team = state.teams[index];
  const venue = spansVenues() && gameSheets.find((sheet) => sheet.id === team.venue);
  return venue ? venue.title : team.city || "";
}

// showVenue moves the whole page to one venue's view, or the fest's for 0.
function showVenue(venue: number): void {
  setParam("venue", venue ? String(venue) : "");
  projectState();
  lens.adopt();
  invalidateAllCaches();
  invalidateTabCache("roster");
  render();
}

// venueChips switch the page between the venues' views of a synch fest: a
// dropdown, since a fest has dozens of venues. On the input tab the whole
// fest's view stacks the venues' sheets.
function venueChips(tab: string): HTMLElement | null {
  const entering = tab === "input";
  const shown = entering ? shownSheets() : gameSheets;
  if (!od.isSynch(docState) || shown.length < 2) return null;
  const row = document.createElement("div");
  // Always collapsed: the strip shows only its picker, never every venue.
  row.className = "match-tabs tabs-segmented tabs-collapsed";
  row.setAttribute("aria-label", S.od.venues.label());
  const items = shown.map((venue) => ({key: String(venue.id), label: venue.title}));
  items.unshift({key: "0", label: S.od.venues.all()});
  row.appendChild(tabPicker(items, String(pageVenue), (key) => showVenue(Number(key))));
  return row;
}

function entryIndex(): Map<number, number> {
  if (!entryIndexCache) entryIndexCache = od.numberIndex(entrySheet);
  return entryIndexCache;
}
function entryStats(): QuestionStat[] {
  if (!entryStatsCache) entryStatsCache = od.questionStats(entrySheet, totalQuestions, entryIndex());
  return entryStatsCache;
}
function entryIndexByNumber(number: number): number {
  if (minus && number < 0) number = -number; // a wrong answer
  if (!Number.isInteger(number) || number < 1) return -1;
  return entryIndex().get(number) ?? -1;
}
function entryNumbered(): boolean { return od.allTeamsNumbered(entrySheet); }
function entryTeamNumber(teamIndex: number): number { return od.teamNumber(entrySheet, teamIndex); }
function entryValidEntries(qIndex: number): number { return od.countValidEntries(entryStats(), qIndex); }

// describeEntryEdit names where a refused edit of the input tab was: the
// question and the team the host entered there (or the question alone, for a
// cleared cell or its tick), and the cell to outline when the sheet on screen
// is the one the edit was on. Other edits go unnamed.
function describeEntryEdit(path: PatchPath, value: unknown): EditPlace | null {
  const [first, venue, ...inVenue] = path;
  if (first === "venues" && Number(venue) !== sheetVenue) return null;
  const [head, qAt, rowAt] = first === "venues" ? inVenue : path;
  if (head === "shootoutRounds") return {label: S.od.shootout.title().toLocaleLowerCase("ru")};
  if (head !== "entries" && head !== "completed") return null;
  const q = Number(qAt);
  if (!Number.isInteger(q)) return null;
  const question = String(q + 1);
  if (head === "completed") return {label: S.od.refused.question(question), cell: () => lockCheckboxNode(q)};
  const row = Number(rowAt);
  const cell = Number.isInteger(row) ? () => entryCellNode(q, row) : undefined;
  const number = Number(value) || 0;
  if (!number) return {label: S.od.refused.question(question), cell};
  const index = entryIndexByNumber(number);
  const team = index >= 0 ? S.od.refused.team(String(number), teamLabel(index)) : String(number);
  return {label: S.od.refused.entry(question, team), cell};
}

// entryPath is where an edit of the input tab lands: in a synch fest, inside
// the venue's sheet.
function entryPath(path: PatchPath): PatchPath {
  const head = path[0];
  return od.isSynch(docState) && (head === "entries" || head === "completed") ? ["venues", String(sheetVenue), ...path] : path;
}
const normalizeShootoutMark = od.normalizeShootoutMark;
const syncShootoutAnswersFromEntries = od.syncShootoutAnswersFromEntries;
function teamNumber(teamIndex: number): number { return od.teamNumber(state, teamIndex); }
function allTeamsNumbered(): boolean { return od.allTeamsNumbered(state); }
function teamIndexByNumber(number: number): number {
  if (!Number.isInteger(number) || number < 1) return -1;
  if (!numberToIndexCache) numberToIndexCache = od.numberIndex(state);
  return numberToIndexCache.get(number) ?? -1;
}
function questionStats(): QuestionStat[] {
  if (!questionStatsCache) {
    if (!numberToIndexCache) numberToIndexCache = od.numberIndex(state);
    questionStatsCache = od.questionStats(state, totalQuestions, numberToIndexCache, tourLengths);
  }
  return questionStatsCache;
}
function teamTookQuestion(teamIndex: number, qIndex: number, stats: QuestionStat[] = questionStats()): boolean { return od.teamTookQuestion(stats, teamIndex, qIndex); }
function countValidEntries(qIndex: number, stats: QuestionStat[] = questionStats()): number { return od.countValidEntries(stats, qIndex); }
// In a minus game a team's sum is its points, and a tour's sum the tour's points.
function minusScore(teamIndex: number, stats: QuestionStat[], rules: MinusRules): od.MinusScore { return od.minusScore(stats, teamIndex, tourLengths, rules); }
function sumRow(teamIndex: number, stats: QuestionStat[] = questionStats()): number {
  return minus ? minusScore(teamIndex, stats, minus).points : od.sumRow(stats, teamIndex);
}
function tourSumsForTeam(teamIndex: number, stats: QuestionStat[] = questionStats()): number[] {
  return minus ? minusScore(teamIndex, stats, minus).tourPoints : od.tourSumsForTeam(stats, teamIndex, tourLengths);
}
function teamWrongOnQuestion(teamIndex: number, qIndex: number, stats: QuestionStat[] = questionStats()): boolean { return od.teamWrongOnQuestion(stats, teamIndex, qIndex); }
function ratingForTeam(teamIndex: number, stats: QuestionStat[] = questionStats()): number { return od.ratingForTeam(state, stats, teamIndex, outsideRows()); }

// outsideRows is the rows of the teams this game ranks out of competition,
// which the rating leaves out.
function outsideRows(): Set<number> { return od.outsideRows(state, fest?.outsideDivisions); }
// What breaks a tie on the total: in a minus game its own tiebreakers first
// (od.minusTiebreak), then the shootout.
function shootoutTiebreakForTeam(teamIndex: number): number[] {
  const shootout = od.shootoutTiebreakForTeam(state, teamIndex);
  return minus ? [...od.minusTiebreak(minusScore(teamIndex, questionStats(), minus)), ...shootout] : shootout;
}
// standingOrder is the rows of the chosen Division in standings order: the
// ranked teams, then those out of competition ranked among themselves below them.
function standingOrder(totals: number[], tiebreaks: number[][]): RankKey[] {
  const ranked = od.rankedTeamOrder(state, totals, tiebreaks, lens.ranked());
  const outsiders = lens.outsiders();
  return outsiders.length ? ranked.concat(od.rankedTeamOrder(state, totals, tiebreaks, outsiders)) : ranked;
}
function shootoutRoundTotalForTeam(teamIndex: number, roundIndex: number): number | null { return od.shootoutRoundTotalForTeam(state, teamIndex, roundIndex); }
// standingPlaces is each team's place in the chosen Division: dealt among
// the ranked teams, the out-of-competition mark for a team out of competition.
function standingPlaces(totals: number[]): string[] {
  const tiebreaks = minus ? state.teams.map((_, i) => shootoutTiebreakForTeam(i)) : undefined;
  const places = od.placesFor(state, questionStats(), totals, lens.ranked(), tiebreaks);
  for (const index of lens.outsiders()) places[index] = S.screen.division.outside();
  return places;
}
function shootoutQuestionCompleted(roundIndex: number, questionIndex: number): boolean { return od.shootoutQuestionCompleted(state, roundIndex, questionIndex); }








// invalidateAllCaches drops every tab drawn from the document. The roster
// tab draws the fest's teams, not the document, so it stays: a synch fest's
// document changes every few seconds, and a roster drawn again would lose
// its loaded table and its scroll each time.
function invalidateAllCaches(): void {
  rememberTabScroll(activeTab);
  activeEntryEditor = null;
  closeEntrySuggest();
  questionStatsCache = null;
  numberToIndexCache = null;
  entryStatsCache = null;
  entryIndexCache = null;
  contestedRowsCache = null;
  for (const [tab, pane] of tabCache) {
    if (tab === "roster") continue;
    pane.remove();
    tabCache.delete(tab);
  }
}

function invalidateScoreCaches(): void {
  questionStatsCache = null;
  entryStatsCache = null;
  contestedRowsCache = null;
  if (od.isSynch(docState)) state = viewedState();
  invalidateTabCache("detailed", "results", "screen", "personal");
}

// === the friendship cup ===

function kdContext() {
  return {state, tourLengths, tables: tablesOf(scheme as {kdTables?: unknown}, state)};
}

// writePlayerSeat registers a player under his card (seat) or frees the card
// (null), each as a patch of that card's key alone, so two hosts registering
// at once never overwrite each other. A document still holding the old list
// is rewritten whole, once, in the keyed shape.
function writePlayerSeat(card: number, seat: KDSeat | null): void {
  const cup = state as KDState;
  const key = String(card);
  if (cup.players && !Array.isArray(cup.players)) {
    cup.players[key] = seat;
    saveState(["players", key], seat);
  } else {
    const keyed: Record<string, KDSeat | null> = kdKeyedPlayers(kdPlayers(cup));
    keyed[key] = seat;
    cup.players = keyed;
    saveState(["players"], keyed);
  }
  // A registration clears the add row for the next player; taking a player
  // off keeps whatever the host had started typing there.
  if (seat === null) playersDraft = captureDraft(odRoot);
  refreshPlayers();
}

function refreshPlayers(): void {
  invalidateTabCache("players", "personal");
  render();
}

function invalidateShootoutCaches(): void {
  invalidateTabCache("input", "detailed", "results", "screen");
}

// numberingURL is where this game's teams take their numbers: its venue's
// page, or the game's own entrants tab.
function numberingURL(): string {
  if (!route.festID) return "#";
  const venue = gameVenue(gameInit) || (od.isSynch(docState) ? {id: sheetVenue, title: "", gameLabel: ""} : null);
  return venue ? venuePageURL(route.festID, venue) : "#entrants";
}

function invalidateTabCache(...tabs: string[]): void {
  if (tabs.includes(activeTab)) rememberTabScroll(activeTab);
  for (const tab of tabs) {
    const pane = tabCache.get(tab);
    if (pane) pane.remove();
    tabCache.delete(tab);
  }
}



function render(): void {
  if (!state || !scheme) return;
  if (renderedTab === "input" && activeTab !== "input") closeEntryEditor();
  const renderedPane = renderedTab === null ? undefined : tabCache.get(renderedTab);
  if (renderedPane?.isConnected) rememberTabScroll(renderedTab);
  setHeading(scheme.title || S.od.title());
  if (!TABS.some((t) => t.key === activeTab)) activeTab = TABS[0].key;
  renderTabs();
  updateHeaderProgress();
  const activePane = getTabPane(activeTab);
  // The entrants tab reads the fest's teams afresh each time it is opened.
  if (activeTab === "entrants" && renderedTab !== "entrants") gameTeams?.refresh();
  for (const pane of tabCache.values()) pane.hidden = pane !== activePane;
  if (!activePane.isConnected) odRoot.appendChild(activePane);
  renderedTab = activeTab;
  // The Screen tab is a projection surface: hide the page-global diagnostic
  // "download log" chip (and anything else corner-pinned) while it is showing.
  document.body.classList.toggle("od-screen-active", activeTab === "screen");
  // The roster, the numbering guard's message and a friendship cup's players
  // (whose wide table scrolls in its own box) fit the frame and wrap instead
  // of scrolling sideways like a score board, so the host drops its max-content
  // sizing — the same class-toggle the grid uses, rather than a :has() the
  // layout silently depends on.
  odRoot.classList.toggle("fits-frame", activeTab === "roster" || activeTab === "entrants" || activeTab === "players" ||
    (activeTab === "input" && !entryNumbered()));
  if (activeTab === "players" && playersDraft) {
    restoreDraft(activePane, playersDraft);
    playersDraft = null;
  }
  restoreTabScroll(activeTab);
  if (activeTab === "screen") scheduleScreenFit();
  refreshCursors();
  shell.presence.refresh();
}

// refreshCursors puts the tab's cell cursor back on the cells just drawn.
function refreshCursors(): void {
  positionInvertOverlay();
  if (mpEditor && activeTab === "detailed") mpSheet.refresh();
}

function getTabPane(tab: string): HTMLElement {
  const cached = tabCache.get(tab);
  if (cached) return cached;
  let node;
  if (tab === "input") node = buildInputView();
  else if (tab === "detailed") node = buildDetailedTable();
  else if (tab === "roster") node = buildRosterView(route.festID, route.gameID, pageVenue);
  else if (tab === "entrants" && gameTeams) node = gameTeams.element();
  else if (tab === "screen") node = buildScreenView();
  else if (tab === "contested") {
    node = buildContestedView({
      known: contestedTexts,
      teamLabel: docTeamLabel,
      rule: contestedJudge ? ruleContested : undefined,
      manage: contestedManage ? {
        questions: totalQuestions,
        move: (group, to) => void writeContested("PUT", "/answer", {question: group.question, answer: group.answer, to}),
        remove: (group) => void writeContested("DELETE", "/answer", {question: group.question, answer: group.answer}),
      } : undefined,
    });
  }
  else if (tab === "personal") node = buildPersonalView(kdContext());
  else if (tab === "players") {
    node = buildPlayersView({
      ...kdContext(), viewer, festID: route.festID, current: () => state as KDState, refresh: refreshPlayers,
      register: (player) => writePlayerSeat(player.card, {name: player.name, team: player.team || ""}),
      unregister: (card) => writePlayerSeat(card, null),
    });
  }
  else node = buildResultsTable();
  const pane = document.createElement("div");
  pane.className = "od-pane";
  pane.dataset.tab = tab;
  // The contested answers are the whole fest's at once, so that tab has no venue to pick.
  if (tab !== "input" && tab !== "contested" && tab !== "entrants") {
    const venues = venueChips(tab);
    if (venues) {
      const bar = document.createElement("div");
      bar.className = "sheet-bar u-row u-gap-sm u-align-center";
      bar.appendChild(venues);
      pane.appendChild(bar);
    }
  }
  if (tab === "results" || tab === "detailed") pane.appendChild(sheetRow(tab));
  pane.appendChild(node);
  tabCache.set(tab, pane);
  return pane;
}

function scrollFrame(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".sheet-frame");
}

function rememberTabScroll(tab: string | null): void {
  const frame = scrollFrame();
  if (!tab || !frame) return;
  tabScroll.set(tab, {top: frame.scrollTop, left: frame.scrollLeft});
}

function restoreTabScroll(tab: string): void {
  const frame = scrollFrame();
  if (!frame) return;
  const pos = tabScroll.get(tab) || {top: 0, left: 0};
  frame.scrollTop = pos.top;
  frame.scrollLeft = pos.left;
}

fitScrollFade(document.querySelector(".sheet-frame"));

function toggleResultsTour(tourIndex: number): void {
  if (resultsExpandedTours.has(tourIndex)) resultsExpandedTours.delete(tourIndex);
  else resultsExpandedTours.add(tourIndex);
  rememberTabScroll("results");
  invalidateTabCache("results");
  render();
}

function toggleResultsShootout(roundIndex: number): void {
  if (resultsExpandedShootouts.has(roundIndex)) resultsExpandedShootouts.delete(roundIndex);
  else resultsExpandedShootouts.add(roundIndex);
  rememberTabScroll("results");
  invalidateTabCache("results");
  render();
}

// progressText is the last question entered, or that nothing is entered yet.
function progressText(): string {
  const lastQ = lastEnteredQuestion();
  return lastQ ? S.od.progress.entered(String(lastQ)) : S.od.progress.notStarted();
}

// updateHeaderProgress writes the progress into every sheet row that shows
// it (sheetRow), the cached panes' too.
function updateHeaderProgress(): void {
  const text = progressText();
  for (const node of document.querySelectorAll<HTMLElement>("[data-od-progress]")) node.textContent = text;
  for (const pane of tabCache.values()) {
    for (const node of pane.querySelectorAll<HTMLElement>("[data-od-progress]")) node.textContent = text;
  }
}

function renderTabs(): void {
  renderTabBar(odTabsRoot, TABS, activeTab, (key) => {
    activeTab = key;
    setHashTab(key);
    render();
  });
}

// === Entry ===


function buildInputView(): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "od-input-wrap";
  // The venue picker and the contested answers' button share one bar, which stays at
  // the frame's left edge while the sheet scrolls sideways; the button is a
  // segmented group of its own, so it reads at the picker's size.
  const toolbar = document.createElement("div");
  toolbar.className = "sheet-bar u-row u-gap-sm u-align-center";
  const chips = venueChips("input");
  if (chips) toolbar.appendChild(chips);
  if (toolbar.childElementCount) wrapper.appendChild(toolbar);
  const stacked = stackedSheets();
  if (stacked.length === 0 && !entryNumbered()) {
    // Prose, not an input table: the wrap must fit the frame and wrap.
    wrapper.classList.add("od-input-wrap-guard");
    wrapper.appendChild(buildNumberingGuard());
    return wrapper;
  }
  if (contestedEnter) {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "match-tab";
    add.addEventListener("click", () => openContested(sheet.focus?.col ?? null, sheet.focus?.row ?? -1));
    // Named for the selected cell by syncContestedButton, once the cursor exists.
    add.textContent = S.od.contested.add();
    contestedButton = add;
    const group = document.createElement("div");
    group.className = "match-tabs tabs-segmented";
    group.appendChild(add);
    toolbar.appendChild(group);
    if (toolbar.parentNode !== wrapper) wrapper.appendChild(toolbar);
  }
  if (stacked.length) {
    eachSheet(() => wrapper.appendChild(venueSheetBlock(stacked.find((venue) => venue.id === sheetVenue)!)));
  } else {
    const tables = document.createElement("div");
    tables.className = "od-input-tables";
    tables.appendChild(buildInputTable());
    const shootout = buildInputShootoutTable();
    if (shootout) tables.appendChild(shootout);
    wrapper.appendChild(tables);
  }
  updateEntrySelectionSoon();
  return wrapper;
}

// venueSheetBlock is the entered venue's sheet under its title, on the whole
// fest's input tab.
function venueSheetBlock(venue: GameSheet): HTMLElement {
  const block = document.createElement("section");
  block.className = "u-col";
  block.dataset.venueSheet = String(venue.id);
  const bar = document.createElement("div");
  bar.className = "sheet-bar";
  const title = document.createElement("h3");
  title.className = "subhead";
  title.textContent = venue.title;
  bar.appendChild(title);
  block.appendChild(bar);
  if (!entryNumbered()) {
    block.appendChild(buildNumberingGuard());
    return block;
  }
  const tables = document.createElement("div");
  tables.className = "od-input-tables";
  tables.appendChild(buildInputTable());
  block.appendChild(tables);
  return block;
}

function updateEntrySelectionSoon(): void {
  window.requestAnimationFrame(refreshEntrySelection);
}

// refreshEntrySelection repaints the cursor after the input table was rebuilt
// and re-seats the invert button over its column.
function refreshEntrySelection(): void {
  sheet.refresh();
  positionInvertOverlay();
}

// syncContestedButton names the button for the selected cell: it edits the contested
// answer already there, or adds one.
function syncContestedButton(): void {
  if (!contestedButton) return;
  const focus = sheet.focus;
  const there = focus && contestedAtEntryCell(focus.col, focus.row);
  contestedButton.textContent = there ? S.od.contested.edit() : S.od.contested.add();
}

// ensureInvertOverlay lazily creates the floating yin-yang button. It lives on
// <body> (fixed-positioned) so it can sit in the slim gap above the question
// numbers without the entry table's `contain: paint` clipping it, and survives
// table re-renders so its spin animation isn't cut short.
function ensureInvertOverlay(): HTMLButtonElement {
  if (invertOverlay) return invertOverlay;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "entry-invert";
  button.title = S.od.invert.label();
  button.setAttribute("aria-label", S.od.invert.label());
  button.hidden = true;
  button.innerHTML = YINYANG_SVG;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    const q = Number(button.dataset.q);
    if (!Number.isInteger(q)) return;
    button.classList.remove("spinning");
    void button.offsetWidth; // restart the spin if clicked again mid-animation
    button.classList.add("spinning");
    button.addEventListener("animationend", () => button.classList.remove("spinning"), {once: true});
    invertEntryColumn(q);
  });
  document.body.appendChild(button);
  invertOverlay = button;
  return button;
}

// positionInvertOverlay parks the invert button in the gap above the active
// column's number, or hides it when there's no eligible target (not the input
// tab, no cursor, a locked column, viewer mode, or the column scrolled out of
// the table's visible width).
function positionInvertOverlay(): void {
  const overlay = invertOverlay;
  if (!overlay) return;
  const hide = () => { overlay.hidden = true; };
  if (viewer || activeTab !== "input" || !sheet.focus) return hide();
  const q = sheet.focus.col;
  if (!Number.isInteger(q) || q < 0 || q >= totalQuestions || entrySheet.completed[q]) return hide();
  const head = entryRoot().querySelector<HTMLElement>(
    `.entry-table:not(.od-shootout-entry-table) thead tr:first-child th[data-q="${cssEscape(String(q))}"]`);
  const frame = scrollFrame();
  if (!head || !frame) return hide();
  const r = head.getBoundingClientRect();
  const f = frame.getBoundingClientRect();
  // Center over the visible (padding-box) cell, not the border box: end-of-tour
  // columns carry an extra-wide right border (the inter-tour gap), so r.width/2
  // would push the marker off to the right. Subtract the borders to land it over
  // the number itself.
  const cs = getComputedStyle(head);
  const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
  const borderRight = parseFloat(cs.borderRightWidth) || 0;
  const center = r.left + borderLeft + (r.width - borderLeft - borderRight) / 2;
  // Hide when the column is scrolled under the sticky row-marker or past the edge.
  if (center < f.left + STICKY_MARKER_PX || center > f.right) return hide();
  overlay.dataset.q = String(q);
  overlay.hidden = false; // unhide first so offsetWidth/Height are measurable
  overlay.style.left = `${Math.round(center - overlay.offsetWidth / 2)}px`;
  overlay.style.top = `${Math.round(r.top - overlay.offsetHeight - 2)}px`;
}

// ensureEntryKeypad lazily mounts the floating virtual numeric keypad
// (touch-only; installVirtualKeypad returns no-ops on desktop). Its arrow row
// steps between cells and its digit keys type into the active editor —
// mirroring the physical-keyboard paths in handleEntryKeydown/handleEntryInput
// so the keypad and a hardware keyboard stay interchangeable.
function ensureEntryKeypad(): VirtualKeypad {
  if (entryKeypad) return entryKeypad;
  entryKeypad = installVirtualKeypad({
    minus: Boolean(minus),
    onDigit: typeIntoActiveEditor,
    onBackspace: backspaceActiveEditor,
    onNav: navigateActiveEntryEditor,
  });
  return entryKeypad;
}

// navigateActiveEntryEditor moves the open editor by (dCol, dRow). Shootout
// cells step by round/question; normal cells by question column / team row.
function navigateActiveEntryEditor(dCol: number, dRow: number): void {
  if (!activeEntryEditor) return;
  const {cell} = activeEntryEditor;
  const rowIndex = Number(cell.dataset.row);
  if (!Number.isInteger(rowIndex)) return;
  if (isShootoutEntryCell(cell)) {
    focusShootoutInput(Number(cell.dataset.round), Number(cell.dataset.question) + dCol, rowIndex + dRow);
  } else {
    focusInput(Number(cell.dataset.q) + dCol, rowIndex + dRow);
  }
}

// typeIntoActiveEditor / backspaceActiveEditor mutate the focused input the way
// a key press would (respecting the caret/selection) and dispatch a synthetic
// `input` event so handleEntryInput validates and persists the value as usual.
function typeIntoActiveEditor(ch: string): void {
  const input = activeEntryEditor?.input;
  if (!input) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.value = input.value.slice(0, start) + ch + input.value.slice(end);
  const caret = start + ch.length;
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new Event("input", {bubbles: true}));
}

function backspaceActiveEditor(): void {
  const input = activeEntryEditor?.input;
  if (!input) return;
  let start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  if (start === end) {
    if (start === 0) return;
    start -= 1; // collapsed caret: delete the char to its left
  }
  input.value = input.value.slice(0, start) + input.value.slice(end);
  input.setSelectionRange(start, start);
  input.dispatchEvent(new Event("input", {bubbles: true}));
}

let invertListenersAttached = false;
function attachInvertListeners(): void {
  if (invertListenersAttached) return;
  invertListenersAttached = true;
  // Capture-phase catches the table's own horizontal scroll so the button
  // tracks its column; resize keeps it aligned when the layout reflows.
  document.addEventListener("scroll", positionInvertOverlay, true);
  window.addEventListener("resize", positionInvertOverlay);
}

// The entry grid as one sheet: row = the team, col = the question. Shootout
// cells sit in their own tables and are not part of it. Values are team
// numbers typed into an inline editor: a printable key opens it with that
// character, Enter/F2 open it, Delete/Space clear the selection, a paste is
// coerced cell by cell (a bare number, or a team's label).
const sheet = createSheetCursor({
  root: odRoot,
  cellSelector: '.entry-cell:not([data-entry-kind="shootout"])',
  rows: () => entrySheet?.teams.length || 0,
  cols: () => totalQuestions,
  readonly: () => viewer,
  active: () => !viewer && activeTab === "input",
  coordOf: (cell) => {
    const pos = entryCellPosition(cell as HTMLElement);
    return pos ? {row: pos.row, col: pos.q} : null;
  },
  cellAt: (coord) => entryCellNode(coord.col, coord.row),
  values: "text",
  serialize: (cell) => {
    const pos = entryCellPosition(cell as HTMLElement);
    const value = pos ? entrySheet.entries[pos.q]?.[pos.row] || 0 : 0;
    return value ? String(value) : "";
  },
  parse: (text) => entryModel.coerceValue(text, entrySheet.teams.map((_, i) => ({label: teamLabel(i), number: entryTeamNumber(i)}))),
  applyValues: applyEntryEdits,
  onEdit: (cell, text) => {
    const pos = entryCellPosition(cell as HTMLElement);
    if (text === "?" && contestedEnter && pos) openContested(pos.q, pos.row);
    else if (text === null) openEntryEditor(cell);
    else startEntryEditWithText(cell, text);
  },
  // From the top row, ArrowUp steps onto the column's tickbox so the operator
  // can lock it without reaching for the mouse.
  onKey: (event, focus) => event.key === "ArrowUp" && !event.shiftKey && focus.row === 0 && focusLockCheckbox(focus.col),
  // Moving the cursor ends an edit in progress (the click's default is
  // prevented, so no focusout would).
  onSelectionChange: () => {
    closeEntryEditor();
    positionInvertOverlay();
    syncContestedButton();
  },
  onActive: (cell) => markActiveEntryRow(cell),
  classes: {selected: "entry-selected", anchor: "", top: "entry-selection-top", bottom: "entry-selection-bottom", left: "entry-selection-left", right: "entry-selection-right", active: "", row: ""},
});
sheet.bind();

// The minefield's sheet as one cursor's: row = the team as the sheet draws
// it, col = the question, then the shootout's questions. A cell holds a mark
// (sheet-cursor's mark keys: q/1/+ right, w/0/− wrong).
const mpSheet = createSheetCursor({
  root: odRoot,
  cellSelector: ".od-detailed [data-mp-row]",
  rows: () => mpRows.length,
  cols: () => totalQuestions + mpShootoutColumns(),
  readonly: () => !mpEditing(),
  active: () => mpEditing() && activeTab === "detailed",
  coordOf: (cell) => {
    const data = (cell as HTMLElement).dataset;
    return data.mpRow === undefined ? null : {row: Number(data.mpRow), col: Number(data.mpCol)};
  },
  cellAt: mpCellAt,
  values: "marks",
  applyValues: applyMpEdits,
});
if (mpEditor) mpSheet.bind();

function entryCellNode(qIndex: number, rowIndex: number): HTMLElement | null {
  return entryRoot().querySelector<HTMLElement>(`.entry-cell[data-q="${cssEscape(String(qIndex))}"][data-row="${cssEscape(String(rowIndex))}"]:not([data-entry-kind="shootout"])`);
}

function entryCellPosition(cell: HTMLElement | null | undefined): {q: number; row: number} | null {
  if (!cell || isShootoutEntryCell(cell)) return null;
  const q = Number(cell.dataset.q);
  const row = Number(cell.dataset.row);
  if (!Number.isInteger(q) || !Number.isInteger(row)) return null;
  return {q, row};
}

// applyEntryEdits writes a batch of cell values (a paste, a clear) into the
// state, one PATCH per changed cell so only those show the pending spinner,
// then re-renders and re-focuses the cursor.
function applyEntryEdits(edits: Array<{cell: Element; value: unknown}>): void {
  if (viewer) return;
  closeEntryEditor();
  const changed: Array<[number, number, number]> = [];
  for (const {cell, value} of edits) {
    const pos = entryCellPosition(cell as HTMLElement);
    if (!pos) continue;
    const next = Number(value) || 0;
    // A contested answer sits in a free row of its column; clearing its cell takes
    // it back, like clearing any other entry.
    const contested = next === 0 && contestedEnter ? contestedAtEntryCell(pos.q, pos.row) : undefined;
    if (contested) void writeContested("DELETE", "", {question: pos.q, number: entryDocNumber(contested.number)});
    if ((entrySheet.entries[pos.q]?.[pos.row] || 0) === next) continue;
    entrySheet.entries[pos.q][pos.row] = next;
    changed.push([pos.q, pos.row, next]);
  }
  if (changed.length === 0) return;
  invalidateScoreCaches();
  invalidateTabCache("input");
  for (const [q, row, value] of changed) saveState(["entries", q, row], value);
  render();
  focusEntrySelection();
}

// invertEntryColumn replaces a column's teams with their complement among all
// numbered teams: a column holding {2,4,5} of ten teams becomes {1,3,6,7,8,9,10}.
// It is its own inverse, so a second invert restores the original — no
// confirmation needed. Triggered by the per-column yin-yang header button.
function invertEntryColumn(qIndex: number): void {
  if (viewer) return;
  if (!Number.isInteger(qIndex) || qIndex < 0 || qIndex >= totalQuestions) return;
  if (entrySheet.completed[qIndex]) return;
  const allNumbers = entrySheet.teams
    .map((_, i) => entryTeamNumber(i))
    .filter((n) => Number.isInteger(n) && n > 0);
  const current = entrySheet.entries[qIndex] || [];
  const next = entryModel.invertColumn(current, allNumbers, entrySheet.teams.length);
  if (next === null) return; // invert is a no-op — column already the complement
  const previous = current.slice();
  while (previous.length < entrySheet.teams.length) previous.push(0);
  closeEntryEditor();
  closeEntrySuggest();
  entrySheet.entries[qIndex] = next;
  pushUndoEntry({kind: "entry-column", venue: sheetVenue, qIndex, previous});
  invalidateScoreCaches();
  invalidateTabCache("input");
  saveState(["entries", qIndex], next);
  render();
  focusEntrySelection();
}

function pushUndoEntry(entry: UndoEntry): void {
  undoStack.push(entry);
  while (undoStack.length > UNDO_LIMIT) undoStack.shift();
}

function performUndo(): boolean {
  if (viewer || undoStack.length === 0) return false;
  const entry = undoStack.pop();
  if (!entry) return false;
  if (entry.kind === "entry-column") {
    const {venue, qIndex, previous} = entry;
    // A column of a venue the tab no longer draws stays as it is.
    if (venue !== sheetVenue) {
      if (!stackedSheets().some((sheetOf) => sheetOf.id === venue)) return false;
      sheet.clear();
      useSheet(venue);
    }
    if (!Number.isInteger(qIndex) || qIndex < 0 || qIndex >= totalQuestions) return false;
    if (entrySheet.completed[qIndex]) return false;
    const restored = previous.slice(0, entrySheet.teams.length);
    while (restored.length < entrySheet.teams.length) restored.push(0);
    closeEntryEditor();
    closeEntrySuggest();
    entrySheet.entries[qIndex] = restored;
    invalidateScoreCaches();
    invalidateTabCache("input");
    saveState(["entries", qIndex], restored);
    if (activeTab !== "input") {
      activeTab = "input";
      setHashTab("input");
    }
    render();
    sheet.select({row: 0, col: qIndex}, {row: Math.max(0, entrySheet.teams.length - 1), col: qIndex}, {focus: true});
    return true;
  }
  return false;
}

function focusEntrySelection(): void {
  if (!sheet.focus) return;
  window.requestAnimationFrame(() => {
    const cell = entryCellNode(sheet.focus!.col, sheet.focus!.row);
    if (cell) {
      cell.focus({preventScroll: true});
      markActiveEntryRow(cell);
    }
    refreshEntrySelection();
  });
}

function startEntryEditWithText(cell: HTMLElement, text: string): void {
  const pos = entryCellPosition(cell);
  if (!pos) return;
  openEntryEditor(cell);
  if (!activeEntryEditor?.input) return;
  activeEntryEditor.input.value = text;
  activeEntryEditor.input.dispatchEvent(new Event("input", {bubbles: true}));
  activeEntryEditor.input.focus();
  activeEntryEditor.input.setSelectionRange(activeEntryEditor.input.value.length, activeEntryEditor.input.value.length);
}

// entryQuestionHeadCell renders a question-number header tagged with its column
// index, which the floating invert button (positionInvertOverlay) targets.
function entryQuestionHeadCell(qIndex: number, displayNumber: number, className: string, stat: QuestionStat | undefined): HTMLElement {
  const cell = th("", className);
  cell.dataset.q = String(qIndex);
  applyEntryQuestionHeadContent(cell, displayNumber, stat);
  return cell;
}

// applyEntryQuestionHeadContent stacks the number of teams that took the
// question above the question number once it's ticked (completed) — mirroring
// the detailed page's column headers. Before it's ticked, just the number shows.
function applyEntryQuestionHeadContent(cell: HTMLElement, displayNumber: number, stat: QuestionStat | undefined): void {
  cell.textContent = "";
  cell.appendChild(stat?.completed
    ? detailedQuestionHeadLabel(displayNumber, stat)
    : questionNumberNode(displayNumber));
}

// refreshEntryQuestionHead re-renders one entry column header in place (the input
// pane is cached and not rebuilt when a column is ticked or its entries change).
function refreshEntryQuestionHead(qIndex: number): void {
  if (!Number.isInteger(qIndex)) return;
  const cell = entryRoot().querySelector<HTMLElement>(`.entry-q-head[data-q="${cssEscape(String(qIndex))}"]`);
  if (!cell) return;
  applyEntryQuestionHeadContent(cell, qIndex + 1, entryStats()[qIndex]);
}

// The entry sheets' head rows: the question numbers (and on the shootout sheet
// the rounds over them) are a mark's height, the lock toggles under them less.
const ENTRY_HEAD_ROW = "28px";
const ENTRY_LOCK_ROW = "22px";

function buildInputTable(): HTMLTableElement {
  const n = entrySheet.teams.length;
  if (!viewer) {
    ensureInvertOverlay();
    attachInvertListeners();
  }
  const showShootoutControls = !viewer && entrySheet.shootoutRounds.length === 0;
  const table = document.createElement("table");
  table.className = "entry-table" + (viewer ? " entry-readonly" : "");
  table.addEventListener("click", handleEntryClick);
  table.addEventListener("dblclick", handleEntryDoubleClick);
  table.addEventListener("input", handleEntryInput);
  table.addEventListener("keydown", handleEntryKeydown);
  table.addEventListener("focusin", handleEntryFocus);
  table.addEventListener("focusout", handleEntryFocusOut);
  table.addEventListener("change", handleEntryChange);
  const validationCounts = buildInputValidationCounts();

  const colgroup = document.createElement("colgroup");
  tourLengths.forEach((tourSize, tourIndex) => {
    for (let i = 0; i < tourSize; i++) {
      const c = document.createElement("col");
      c.className = "col-entry-q" + (i === tourSize - 1 && tourIndex < tourLengths.length - 1 ? " col-entry-tour-end" : "");
      colgroup.appendChild(c);
    }
  });
  if (showShootoutControls) {
    const c = document.createElement("col");
    c.className = "col-entry-shootout-controls";
    colgroup.appendChild(c);
  }
  table.appendChild(colgroup);

  const stats = entryStats();
  const head = document.createElement("tr");
  let q = 1;
  tourLengths.forEach((tourSize, tourIndex) => {
    for (let i = 0; i < tourSize; i++) {
      const cls = "entry-q-head" + (i === tourSize - 1 && tourIndex < tourLengths.length - 1 ? " entry-tour-end" : "");
      head.appendChild(entryQuestionHeadCell(q - 1, q, cls, stats[q - 1]));
      q++;
    }
  });
  if (showShootoutControls) head.appendChild(shootoutControlsHeaderCell({rowSpan: 2}));

  const lockRow = document.createElement("tr");
  let qIdx = 0;
  tourLengths.forEach((tourSize, tourIndex) => {
    for (let i = 0; i < tourSize; i++) {
      const cls = "entry-lock-cell" + (i === tourSize - 1 && tourIndex < tourLengths.length - 1 ? " entry-tour-end" : "");
      lockRow.appendChild(lockCell(qIdx, cls));
      qIdx++;
    }
  });
  table.appendChild(sheetHead([{row: head, height: ENTRY_HEAD_ROW}, {row: lockRow, height: ENTRY_LOCK_ROW}]));

  const tbody = document.createElement("tbody");
  for (let row = 0; row < n; row++) {
    const tr = document.createElement("tr");
    let qi = 0;
    tourLengths.forEach((tourSize, tourIndex) => {
      for (let i = 0; i < tourSize; i++) {
        const tourEnd = i === tourSize - 1 && tourIndex < tourLengths.length - 1;
        tr.appendChild(entryCell(qi, row, tourEnd, validationCounts[qi]));
        qi++;
      }
    });
    if (showShootoutControls) tr.appendChild(shootoutControlsBodyCell());
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  return table;
}

function buildInputShootoutTable(): HTMLElement | null {
  if (!entryNumbered() || entrySheet.shootoutRounds.length === 0) return null;
  const wrap = document.createElement("div");
  wrap.className = "od-shootout-entry-wrap";
  const questions = shootoutInputQuestions();
  const teamNumbers = shootoutInputTeamNumbers();
  if (questions.length === 0 || teamNumbers.length === 0) return null;

  const table = document.createElement("table");
  table.className = "entry-table od-shootout-entry-table" + (viewer ? " entry-readonly" : "");
  table.addEventListener("click", handleEntryClick);
  table.addEventListener("input", handleEntryInput);
  table.addEventListener("keydown", handleEntryKeydown);
  table.addEventListener("focusin", handleEntryFocus);
  table.addEventListener("focusout", handleEntryFocusOut);
  table.addEventListener("change", handleEntryChange);

  const colgroup = document.createElement("colgroup");
  const teamCol = document.createElement("col");
  teamCol.className = "col-entry-shootout-team";
  colgroup.appendChild(teamCol);
  for (const question of questions) {
    const c = document.createElement("col");
    c.className = "col-entry-shootout-check" + (question.lastInRound ? " col-entry-tour-end" : "");
    colgroup.appendChild(c);
  }
  if (!viewer) {
    const c = document.createElement("col");
    c.className = "col-entry-shootout-controls";
    colgroup.appendChild(c);
  }
  table.appendChild(colgroup);

  const roundHead = document.createElement("tr");
  roundHead.appendChild(th("", "od-shootout-meta-round-cell"));
  for (const question of questions) {
    const cls = "entry-q-head od-shootout-round-head" + (question.lastInRound ? " entry-tour-end" : "");
    roundHead.appendChild(th(question.firstInRound ? S.od.shootout.round(String(question.roundIndex + 1)) : "", cls));
  }
  if (!viewer) {
    roundHead.appendChild(shootoutControlsHeaderCell({rowSpan: SHOOTOUT_HEAD_ROWS}));
  }

  const numberHead = document.createElement("tr");
  numberHead.appendChild(shootoutMetaCell());
  for (const question of questions) {
    const cls = "entry-q-head" + (question.lastInRound ? " entry-tour-end" : "");
    numberHead.appendChild(th(question.number, cls));
  }

  const lockRow = document.createElement("tr");
  lockRow.appendChild(th("", "od-shootout-meta-lock-cell"));
  for (const question of questions) {
    const cls = "entry-lock-cell" + (question.lastInRound ? " entry-tour-end" : "");
    lockRow.appendChild(shootoutLockCell(question.roundIndex, question.questionIndex, cls));
  }
  table.appendChild(sheetHead([
    {row: roundHead, height: ENTRY_HEAD_ROW},
    {row: numberHead, height: ENTRY_HEAD_ROW},
    {row: lockRow, height: ENTRY_LOCK_ROW},
  ]));

  const tbody = document.createElement("tbody");
  const validationCounts = entrySheet.shootoutRounds.map((_, roundIndex) => buildShootoutInputValidationCounts(roundIndex));
  for (const number of teamNumbers) {
    const tr = document.createElement("tr");
    tr.appendChild(shootoutTeamCell(number));
    for (const question of questions) {
      const rowIndex = question.round.teams.indexOf(number);
      if (rowIndex < 0) {
        tr.appendChild(shootoutExcludedCell(question.lastInRound));
      } else {
        tr.appendChild(shootoutEntryCell(
          question.roundIndex,
          question.questionIndex,
          rowIndex,
          validationCounts[question.roundIndex]?.[question.questionIndex],
          question.lastInRound,
        ));
      }
    }
    if (!viewer) tr.appendChild(shootoutControlsBodyCell());
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}

interface ShootoutInputQuestion {
  round: ShootoutRound;
  roundIndex: number;
  questionIndex: number;
  number: number;
  firstInRound: boolean;
  lastInRound: boolean;
}

function shootoutInputQuestions(): ShootoutInputQuestion[] {
  const questions: ShootoutInputQuestion[] = [];
  let number = 1;
  entrySheet.shootoutRounds.forEach((round, roundIndex) => {
    const count = round.entries?.length || 0;
    for (let questionIndex = 0; questionIndex < count; questionIndex++) {
      questions.push({
        round,
        roundIndex,
        questionIndex,
        number,
        firstInRound: questionIndex === 0,
        lastInRound: questionIndex === count - 1 && roundIndex < entrySheet.shootoutRounds.length - 1,
      });
      number++;
    }
  });
  return questions;
}

function shootoutInputTeamNumbers(): number[] {
  const seen = new Set<number>();
  const numbers: number[] = [];
  for (const round of entrySheet.shootoutRounds) {
    for (const number of round.teams || []) {
      if (!number || seen.has(number)) continue;
      seen.add(number);
      numbers.push(number);
    }
  }
  return numbers;
}

function shootoutMetaCell(): HTMLTableCellElement {
  const cell = document.createElement("th");
  cell.className = "od-shootout-meta-cell";
  const inner = document.createElement("div");
  inner.className = "od-shootout-meta-inner";
  const title = document.createElement("div");
  title.className = "od-shootout-entry-title";
  title.textContent = S.od.shootout.title();
  inner.append(title);
  cell.appendChild(inner);
  return cell;
}

function shootoutThemeHeaders(): ScoreTableTheme[] {
  let questionNumber = 1;
  return entrySheet.shootoutRounds.map((round, roundIndex) => {
    const questionLabels = round.answers.map(() => questionNumber++);
    return {
      label: S.od.shootout.round(String(roundIndex + 1)),
      questionLabels,
      questionClassName: "question-head shootout-head",
      labelClassName: "theme-head shootout-head",
    };
  });
}

function shootoutControlsHeaderCell(attrs: {rowSpan?: number} = {}, options: {includeAddRound?: boolean; roundIndex?: number} = {}): HTMLTableCellElement {
  const cell = document.createElement("th");
  cell.className = "od-shootout-controls-head";
  if (attrs.rowSpan) cell.rowSpan = attrs.rowSpan;
  cell.appendChild(shootoutControlsPanel(options));
  return cell;
}

// shootoutControlsPanel is the shootout's buttons: a new round, and a
// question more or less in each round (or in the one roundIndex names).
function shootoutControlsPanel(options: {includeAddRound?: boolean; roundIndex?: number} = {}): HTMLElement {
  const panel = document.createElement("div");
  panel.className = "od-shootout-controls-panel";

  const includeAddRound = options.includeAddRound ?? true;
  if (includeAddRound) {
    const addRound = document.createElement("button");
    addRound.type = "button";
    addRound.className = "btn";
    addRound.textContent = S.od.shootout.addRound();
    addRound.disabled = !entryNumbered() || entrySheet.teams.length < 2;
    addRound.title = addRound.disabled ? S.od.shootout.addRoundBlocked() : S.od.shootout.addRound();
    addRound.addEventListener("click", openShootoutRoundDialog);
    panel.appendChild(addRound);
  }

  const roundIndexes = Number.isInteger(options.roundIndex)
    ? [options.roundIndex as number]
    : entrySheet.shootoutRounds.map((_, index) => index);
  roundIndexes.forEach((roundIndex) => {
    const round = entrySheet.shootoutRounds[roundIndex];
    if (!round) return;
    const group = document.createElement("span");
    group.className = "od-shootout-round-controls";

    const label = document.createElement("span");
    label.className = "od-shootout-round-label";
    label.textContent = S.od.shootout.round(String(roundIndex + 1));
    group.appendChild(label);

    const addQuestion = document.createElement("button");
    addQuestion.type = "button";
    addQuestion.className = "btn";
    addQuestion.textContent = S.od.shootout.addQuestion();
    addQuestion.addEventListener("click", () => addShootoutQuestion(roundIndex));
    group.appendChild(addQuestion);

    const removeQuestion = document.createElement("button");
    removeQuestion.type = "button";
    removeQuestion.className = "btn btn-danger";
    removeQuestion.textContent = S.od.shootout.removeQuestion();
    removeQuestion.addEventListener("click", () => removeShootoutQuestion(roundIndex));
    group.appendChild(removeQuestion);

    panel.appendChild(group);
  });
  return panel;
}

function shootoutControlsBodyCell(): HTMLElement {
  return td("", "od-shootout-controls-cell");
}

function shootoutTeamCell(number: number): HTMLTableCellElement {
  const cell = document.createElement("td");
  cell.className = "od-shootout-team-cell";
  const teamIndex = entryIndexByNumber(number);
  const name = document.createElement("span");
  name.textContent = teamIndex >= 0 ? teamLabel(teamIndex) : String(number || "");
  cell.appendChild(name);
  return cell;
}

function shootoutExcludedCell(tourEnd: boolean): HTMLElement {
  return td("", "od-shootout-excluded" + (tourEnd ? " entry-tour-end" : ""));
}

function shootoutLockCell(roundIndex: number, questionIndex: number, className: string): HTMLTableCellElement {
  const cell = document.createElement("th");
  cell.className = className;
  const label = document.createElement("label");
  label.className = "entry-lock-label";
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.className = "entry-lock-checkbox";
  cb.dataset.entryKind = "shootout";
  cb.dataset.round = String(roundIndex);
  cb.dataset.question = String(questionIndex);
  cb.checked = shootoutQuestionCompleted(roundIndex, questionIndex);
  makeViewerCheckboxReadonly(cb);
  label.appendChild(cb);
  cell.appendChild(label);
  return cell;
}

function shootoutCheckbox(roundIndex: number, questionIndex: number, rowIndex: number, checked: boolean): HTMLInputElement {
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "shootout-entry-checkbox";
  checkbox.dataset.entryKind = "shootout";
  checkbox.dataset.round = String(roundIndex);
  checkbox.dataset.question = String(questionIndex);
  checkbox.dataset.row = String(rowIndex);
  checkbox.checked = checked;
  makeViewerCheckboxReadonly(checkbox);
  return checkbox;
}

function shootoutEntryCell(roundIndex: number, questionIndex: number, rowIndex: number, validationCounts: Map<number, number> | undefined, tourEnd = false): HTMLTableCellElement {
  const cell = document.createElement("td");
  cell.className = "entry-cell od-shootout-check-cell" + (tourEnd ? " entry-tour-end" : "");
  cell.dataset.entryKind = "shootout";
  cell.dataset.round = String(roundIndex);
  cell.dataset.question = String(questionIndex);
  cell.dataset.row = String(rowIndex);
  cell.setAttribute("role", "gridcell");
  const round = entrySheet.shootoutRounds[roundIndex];
  const value = shootoutEntryValue(roundIndex, questionIndex, rowIndex);
  const label = document.createElement("label");
  label.className = "shootout-entry-check-label";
  label.appendChild(shootoutCheckbox(roundIndex, questionIndex, rowIndex, Boolean(value && value === round?.teams?.[rowIndex])));
  cell.appendChild(label);
  markShootoutEntryCellValidity(cell, validationCounts);
  return cell;
}

// buildNumberingGuard renders the numbering guard's block: the message shown in
// place of the input sheet while any team still lacks a number. The server
// enforces the same rule on writes (requireNumberedTeams → 409).
function buildNumberingGuard(): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "od-input-gate";
  const msg = document.createElement("p");
  const venue = gameVenue(gameInit) || od.isSynch(docState);
  msg.appendChild(document.createTextNode(venue ? S.od.guard.leadVenue() : S.od.guard.lead()));
  const phrase = venue ? S.od.guard.venuePage() : S.od.guard.numbers();
  if (viewer || !route.festID) {
    msg.appendChild(document.createTextNode(phrase));
  } else {
    const link = document.createElement("a");
    link.href = numberingURL();
    link.textContent = phrase;
    msg.appendChild(link);
  }
  msg.appendChild(document.createTextNode("."));
  wrap.appendChild(msg);
  // Name the teams that are actually missing one: in a 30-team fest a single
  // blank is invisible in the roster, and hunting for it costs the operator
  // minutes on a tournament day.
  const missing = unnumberedTeamLabels();
  if (missing.length) {
    const detail = document.createElement("p");
    detail.textContent = S.od.guard.missing(missing.join(", "));
    wrap.appendChild(detail);
  }
  return wrap;
}

// unnumberedTeamLabels lists the teams the numbering guard is waiting on.
function unnumberedTeamLabels(): string[] {
  const labels: string[] = [];
  for (let i = 0; i < entrySheet.teams.length; i++) {
    if (!entryTeamNumber(i)) labels.push(teamLabel(i));
  }
  return labels;
}

function lockCell(qIndex: number, className: string): HTMLTableCellElement {
  const cell = document.createElement("th");
  cell.className = className;
  const label = document.createElement("label");
  label.className = "entry-lock-label";
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.className = "entry-lock-checkbox";
  cb.dataset.q = String(qIndex);
  cb.checked = Boolean(entrySheet.completed[qIndex]);
  makeViewerCheckboxReadonly(cb);
  label.appendChild(cb);
  cell.appendChild(label);
  return cell;
}

function makeViewerCheckboxReadonly(checkbox: HTMLInputElement): void {
  if (!viewer) return;
  checkbox.setAttribute("aria-disabled", "true");
  checkbox.addEventListener("click", preventViewerCheckboxToggle);
  checkbox.addEventListener("keydown", preventViewerCheckboxKeydown);
}

function preventViewerCheckboxToggle(event: Event): void {
  event.preventDefault();
  event.stopPropagation();
}

function preventViewerCheckboxKeydown(event: KeyboardEvent): void {
  if (event.key !== " " && event.key !== "Enter") return;
  event.preventDefault();
  event.stopPropagation();
}

function entryCell(qIndex: number, rowIndex: number, tourEnd: boolean, validationCounts: Map<number, number>): HTMLTableCellElement {
  const td = document.createElement("td");
  td.className = "entry-cell" + (tourEnd ? " entry-tour-end" : "");
  td.dataset.venue = String(sheetVenue);
  td.dataset.q = String(qIndex);
  td.dataset.row = String(rowIndex);
  if (!viewer) td.tabIndex = 0;
  td.setAttribute("role", "gridcell");
  applyEntryCellDisplay(td, qIndex, rowIndex);
  markEntryCellValidity(td, qIndex, validationCounts);
  return td;
}

function entryCellShowsCoffin(qIndex: number, rowIndex: number): boolean {
  // A minus game's wrong answer in the first row stays in sight.
  return rowIndex === 0 && Boolean(entrySheet.completed[qIndex]) && entryValidEntries(qIndex) === 0 && (entrySheet.entries[qIndex]?.[0] || 0) >= 0;
}

function applyEntryCellDisplay(td: HTMLElement, qIndex: number, rowIndex: number): void {
  const contested = contestedAtEntryCell(qIndex, rowIndex);
  td.classList.toggle("od-contested", contested?.status === "pending");
  td.classList.toggle("od-contested-accepted", contested?.status === "accepted");
  td.classList.toggle("od-contested-rejected", contested?.status === "rejected");
  td.title = contested ? contestedText(qIndex, entryDocNumber(contested.number)) : "";
  if (contested) {
    td.textContent = String(contested.number);
    return;
  }
  if (entryCellShowsCoffin(qIndex, rowIndex)) {
    td.textContent = "⚰️";
    return;
  }
  const value = entrySheet.entries[qIndex]?.[rowIndex] || 0;
  td.textContent = value ? String(value) : "";
  td.classList.toggle("entry-wrong", value < 0);
}

// A contested answer is not an entry and has no row of its own: a column's contested answers
// take its free rows, in team number order.
function contestedRows(): Array<Map<number, ODContested>> {
  if (contestedRowsCache) return contestedRowsCache;
  const byQuestion = Array.from({length: totalQuestions}, () => new Map<number, ODContested>());
  const sorted = (entrySheet.contested || []).slice().sort((a, b) => a.number - b.number);
  for (const item of sorted) {
    const rows = byQuestion[item.question];
    const values = entrySheet.entries[item.question] || [];
    if (!rows || values.includes(item.number)) continue;
    let row = 0;
    while (row < entrySheet.teams.length && (values[row] || rows.has(row))) row++;
    if (row < entrySheet.teams.length) rows.set(row, item);
  }
  contestedRowsCache = byQuestion;
  return byQuestion;
}

function contestedAtEntryCell(qIndex: number, rowIndex: number): ODContested | undefined {
  return contestedRows()[qIndex]?.get(rowIndex);
}

// refreshEntryColumn repaints a column in place (the input pane is cached,
// not rebuilt): the coffin on its first row, and every row when contested answers share
// the column, since an entry typed into a free row moves them down.
function refreshEntryColumn(qIndex: number): void {
  if (!Number.isInteger(qIndex)) return;
  const lastRow = contestedRows()[qIndex]?.size ? entrySheet.teams.length - 1 : 0;
  for (let row = 0; row <= lastRow; row++) {
    const editorCell = activeEntryEditor?.cell;
    if (editorCell && Number(editorCell.dataset.q) === qIndex && Number(editorCell.dataset.row) === row) continue;
    const cell = entryCellNode(qIndex, row);
    if (cell) applyEntryCellDisplay(cell, qIndex, row);
  }
}

function buildInputValidationCounts(): Array<Map<number, number>> {
  const counts: Array<Map<number, number>> = [];
  for (let q = 0; q < totalQuestions; q++) counts.push(inputValidationCounts(q));
  return counts;
}

function inputValidationCounts(qIndex: number): Map<number, number> {
  const counts = new Map<number, number>();
  const list = entrySheet.entries[qIndex] || [];
  for (const raw of list) {
    // A team entered both right and wrong on one question is a duplicate.
    const value = minus ? Math.abs(raw) : raw;
    if (!value) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return counts;
}

function markEntryCellValidity(cell: HTMLElement, qIndex: number, counts: Map<number, number> = inputValidationCounts(qIndex)): void {
  if (isShootoutEntryCell(cell)) {
    markShootoutEntryCellValidity(cell);
    return;
  }
  const rowIndex = Number(cell.dataset.row);
  const value = entrySheet.entries[qIndex]?.[rowIndex] || 0;
  const raw = value ? String(value) : "";
  if (!raw) {
    cell.classList.remove("entry-input-bad", "entry-input-dup");
    syncActiveEditorValidity(cell);
    return;
  }
  const n = Number(raw);
  const known = entryIndexByNumber(n) >= 0;
  const dup = (counts.get(minus ? Math.abs(n) : n) || 0) > 1;
  cell.classList.toggle("entry-input-bad", !known);
  cell.classList.toggle("entry-input-dup", known && dup);
  syncActiveEditorValidity(cell);
}

function buildShootoutInputValidationCounts(roundIndex: number): Array<Map<number, number>> {
  const round = entrySheet.shootoutRounds[roundIndex];
  if (!round) return [];
  return round.entries.map((_, questionIndex) => shootoutInputValidationCounts(roundIndex, questionIndex));
}

function shootoutInputValidationCounts(roundIndex: number, questionIndex: number): Map<number, number> {
  const counts = new Map<number, number>();
  const round = entrySheet.shootoutRounds[roundIndex];
  const list = round?.entries?.[questionIndex] || [];
  for (const value of list) {
    if (!value) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return counts;
}

function markShootoutEntryCellValidity(cell: HTMLElement, counts: Map<number, number> | null | undefined = null): void {
  const roundIndex = Number(cell.dataset.round);
  const questionIndex = Number(cell.dataset.question);
  const rowIndex = Number(cell.dataset.row);
  const round = entrySheet.shootoutRounds[roundIndex];
  const value = round?.entries?.[questionIndex]?.[rowIndex] || 0;
  const raw = value ? String(value) : "";
  if (!raw) {
    cell.classList.remove("entry-input-bad", "entry-input-dup");
    syncActiveEditorValidity(cell);
    syncShootoutCheckValidity(cell);
    return;
  }
  const n = Number(raw);
  const currentCounts = counts || shootoutInputValidationCounts(roundIndex, questionIndex);
  const known = Boolean(round?.teams?.includes(n));
  const dup = (currentCounts.get(n) || 0) > 1;
  cell.classList.toggle("entry-input-bad", !known);
  cell.classList.toggle("entry-input-dup", known && dup);
  syncActiveEditorValidity(cell);
  syncShootoutCheckValidity(cell);
}

function syncActiveEditorValidity(cell: Element): void {
  if (!activeEntryEditor || activeEntryEditor.cell !== cell) return;
  activeEntryEditor.input.classList.toggle("entry-input-bad", cell.classList.contains("entry-input-bad"));
  activeEntryEditor.input.classList.toggle("entry-input-dup", cell.classList.contains("entry-input-dup"));
}

function syncShootoutCheckValidity(cell: Element): void {
  const checkbox = cell.querySelector(".shootout-entry-checkbox");
  if (!checkbox) return;
  checkbox.classList.toggle("entry-input-bad", cell.classList.contains("entry-input-bad"));
  checkbox.classList.toggle("entry-input-dup", cell.classList.contains("entry-input-dup"));
}

function updateInputValidity(qIndex: number | null = null): void {
  const selector = qIndex === null ? ".entry-cell" : `.entry-cell[data-q="${qIndex}"]`;
  const cells = entryRoot().querySelectorAll<HTMLElement>(selector);
  const counts = qIndex === null ? buildInputValidationCounts() : inputValidationCounts(qIndex);
  for (const cell of cells) {
    if (isShootoutEntryCell(cell)) {
      markShootoutEntryCellValidity(cell);
    } else {
      const qi = Number(cell.dataset.q);
      markEntryCellValidity(cell, qi, Array.isArray(counts) ? counts[qi] : counts);
    }
  }
}

function updateShootoutInputValidity(roundIndex: number, questionIndex: number): void {
  const selector = `.entry-cell[data-entry-kind="shootout"][data-round="${cssEscape(String(roundIndex))}"][data-question="${cssEscape(String(questionIndex))}"]`;
  const counts = shootoutInputValidationCounts(roundIndex, questionIndex);
  for (const cell of odRoot.querySelectorAll<HTMLElement>(selector)) {
    markShootoutEntryCellValidity(cell, counts);
  }
}

function isShootoutEntryCell(cell: Element | null | undefined): boolean {
  return Boolean(cell?.classList?.contains("od-shootout-check-cell"));
}

function shootoutEntryValue(roundIndex: number, questionIndex: number, rowIndex: number): number {
  return entrySheet.shootoutRounds[roundIndex]?.entries?.[questionIndex]?.[rowIndex] || 0;
}

function setShootoutEntryValue(roundIndex: number, questionIndex: number, rowIndex: number, value: number): boolean {
  const round = entrySheet.shootoutRounds[roundIndex];
  if (!round?.entries?.[questionIndex]) return false;
  round.entries[questionIndex][rowIndex] = value;
  syncShootoutAnswersFromEntries(round, questionIndex);
  return true;
}


function handleEntryDoubleClick(event: MouseEvent): void {
  if (viewer) return;
  const cell = closestFromTarget(event.target, ".entry-cell");
  if (!cell || !entryCellPosition(cell)) return;
  openEntryEditor(cell);
}

function handleEntryClick(event: MouseEvent): void {
  if (event.target instanceof HTMLInputElement) return;
  const cell = closestFromTarget(event.target, ".entry-cell");
  if (!cell || viewer || !isShootoutEntryCell(cell)) return;
  cell.querySelector<HTMLElement>(".shootout-entry-checkbox")?.focus();
}

function handleEntryInput(event: Event): void {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.classList.contains("entry-input")) return;
  const parsed = parseEntryInput(input);
  input.value = parsed.display;
  if (input.dataset.entryKind === "shootout") {
    const roundIndex = Number(input.dataset.round);
    const questionIndex = Number(input.dataset.question);
    const rowIndex = Number(input.dataset.row);
    if (!Number.isInteger(roundIndex) || !Number.isInteger(questionIndex) || !Number.isInteger(rowIndex)) return;
    if (parsed.pending) {
      updateEntrySuggest(input);
      return;
    }
    if (!setShootoutEntryValue(roundIndex, questionIndex, rowIndex, parsed.value)) return;
    closeEntrySuggest();
    invalidateTabCache("detailed", "results", "screen", "personal");
    updateShootoutInputValidity(roundIndex, questionIndex);
    saveState(["shootoutRounds"], entrySheet.shootoutRounds);
    return;
  }
  const qIndex = Number(input.dataset.q);
  const rowIndex = Number(input.dataset.row);
  if (!Number.isInteger(qIndex) || !Number.isInteger(rowIndex)) return;
  if (parsed.pending) {
    updateEntrySuggest(input);
    return;
  }
  entrySheet.entries[qIndex][rowIndex] = parsed.value;
  closeEntrySuggest();
  invalidateScoreCaches();
  updateInputValidity(qIndex);
  refreshEntryColumn(qIndex);
  if (entrySheet.completed[qIndex]) refreshEntryQuestionHead(qIndex);
  saveState(["entries", qIndex, rowIndex], parsed.value);
}

function handleEntryKeydown(event: KeyboardEvent): void {
  const input = event.target;
  if (input instanceof HTMLInputElement && input.classList.contains("entry-lock-checkbox")) {
    handleEntryLockKeydown(event, input);
    return;
  }
  const cell = closestFromTarget(event.target, ".entry-cell");
  // A key on a cell itself is the sheet cursor's (sheet-cursor.ts).
  if (!(input instanceof HTMLInputElement) || !input.classList.contains("entry-input")) return;
  if (handleEntrySuggestKeydown(event, input)) return;
  // Escape leaves edit mode: drop the inline input and return to the cell's
  // (non-editing) selected entrySheet. The value is already committed live on input.
  if (event.key === "Escape") {
    event.preventDefault();
    closeEntryEditor();
    cell?.focus({preventScroll: true});
    return;
  }
  const pos = entryCellPosition(cell);
  if (event.key === "?" && contestedEnter && pos) {
    event.preventDefault();
    closeEntryEditor();
    openContested(pos.q, pos.row);
    return;
  }
  if (input.dataset.entryKind === "shootout") {
    const roundIndex = Number(input.dataset.round);
    const questionIndex = Number(input.dataset.question);
    const rowIndex = Number(input.dataset.row);
    if (event.key === "Enter" || event.key === "ArrowDown") {
      event.preventDefault();
      focusShootoutInput(roundIndex, questionIndex, rowIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusShootoutInput(roundIndex, questionIndex, rowIndex - 1);
    } else if (event.key === "ArrowLeft" && input.selectionStart === 0 && input.selectionEnd === 0) {
      event.preventDefault();
      focusShootoutInput(roundIndex, questionIndex - 1, rowIndex);
    } else if (event.key === "ArrowRight" && input.selectionStart === input.value.length && input.selectionEnd === input.value.length) {
      event.preventDefault();
      focusShootoutInput(roundIndex, questionIndex + 1, rowIndex);
    }
    return;
  }
  const qIndex = Number(input.dataset.q);
  const rowIndex = Number(input.dataset.row);
  if (event.key === "Tab") {
    // Move the cursor one column over (single selection, no editor) instead of
    // letting the browser tab-focus the next cell on top of the lingering one.
    event.preventDefault();
    closeEntryEditor();
    sheet.select({row: rowIndex, col: qIndex + (event.shiftKey ? -1 : 1)});
  } else if (event.key === "Enter" || event.key === "ArrowDown") {
    event.preventDefault();
    focusInput(qIndex, rowIndex + 1);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    // From the top row, step up to the column's lock (tickbox) so the operator
    // can confirm the column from the keyboard.
    if (rowIndex === 0) {
      closeEntryEditor();
      focusLockCheckbox(qIndex);
    } else {
      focusInput(qIndex, rowIndex - 1);
    }
  } else if (event.key === "ArrowLeft" && input.selectionStart === 0 && input.selectionEnd === 0) {
    event.preventDefault();
    focusInput(qIndex - 1, rowIndex);
  } else if (event.key === "ArrowRight" && input.selectionStart === input.value.length && input.selectionEnd === input.value.length) {
    event.preventDefault();
    focusInput(qIndex + 1, rowIndex);
  }
}

// handleEntryLockKeydown drives the column lock (tickbox) from the keyboard:
// Space toggles it natively; Enter toggles too (native checkboxes ignore Enter);
// ArrowDown drops back into the column's top entry cell.
function handleEntryLockKeydown(event: KeyboardEvent, checkbox: HTMLInputElement): void {
  if (viewer) return;
  if (event.key === "Enter") {
    event.preventDefault();
    checkbox.checked = !checkbox.checked;
    checkbox.dispatchEvent(new Event("change", {bubbles: true}));
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    if (checkbox.dataset.entryKind === "shootout") {
      focusShootoutInput(Number(checkbox.dataset.round), Number(checkbox.dataset.question), 0);
    } else {
      const qIndex = Number(checkbox.dataset.q);
      if (Number.isInteger(qIndex)) sheet.select({row: 0, col: qIndex});
    }
  }
}

// focusLockCheckbox moves keyboard focus to a (non-shootout) column's tickbox.
function lockCheckboxNode(qIndex: number): HTMLInputElement | null {
  return entryRoot().querySelector<HTMLInputElement>(
    `.entry-lock-checkbox[data-q="${cssEscape(String(qIndex))}"]:not([data-entry-kind="shootout"])`);
}

function focusLockCheckbox(qIndex: number): boolean {
  const cb = lockCheckboxNode(qIndex);
  if (!cb) return false;
  // Moving onto the tickbox is a move, not a copy: drop the cell cursor so it
  // doesn't stay highlighted on the row below.
  sheet.clear();
  positionInvertOverlay();
  clearActiveEntryRows();
  cb.focus();
  return true;
}

document.addEventListener("keydown", handleUndoKeydown);

function handleUndoKeydown(event: KeyboardEvent): void {
  if (viewer || event.defaultPrevented) return;
  if (!event.metaKey && !event.ctrlKey) return;
  if (event.shiftKey || event.altKey) return;
  if (event.key.toLowerCase() !== "z") return;
  const target = event.target;
  const editable = target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement
    || Boolean(target instanceof HTMLElement && target.isContentEditable);
  if (editable) return;
  if (performUndo()) event.preventDefault();
}

function handleEntryFocus(event: FocusEvent): void {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.classList.contains("shootout-entry-checkbox")) {
    markActiveEntryRow(target.closest("td"));
    return;
  }
  if (target instanceof HTMLInputElement && target.classList.contains("entry-input")) {
    markActiveEntryRow(target.closest("td"));
    target.select();
    return;
  }
  const cell = closestFromTarget(target, ".entry-cell");
  if (cell && !viewer) {
    markActiveEntryRow(cell);
    const pos = entryCellPosition(cell);
    if (pos && !sheet.focus) sheet.select({row: pos.row, col: pos.q}, undefined, {focus: false});
  }
}

function handleEntryFocusOut(event: FocusEvent): void {
  if (!activeEntryEditor || event.target !== activeEntryEditor.input) return;
  if (entrySuggest?.list?.contains(event.relatedTarget as Node | null)) return;
  if (activeEntryEditor.cell.contains(event.relatedTarget as Node | null)) return;
  closeEntryEditor();
}

function openEntryEditor(cell: HTMLElement): void {
  if (viewer) return;
  if (activeEntryEditor?.cell === cell) {
    activeEntryEditor.input.focus();
    activeEntryEditor.input.select();
    return;
  }
  closeEntryEditor();
  const shootout = isShootoutEntryCell(cell);
  const qIndex = Number(cell.dataset.q);
  const rowIndex = Number(cell.dataset.row);
  if (!Number.isInteger(rowIndex) || (!shootout && !Number.isInteger(qIndex))) return;
  markActiveEntryRow(cell);
  if (!shootout) sheet.select({row: rowIndex, col: qIndex}, undefined, {focus: false});
  const input = document.createElement("input");
  input.type = "text";
  // On touch devices suppress the native keyboard (inputmode="none") and drive
  // entry with our own virtual keypad — the OS numeric keypad looks out of place
  // and, on iOS, has no Return key. The input stays focused so its caret and
  // selection still work. On desktop the physical keyboard handles entry (and
  // typing a team name to filter the suggest list), so keep the numeric hint.
  input.inputMode = coarsePointer ? "none" : "numeric";
  input.className = "entry-input";
  if (shootout) {
    input.dataset.entryKind = "shootout";
    input.dataset.round = cell.dataset.round;
    input.dataset.question = cell.dataset.question;
  } else {
    input.dataset.venue = cell.dataset.venue;
    input.dataset.q = String(qIndex);
  }
  input.dataset.row = String(rowIndex);
  input.maxLength = ENTRY_INPUT_MAX_LENGTH;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-autocomplete", "list");
  const value = shootout
    ? shootoutEntryValue(Number(cell.dataset.round), Number(cell.dataset.question), rowIndex)
    : entrySheet.entries[qIndex][rowIndex];
  input.value = value ? String(value) : "";
  cell.textContent = "";
  cell.classList.add("entry-editing");
  cell.appendChild(input);
  activeEntryEditor = {cell, input};
  syncActiveEditorValidity(cell);
  input.focus();
  input.select();
  ensureEntryKeypad().show();
  scrollCellAboveKeypad(cell);
}

// scrollCellAboveKeypad nudges the active cell out from behind the fixed
// keypad. The browser auto-scrolls focused inputs above the OS keyboard, but our
// keypad is just an overlay, so we do it ourselves within the sheet scroller.
function scrollCellAboveKeypad(cell: HTMLElement): void {
  const padHeight = entryKeypad?.height?.() || 0;
  if (!padHeight) return;
  const frame = scrollFrame();
  if (!frame) return;
  const vv = window.visualViewport;
  const viewBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
  const padTop = viewBottom - padHeight;
  const rect = cell.getBoundingClientRect();
  const margin = KEYPAD_MARGIN_PX;
  if (rect.bottom > padTop - margin) {
    frame.scrollTop += rect.bottom - (padTop - margin);
  }
}

function closeEntryEditor(): void {
  if (!activeEntryEditor) return;
  closeEntrySuggest();
  const {cell, input} = activeEntryEditor;
  const shootout = isShootoutEntryCell(cell);
  const qIndex = Number(cell.dataset.q);
  const rowIndex = Number(cell.dataset.row);
  activeEntryEditor = null;
  input.remove();
  cell.classList.remove("entry-editing");
  if (shootout) {
    const value = shootoutEntryValue(Number(cell.dataset.round), Number(cell.dataset.question), rowIndex);
    cell.textContent = value ? String(value) : "";
    markShootoutEntryCellValidity(cell);
  } else {
    applyEntryCellDisplay(cell, qIndex, rowIndex);
    markEntryCellValidity(cell, qIndex);
  }
  entryKeypad?.hide();
}

function parseEntryInput(input: HTMLInputElement): {display: string; value: number; pending: boolean} {
  const raw = input.value.trim();
  if (/^\d*$/.test(raw)) {
    return {display: raw, value: raw === "" ? 0 : Number(raw), pending: false};
  }
  // A minus game's wrong answer: «-5» is team 5 answering wrong. The shootout
  // has no wrong answers.
  if (minus && input.dataset.entryKind !== "shootout" && /^-\d*$/.test(raw)) {
    return {display: raw, value: raw === "-" ? 0 : Number(raw), pending: false};
  }
  return {display: raw, value: 0, pending: true};
}

function entrySuggestOptions(input: HTMLInputElement): EntrySuggestOption[] {
  const shootout = input.dataset.entryKind === "shootout";
  if (shootout) {
    const round = entrySheet.shootoutRounds[Number(input.dataset.round)];
    return (round?.teams || []).map(entrySuggestOptionForNumber).filter((option): option is EntrySuggestOption => Boolean(option));
  }
  return entrySheet.teams
    .map((_, teamIndex) => entrySuggestOptionForNumber(entryTeamNumber(teamIndex)))
    .filter((option): option is EntrySuggestOption => Boolean(option));
}

function entrySuggestOptionForNumber(number: number): EntrySuggestOption | null {
  const teamIndex = entryIndexByNumber(number);
  if (teamIndex < 0) return null;
  return {number, label: teamLabel(teamIndex)};
}

function updateEntrySuggest(input: HTMLInputElement): void {
  const query = input.value.trim().toLocaleLowerCase("ru");
  if (!query || /^\d+$/.test(query)) {
    closeEntrySuggest();
    return;
  }
  const matches = entrySuggestOptions(input)
    .filter((option) => option.label.toLocaleLowerCase("ru").includes(query))
    .sort((a, b) => teamNameCollator.compare(a.label, b.label) || a.number - b.number)
    .slice(0, ENTRY_SUGGEST_LIMIT);
  if (matches.length === 0) {
    closeEntrySuggest();
    return;
  }
  if (!entrySuggest) {
    const list = document.createElement("div");
    list.className = "popover scroll-fade-y entry-suggest";
    list.tabIndex = -1;
    document.body.appendChild(list);
    entrySuggest = {input, list, items: [], active: 0};
  }
  entrySuggest.input = input;
  entrySuggest.items = matches;
  entrySuggest.active = 0;
  renderEntrySuggest();
}

function entrySuggestButton(option: EntrySuggestOption, index: number, active: boolean): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "entry-suggest-option" + (active ? " active" : "");
  button.dataset.index = String(index);
  button.innerHTML = "";
  const badge = document.createElement("span");
  badge.className = "team-number-badge";
  badge.textContent = String(option.number);
  const name = document.createElement("span");
  name.textContent = option.label;
  button.append(badge, name);
  button.addEventListener("mousedown", (event) => {
    event.preventDefault();
    chooseEntrySuggest(index);
  });
  return button;
}

function renderEntrySuggest(): void {
  if (!entrySuggest) return;
  const {input, list, items, active} = entrySuggest;
  list.replaceChildren();
  items.forEach((option, index) => list.appendChild(entrySuggestButton(option, index, index === active)));
  const rect = input.getBoundingClientRect();
  list.style.left = `${Math.round(rect.left)}px`;
  list.style.top = `${Math.round(rect.bottom + 2)}px`;
  list.style.width = `${Math.max(ENTRY_SUGGEST_MIN_WIDTH_PX, Math.round(rect.width))}px`;
}

function closeEntrySuggest(): void {
  if (!entrySuggest) return;
  entrySuggest.list.remove();
  entrySuggest = null;
}

function handleEntrySuggestKeydown(event: KeyboardEvent, input: HTMLInputElement): boolean {
  if (!entrySuggest || entrySuggest.input !== input) return false;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    entrySuggest.active = Math.min(entrySuggest.active + 1, entrySuggest.items.length - 1);
    renderEntrySuggest();
    return true;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    entrySuggest.active = Math.max(entrySuggest.active - 1, 0);
    renderEntrySuggest();
    return true;
  }
  if (event.key === "Enter" || event.key === "Tab") {
    event.preventDefault();
    chooseEntrySuggest(entrySuggest.active);
    return true;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    closeEntrySuggest();
    return true;
  }
  return false;
}

function chooseEntrySuggest(index: number): void {
  if (!entrySuggest) return;
  const option = entrySuggest.items[index];
  const input = entrySuggest.input;
  if (!option || !input) return;
  input.value = String(option.number);
  closeEntrySuggest();
  input.dispatchEvent(new Event("input", {bubbles: true}));
  input.focus();
  input.select();
}

function handleEntryChange(event: Event): void {
  const shootoutCheckbox = event.target;
  if (shootoutCheckbox instanceof HTMLInputElement && shootoutCheckbox.classList.contains("shootout-entry-checkbox")) {
    const roundIndex = Number(shootoutCheckbox.dataset.round);
    const questionIndex = Number(shootoutCheckbox.dataset.question);
    const rowIndex = Number(shootoutCheckbox.dataset.row);
    const round = entrySheet.shootoutRounds[roundIndex];
    const value = shootoutCheckbox.checked ? round?.teams?.[rowIndex] || 0 : 0;
    if (!setShootoutEntryValue(roundIndex, questionIndex, rowIndex, value)) return;
    invalidateTabCache("detailed", "results", "screen", "personal");
    updateShootoutInputValidity(roundIndex, questionIndex);
    saveState(["shootoutRounds"], entrySheet.shootoutRounds);
    return;
  }
  const cb = event.target;
  if (!(cb instanceof HTMLInputElement) || !cb.classList.contains("entry-lock-checkbox")) return;
  if (cb.dataset.entryKind === "shootout") {
    const roundIndex = Number(cb.dataset.round);
    const questionIndex = Number(cb.dataset.question);
    const round = entrySheet.shootoutRounds[roundIndex];
    if (!round?.completed || !Number.isInteger(questionIndex)) return;
    round.completed[questionIndex] = cb.checked;
    invalidateTabCache("detailed", "results", "screen", "personal");
    saveState(["shootoutRounds"], entrySheet.shootoutRounds);
    return;
  }
  const qIndex = Number(cb.dataset.q);
  if (!Number.isInteger(qIndex)) return;
  entrySheet.completed[qIndex] = cb.checked;
  invalidateScoreCaches();
  updateHeaderProgress();
  refreshEntryColumn(qIndex);
  refreshEntryQuestionHead(qIndex);
  saveState(["completed", qIndex], cb.checked);
}

function focusInput(qIndex: number, rowIndex: number): void {
  if (qIndex === totalQuestions && entrySheet.shootoutRounds.length > 0) {
    focusShootoutInput(0, 0, rowIndex);
    return;
  }
  if (qIndex < 0 || qIndex >= totalQuestions) return;
  if (rowIndex < 0 || rowIndex >= entrySheet.teams.length) return;
  const sel = `.entry-cell[data-q="${qIndex}"][data-row="${rowIndex}"]`;
  const cell = entryRoot().querySelector<HTMLElement>(sel);
  if (cell) openEntryEditor(cell);
}

function focusShootoutInput(roundIndex: number, questionIndex: number, rowIndex: number): void {
  const round = entrySheet.shootoutRounds[roundIndex];
  if (!round) return;
  if (questionIndex < 0 && roundIndex > 0) {
    const previous = entrySheet.shootoutRounds[roundIndex - 1];
    focusShootoutInput(roundIndex - 1, previous.entries.length - 1, rowIndex);
    return;
  }
  if (questionIndex >= round.entries.length && roundIndex < entrySheet.shootoutRounds.length - 1) {
    focusShootoutInput(roundIndex + 1, 0, rowIndex);
    return;
  }
  if (questionIndex < 0 || questionIndex >= round.entries.length) return;
  if (rowIndex < 0 || rowIndex >= round.teams.length) return;
  const sel = `.entry-cell[data-entry-kind="shootout"][data-round="${cssEscape(String(roundIndex))}"][data-question="${cssEscape(String(questionIndex))}"][data-row="${cssEscape(String(rowIndex))}"]`;
  const cell = odRoot.querySelector<HTMLElement>(sel);
  const checkbox = cell?.querySelector<HTMLElement>(".shootout-entry-checkbox");
  if (checkbox && !viewer) checkbox.focus();
}

function clearActiveEntryRows(): void {
  if (activeEntryRows.length > 0) {
    activeEntryRows.forEach((row) => row.classList.remove("active-entry-row"));
    activeEntryRows = [];
    return;
  }
  odRoot.querySelectorAll(".active-entry-row").forEach((row) => row.classList.remove("active-entry-row"));
}

function markActiveEntryRow(cell: Element | null): void {
  if (!cell || viewer) return;
  clearActiveEntryRows();
  const row = cell.closest("tr");
  if (!row) return;
  row.classList.add("active-entry-row");
  activeEntryRows = [row];
}

// === contested answers ===
//
// The texts come from the server's own endpoint, never from the document, so
// a viewer never has them. Numbers: the dialog and the input sheet speak the
// sheet's (a venue's own in a synch fest), the server and the document the
// Game's.

function entryDocNumber(number: number): number {
  const team = entrySheet.teams[entryIndexByNumber(number)];
  return team?.festNumber ?? team?.number ?? 0;
}

function docNumberOf(teamIndex: number): number {
  const team = state.teams[teamIndex];
  return team?.festNumber ?? team?.number ?? 0;
}

function contestedText(qIndex: number, docNumber: number): string {
  return contestedTexts.find((item) => item.question === qIndex && item.number === docNumber)?.answer || "";
}

// docTeamLabel names a team as its hosts know it: in a synch fest by its
// number at its venue, with the venue.
function docTeamLabel(number: number): string {
  const team = docState.teams.find((item) => item.number === number);
  if (!team) return String(number);
  const venue = gameSheets.find((sheet) => sheet.id === team.venue);
  return venue && team.venueNumber ? `${team.venueNumber}. ${team.name} (${venue.title})` : `${number}. ${team.name}`;
}

// openContested opens the dialog on a question, for the team whose contested answer
// (or entry) is in the row, or for a team still to be typed.
function openContested(qIndex: number | null, rowIndex: number): void {
  const shown = qIndex === null ? undefined : contestedAtEntryCell(qIndex, rowIndex);
  const number = shown?.number || (qIndex === null ? 0 : entrySheet.entries[qIndex]?.[rowIndex] || 0);
  const docNumber = shown ? entryDocNumber(shown.number) : 0;
  const existing = shown && contestedTexts.find((item) => item.question === qIndex && item.number === docNumber);
  openContestedDialog({
    question: qIndex,
    questions: totalQuestions,
    venue: gameSheets.find((venue) => venue.id === sheetVenue)?.title,
    number,
    existing,
    known: contestedTexts,
    teamName: (typed) => {
      const index = entryIndexByNumber(typed);
      return index >= 0 ? entrySheet.teams[index].name : null;
    },
    save: (question, typed, answer) => void saveContested(question, typed, answer, existing),
    remove: () => void writeContested("DELETE", "", {question: qIndex, number: docNumber}),
  });
}

// saveContested records the answer for every team typed; a contested answer moved
// off its team or its question leaves them first, since the server keys them
// by both.
async function saveContested(qIndex: number, typed: number[], answer: string, existing: ContestedText | undefined): Promise<void> {
  const numbers = typed.map(entryDocNumber);
  const moved = existing && (existing.question !== qIndex || !numbers.includes(existing.number));
  if (existing && moved && !await writeContested("DELETE", "", {question: existing.question, number: existing.number})) return;
  await writeContested("POST", "", {question: qIndex, numbers, answer});
}

function ruleContested(group: {question: number; answer: string}, status: string): void {
  void writeContested("PUT", "/ruling", {question: group.question, answer: group.answer, status});
}

async function writeContested(method: string, path: string, body: object): Promise<boolean> {
  if (!route.apiBase) return false;
  const list = await sendContested(route.apiBase, method, path, body);
  if (list) adoptContestedTexts(list);
  return list !== null;
}

// contestedMark is a contested answer on the standings' cells: a pending one is
// yellow with a question mark, an accepted one a taken question like any
// other, a rejected one a miss.
function contestedMark(teamIndex: number, qIndex: number, answered: boolean): {pending: boolean; title: string} {
  const contested = od.contestedAt(state, teamIndex, qIndex);
  return {pending: !answered && contested?.status === "pending", title: contested ? contestedText(qIndex, docNumberOf(teamIndex)) : ""};
}

// pendingScore is a total with the contested answers still waiting for the jury beside
// it, "10+2", over questions [from, to).
function pendingScore(value: number, teamIndex: number, from = 0, to = Infinity): {content: string; attrs: CellAttrs} {
  const pending = od.pendingCount(state, teamIndex, from, to);
  return {content: od.withPending(value, pending), attrs: pending ? {title: S.od.contested.pendingTotal(pending)} : {}};
}

// === Detailed ===

function buildDetailedTable(): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "od-detailed-wrap";
  if (mpEditor && !allTeamsNumbered()) wrapper.appendChild(buildNumberingGuard());
  wrapper.appendChild(buildDetailedScoreTable());
  return wrapper;
}

// === the minefield's sheet ===

// mpEditing says the host enters the minefield on this sheet now: every team
// numbered, as the server requires of a write.
function mpEditing(): boolean {
  return mpEditor && allTeamsNumbered();
}

// mpRows is the detailed sheet's team rows as last drawn, top to bottom: the
// cursor's rows.
let mpRows: number[] = [];

// sheetChips is the row over the standings and the detailed sheet: the
// Division chips, and on the minefield's sheet the shootout's controls beside
// them (a new round, a question more or less in each).
function sheetChips(tab: string): HTMLElement | null {
  const chips = lens.chips();
  if (tab !== "detailed" || !mpEditing()) return chips;
  const bar = document.createElement("div");
  bar.className = "sheet-bar u-row u-gap-sm u-align-center";
  if (chips) bar.appendChild(chips);
  bar.appendChild(shootoutControlsPanel());
  return bar;
}

// sheetRow is the row over the standings and the detailed sheet: its chips
// and controls (sheetChips), then how far the game has got.
function sheetRow(tab: string): HTMLElement {
  const progress = document.createElement("span");
  progress.className = "od-sheet-progress";
  progress.dataset.odProgress = "";
  progress.textContent = progressText();
  const chips = sheetChips(tab);
  if (chips?.classList.contains("sheet-bar")) {
    chips.appendChild(progress);
    return chips;
  }
  const bar = document.createElement("div");
  bar.className = "sheet-bar u-row u-gap-sm u-align-center";
  if (chips) bar.appendChild(chips);
  bar.appendChild(progress);
  return bar;
}

// mpAnswerCell is one question of a team as the host enters it: the mark as
// entered, whether or not the team's tour is ticked.
function mpAnswerCell(teamIndex: number, qIndex: number, row: number, first: boolean): CellSpec {
  const mark = od.entryMark(state, teamNumber(teamIndex), qIndex);
  const classes = ["answer-cell", "theme-block"];
  if (mark) classes.push(mark);
  if (first) classes.push("theme-block-top-left", "theme-block-bottom-left");
  return {
    content: mark === "right" ? String(qIndex + 1) : "",
    className: classes.join(" "),
    dataset: {mpRow: row, mpCol: qIndex, team: teamIndex, q: qIndex},
  };
}

// mpTickCell is the tick after a team's tour: ticked, the tour scores.
function mpTickCell(teamIndex: number, tour: number): HTMLElement {
  const cell = document.createElement("td");
  cell.className = "gap mp-tick-cell";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = od.tourTicked(state, teamNumber(teamIndex), tour);
  box.setAttribute("aria-label", S.od.detailed.tick(String(tour + 1), teamLabel(teamIndex)));
  box.addEventListener("change", () => setTourTicked(teamIndex, tour, box.checked));
  cell.appendChild(box);
  return cell;
}

function setTourTicked(teamIndex: number, tour: number, ticked: boolean): void {
  const key = String(teamNumber(teamIndex));
  if (!state.ticks) state.ticks = {};
  const tours = state.ticks[key] || [];
  while (tours.length <= tour) tours.push(false);
  tours[tour] = ticked;
  state.ticks[key] = tours;
  saveState(["ticks", key, tour], ticked);
  mpRedraw();
}

// mpCellAt is the editable cell at a cursor coordinate.
function mpCellAt(coord: CellCoord): HTMLElement | null {
  return odRoot.querySelector<HTMLElement>(`.od-detailed [data-mp-row="${cssEscape(String(coord.row))}"][data-mp-col="${cssEscape(String(coord.col))}"]`);
}

// mpShootoutColumns is how many shootout questions follow the tours.
function mpShootoutColumns(): number {
  return state.shootoutRounds.reduce((n, round) => n + round.answers.length, 0);
}

// applyMpEdits writes the marks the cursor set: a question's in the
// question's column, a shootout question's in its round.
function applyMpEdits(edits: CellEdit[]): void {
  if (!mpEditing()) return;
  let shootout = false;
  for (const {cell, value} of edits) {
    const data = (cell as HTMLElement).dataset;
    const mark = markOf(value);
    if (data.round !== undefined) {
      shootout = setMpShootoutMark(Number(data.round), Number(data.question), Number(data.teamNumber), mark) || shootout;
      continue;
    }
    setMpMark(Number(data.team), Number(data.q), mark);
  }
  if (shootout) saveState(["shootoutRounds"], state.shootoutRounds);
  mpRedraw();
}

// setMpMark enters one team's mark on a question: its number for a right
// answer, −number for a wrong one, in one slot of the column (od.markSlot);
// any other slot holding it is cleared.
function setMpMark(teamIndex: number, qIndex: number, mark: Mark): void {
  const number = teamNumber(teamIndex);
  const column = state.entries[qIndex];
  if (!number || !column) return;
  const slot = od.markSlot(state, teamIndex, qIndex);
  if (slot < 0) return;
  const value = {right: number, wrong: -number, "": 0}[mark];
  column.forEach((held, at) => {
    if (at === slot || Math.abs(held) !== number) return;
    column[at] = 0;
    saveState(["entries", qIndex, at], 0);
  });
  if (column[slot] === value) return;
  column[slot] = value;
  saveState(["entries", qIndex, slot], value);
}

// setMpShootoutMark enters a team's shootout answer; a shootout question
// counts once a host entered anything on it.
function setMpShootoutMark(roundIndex: number, questionIndex: number, number: number, mark: Mark): boolean {
  const round = state.shootoutRounds[roundIndex];
  const at = round ? round.teams.indexOf(number) : -1;
  if (!round || at < 0 || !setShootoutEntryValue(roundIndex, questionIndex, at, mark === "right" ? number : 0)) return false;
  round.completed[questionIndex] = true;
  return true;
}

// markOf is the mark a cursor edit carries.
function markOf(value: unknown): Mark {
  return value === "right" || value === "wrong" ? value : "";
}

// mpRedraw draws the sheet and the standings again after an edit.
function mpRedraw(): void {
  invalidateScoreCaches();
  updateHeaderProgress();
  render();
}

// detailedQuestionHeadLabel stacks the number of teams that took the question
// (muted, smaller) above the question number, mirroring how the yin-yang sits in
// the free space above the active column on the entry page.
function detailedQuestionHeadLabel(displayNumber: number, stat: QuestionStat | undefined): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "od-detailed-qhead";
  const count = document.createElement("span");
  count.className = "od-detailed-qcount";
  // Once the question is entered (ticked on the entry page, or a minefield
  // tour ticked) show the team count even when it's 0; before that a dash
  // says why the number sits lower than the sheet's other heads.
  count.textContent = stat?.completed ? String(stat.validCount || 0) : S.od.detailed.noCount();
  wrap.append(count, questionNumberNode(displayNumber));
  return wrap;
}

// detailedTourHeadLabel is a tour's head: over its label, the teams' takes
// summed over its entered questions, the way each question's head counts
// them.
function detailedTourHeadLabel(tourIndex: number, tourStats: QuestionStat[]): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "od-detailed-qhead";
  const count = document.createElement("span");
  count.className = "od-detailed-qcount";
  const entered = tourStats.filter((stat) => stat?.completed);
  count.textContent = entered.length ? String(entered.reduce((sum, stat) => sum + stat.validCount, 0)) : S.od.detailed.noCount();
  const label = document.createElement("span");
  label.textContent = S.od.detailed.tour(String(tourIndex + 1));
  wrap.append(count, label);
  return wrap;
}

// detailedAnswerCell is one question of a team on the detailed tab: taken,
// wrong (a minus game), or a contested answer waiting for the jury.
function detailedAnswerCell(teamIndex: number, qIndex: number, stats: QuestionStat[], first: boolean): CellSpec {
  const answered = teamTookQuestion(teamIndex, qIndex, stats);
  const contested = contestedMark(teamIndex, qIndex, answered);
  const classes = ["answer-cell", "theme-block", "readonly"];
  if (answered) classes.push("right");
  else if (teamWrongOnQuestion(teamIndex, qIndex, stats)) classes.push("wrong");
  if (contested.pending) classes.push("od-contested");
  if (first) classes.push("theme-block-top-left", "theme-block-bottom-left");
  return {
    content: answered ? String(qIndex + 1) : contested.pending ? "?" : "",
    className: classes.join(" "),
    attrs: contested.title ? {title: contested.title} : null,
  };
}

function buildDetailedScoreTable(): HTMLTableElement {
  const stats = questionStats();
  const editing = mpEditing();
  const themes: ScoreTableTheme[] = [];
  let qNum = 1;
  tourLengths.forEach((tourSize, tourIndex) => {
    const questionLabels: HTMLElement[] = [];
    for (let i = 0; i < tourSize; i++) {
      questionLabels.push(detailedQuestionHeadLabel(qNum, stats[qNum - 1]));
      qNum++;
    }
    themes.push({label: detailedTourHeadLabel(tourIndex, stats.slice(qNum - 1 - tourSize, qNum - 1)), questionLabels});
  });
  themes.push(...shootoutThemeHeaders());

  const totals = state.teams.map((_, i) => sumRow(i, stats));
  const members = lens.members();
  const placeMap = standingPlaces(totals);
  // The whole fest's teams have no number its people know: by name.
  const order = spansVenues()
    ? [...lens.order("name", members)].sort((a, b) => teamLabel(a).localeCompare(teamLabel(b), "ru"))
    : lens.order("number", members);
  mpRows = order;
  const rows = order.map((teamIndex, row): ScoreTableRow => {
    const team = state.teams[teamIndex];
    const minusTours = minus ? tourSumsForTeam(teamIndex, stats) : null;
    let qIndex = 0;
    return {
      nameCell: teamNameCell(teamIndex),
      totalCell: totals[teamIndex],
      placeCell: placeMap[teamIndex] || "",
      themes: tourLengths.map((tourSize, tourIndex): ScoreTableThemeRow => {
        let tourSum = 0;
        const answers = [];
        for (let i = 0; i < tourSize; i++) {
          if (teamTookQuestion(teamIndex, qIndex, stats)) tourSum += 1;
          answers.push(detailedCell(editing, teamIndex, qIndex, row, i === 0, stats));
          qIndex++;
        }
        return {
          answers,
          scoreCell: {
            content: detailedTourScore(teamIndex, tourIndex, minusTours ? minusTours[tourIndex] : tourSum),
            className: "number theme-score theme-block theme-block-score",
          },
          gapCell: detailedGap(editing, teamIndex, tourIndex),
        };
      }).concat(shootoutThemeCells(teamIndex, {editable: editing, row})),
    };
  });

  return buildFlatScoreTable({
    className: "match-table compact-score-table od-detailed",
    // The place is not pinned, so two more questions fit on a phone: it
    // scrolls with them, under the name and the total.
    pins: scoreSheetPins({place: false}),
    nameHeader: {
      content: detailedNameHeader(),
      className: "battle od-detailed-team-head",
    },
    themes,
    rows,
  });
}

// detailedCell is a team's question on the detailed sheet: as the
// standings count it, or as entered on the minefield's sheet a host enters.
function detailedCell(editing: boolean, teamIndex: number, qIndex: number, row: number, first: boolean, stats: QuestionStat[]): CellSpec {
  return editing ? mpAnswerCell(teamIndex, qIndex, row, first) : detailedAnswerCell(teamIndex, qIndex, stats, first);
}

// detailedGap is what follows a tour: the minefield's tick for a host.
function detailedGap(editing: boolean, teamIndex: number, tour: number): HTMLElement | undefined {
  return editing ? mpTickCell(teamIndex, tour) : undefined;
}

// detailedTourScore is a team's score for a tour on the detailed sheet:
// none yet for a minefield tour the team has not finished (ticked).
function detailedTourScore(teamIndex: number, tour: number, score: number): number | string {
  return !mpGame || od.tourTicked(state, teamNumber(teamIndex), tour) ? score : "";
}

// shootoutThemeCells is a team's shootout rounds on the detailed sheet; on
// the minefield's sheet a host enters them there (editable, the cursor's row).
function shootoutThemeCells(teamIndex: number, options: {editable?: boolean; row?: number} = {}): ScoreTableThemeRow[] {
  const number = teamNumber(teamIndex);
  let col = totalQuestions;
  return state.shootoutRounds.map((round, roundIndex): ScoreTableThemeRow => {
    const participantIndex = round.teams.indexOf(number);
    let score = 0;
    const answers = round.answers.map((_, questionIndex) => {
      const completed = shootoutQuestionCompleted(roundIndex, questionIndex);
      const mark = participantIndex >= 0 && completed
        ? normalizeShootoutMark(round.answers[questionIndex]?.[participantIndex])
        : "";
      if (mark === "right") score++;
      const cell = shootoutAnswerCell(teamIndex, roundIndex, questionIndex, mark, {
        participating: participantIndex >= 0,
      });
      if (options.editable && participantIndex >= 0) {
        cell.classList.remove("readonly");
        cell.dataset.mpRow = String(options.row);
        cell.dataset.mpCol = String(col);
      }
      col++;
      return cell;
    });
    return {
      answers,
      scoreCell: {
        content: participantIndex >= 0 ? score : "",
        className: "number theme-score theme-block theme-block-score od-shootout-score" +
          (participantIndex >= 0 ? "" : " od-shootout-excluded"),
      },
    };
  });
}

function shootoutAnswerCell(teamIndex: number, roundIndex: number, questionIndex: number, mark: ShootoutMark, options: {participating?: boolean} = {}): HTMLTableCellElement {
  const participating = Boolean(options.participating);
  const cell = document.createElement("td");
  const classes = ["answer-cell", "theme-block", "od-shootout-cell", "readonly"];
  if (!participating) classes.push("od-shootout-excluded");
  if (mark) classes.push(mark);
  if (questionIndex === 0) classes.push("theme-block-top-left", "theme-block-bottom-left");
  cell.className = classes.join(" ");
  cell.tabIndex = -1;
  cell.dataset.round = String(roundIndex);
  cell.dataset.question = String(questionIndex);
  cell.dataset.teamNumber = String(teamNumber(teamIndex));
  if (participating) {
    cell.title = S.od.shootout.entryTitle(teamLabel(teamIndex), S.od.shootout.round(String(roundIndex + 1)), String(questionIndex + 1));
  }
  return cell;
}


function teamLabel(index: number): string {
  const name = String(state.teams[index]?.name || "").trim();
  return name || S.od.team.fallback(String(index + 1));
}

// teamNameCell is a team's name on the detailed sheet: its number in a column
// of its own, the name fading in a white pill, the division badges beside it.
function teamNameCell(teamIndex: number): HTMLElement {
  const num = spansVenues() ? 0 : teamNumber(teamIndex);
  return nameCell(teamLabel(teamIndex), {
    className: "team-name od-detailed-team-cell",
    layout: true,
    number: {text: num ? String(num) : "", className: "od-detailed-team-number"},
    badges: lens.badges(teamIndex),
  });
}

function detailedNameHeader(): HTMLElement {
  const layout = document.createElement("span");
  layout.className = "od-detailed-team-layout od-detailed-team-head-layout";
  const numberSpace = document.createElement("span");
  numberSpace.className = "od-detailed-team-number";
  const label = document.createElement("span");
  label.className = "od-detailed-team-head-label";
  label.textContent = S.od.head.team();
  layout.append(numberSpace, label);
  return layout;
}

function openShootoutRoundDialog(): void {
  if (viewer || !allTeamsNumbered() || state.teams.length < 2) return;
  const dialog = document.createElement("dialog");
  dialog.className = "modal-dialog od-shootout-dialog";

  const form = document.createElement("form");
  form.method = "dialog";
  form.className = "od-shootout-dialog-form";

  const title = document.createElement("h2");
  title.textContent = S.od.shootout.roundDialog();
  form.appendChild(title);

  const list = document.createElement("div");
  list.className = "scroll-fade-xy od-shootout-team-list";
  const stats = questionStats();
  const totals = state.teams.map((_, teamIndex) => sumRow(teamIndex, stats));
  const order = state.teams
    .map((_, teamIndex) => teamIndex)
    .sort((a, b) => {
      if (totals[b] !== totals[a]) return totals[b] - totals[a];
      const byName = teamNameCollator.compare(teamLabel(a), teamLabel(b));
      return byName || a - b;
    });
  for (const teamIndex of order) {
    const number = teamNumber(teamIndex);
    if (!number) continue;
    const label = document.createElement("label");
    label.className = "od-shootout-team-option";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = String(number);
    const name = document.createElement("span");
    name.textContent = `${teamLabel(teamIndex)} (${totals[teamIndex]})`;
    const badge = document.createElement("span");
    badge.className = "team-number-badge";
    badge.textContent = String(number);
    label.append(checkbox, badge, name);
    list.appendChild(label);
  }
  form.appendChild(list);

  const actions = document.createElement("div");
  actions.className = "modal-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.textContent = S.od.shootout.cancel();
  cancel.addEventListener("click", () => dialog.close());
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "btn";
  submit.textContent = S.od.shootout.create();
  submit.disabled = true;
  actions.append(cancel, submit);
  form.appendChild(actions);

  const selectedNumbers = () => Array.from(list.querySelectorAll<HTMLInputElement>("input:checked"))
    .map((input) => Number(input.value))
    .filter((number) => Number.isInteger(number) && number > 0);
  const syncSubmit = () => {
    submit.disabled = selectedNumbers().length < 2;
  };
  list.addEventListener("change", syncSubmit);
  submit.addEventListener("click", () => {
    const numbers = selectedNumbers();
    if (numbers.length < 2) return;
    dialog.close();
    createShootoutRound(numbers);
  });

  dialog.appendChild(form);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => dialog.remove(), {once: true});
  document.body.appendChild(dialog);
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
}

function createShootoutRound(numbers: number[]): void {
  const seen = new Set<number>();
  const teams = numbers.filter((number) => {
    if (!Number.isInteger(number) || number <= 0 || seen.has(number)) return false;
    if (teamIndexByNumber(number) < 0) return false;
    seen.add(number);
    return true;
  });
  if (teams.length < 2) return;
  const round: ShootoutRound = {
    teams,
    entries: [Array<number>(teams.length).fill(0)],
    completed: [false],
    answers: [Array<ShootoutMark>(teams.length).fill("")],
  };
  rememberTabScroll(activeTab);
  state.shootoutRounds.push(round);
  invalidateShootoutCaches();
  saveState(["shootoutRounds"], state.shootoutRounds);
  if (mpGame) {
    render();
    return;
  }
  activeTab = "input";
  setHashTab("input");
  render();
  focusShootoutInput(state.shootoutRounds.length - 1, 0, 0);
}

function addShootoutQuestion(roundIndex: number): void {
  if (viewer) return;
  const round = state.shootoutRounds[roundIndex];
  if (!round) return;
  if (!Array.isArray(round.entries)) round.entries = [];
  if (!Array.isArray(round.completed)) round.completed = [];
  round.answers.push(Array<ShootoutMark>(round.teams.length).fill(""));
  round.entries.push(Array<number>(round.teams.length).fill(0));
  round.completed.push(false);
  rememberTabScroll(activeTab);
  invalidateShootoutCaches();
  saveState(["shootoutRounds"], state.shootoutRounds);
  render();
  if (!mpGame) focusShootoutInput(roundIndex, round.entries.length - 1, 0);
}

function removeShootoutQuestion(roundIndex: number): void {
  if (viewer) return;
  const round = state.shootoutRounds[roundIndex];
  if (!round || round.answers.length === 0) return;
  const lastQuestion = round.answers.length <= 1;
  const message = lastQuestion ? S.od.shootout.removeRoundConfirm() : S.od.shootout.removeQuestionConfirm();
  if (!window.confirm(message)) return;
  if (lastQuestion) {
    state.shootoutRounds.splice(roundIndex, 1);
  } else {
    round.answers.pop();
    round.entries.pop();
    round.completed.pop();
  }
  rememberTabScroll(activeTab);
  invalidateShootoutCaches();
  saveState(["shootoutRounds"], state.shootoutRounds);
  render();
  if (!lastQuestion && !mpGame) focusShootoutInput(roundIndex, round.entries.length - 1, 0);
}

// === Results ===

function lastEnteredQuestion(): number {
  const stats = questionStats();
  for (let q = stats.length - 1; q >= 0; q--) {
    if (stats[q].completed) return q + 1;
  }
  return 0;
}

// === Screen (the projector board) ===
//
// A pared-down results sheet for projection: it reuses the .results-table styling but
// keeps only four columns (place, team, Σ, T{N}). Teams sharing a place are
// glued into a group (rounded block) with a gap between groups, exactly like
// the results sheet; the groups are packed column-major across as many columns as it takes
// to maximise the font, then the whole board is scaled with `zoom` so it fills
// the screen. The board is host-customisable (colours, font scale, column count,
// city/country toggles); settings are shared per game (saved server-side).

let screenSettings = normalizeScreenSettings(initScreenSettings);
let screenPanelOpen = false;

function teamFlagEmoji(index: number): string {
  const team: Partial<ODTeam> = state.teams[index] || {};
  return teamFlag(team.name || "", team.city || "", cityCountry);
}

// saveScreenSettings persists the current settings to the server (shared per
// game) on a short debounce, so dragging a colour/slider doesn't spam writes.
let screenSaveTimer = 0;
function saveScreenSettings(): void {
  if (viewer) return;
  if (screenSaveTimer) clearTimeout(screenSaveTimer);
  screenSaveTimer = setTimeout(() => {
    screenSaveTimer = 0;
    fetch(`${route.apiBase}/screen-settings`, {
      method: "PUT",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(screenSettings),
    }).catch(() => {});
  }, SCREEN_SAVE_DEBOUNCE_MS);
}

// applyScreenColors pushes the palette onto the wrapper as inline CSS vars; the
// .screen-table rules read them (with the theme-independent defaults as fallback).
function applyScreenColors(wrapper: HTMLElement): void {
  wrapper.style.setProperty("--screen-bg", screenSettings.bg || SCREEN_DEFAULTS.bg);
  wrapper.style.setProperty("--screen-fg", screenSettings.fg || SCREEN_DEFAULTS.fg);
  wrapper.style.setProperty("--screen-muted", screenSettings.muted || SCREEN_DEFAULTS.muted);
}

// The floating overlay (settings + hide-chrome) reveals only when the pointer is
// in the top-right ninth of the board (a 3×3 grid), so it never sits on the
// projection — except while the settings panel is open, when it stays put so the
// host can keep interacting with it.
function screenPointerInCorner(wrapper: HTMLElement, e: MouseEvent): boolean {
  const r = wrapper.getBoundingClientRect();
  const x = e.clientX - r.left;
  const y = e.clientY - r.top;
  return x >= r.width * (2 / SCREEN_CORNER_GRID) && x <= r.width && y >= 0 && y <= r.height / SCREEN_CORNER_GRID;
}
function setScreenOverlayActive(wrapper: HTMLElement, corner: boolean): void {
  wrapper.classList.toggle("screen-overlay-active", corner || screenPanelOpen);
}

// updateScreenControls syncs the floating controls/panel with the current state
// (panel open/closed, chrome-hide button label, overlay visibility).
function updateScreenControls(): void {
  const pane = tabCache.get("screen");
  const wrapper = pane?.querySelector<ScreenWrapper>(".screen-wrapper");
  if (!wrapper) return;
  const panel = wrapper.querySelector<HTMLElement>(".screen-panel");
  if (panel) panel.hidden = !screenPanelOpen;
  if (wrapper._screenSettingsBtn) {
    wrapper._screenSettingsBtn.setAttribute("aria-expanded", screenPanelOpen ? "true" : "false");
  }
  if (wrapper._screenChromeBtn) {
    wrapper._screenChromeBtn.textContent = chromeHidden ? S.od.screen.chromeShow() : S.od.screen.chromeHide();
  }
  // Opening the panel pins the overlay visible; closing lets the next pointer
  // move out of the corner hide it.
  if (screenPanelOpen) wrapper.classList.add("screen-overlay-active");
}

// buildScreenOverlay stacks the controls bar above the (collapsible) settings
// panel in one top-right container, so they never overlap.
function buildScreenOverlay(wrapper: ScreenWrapper): HTMLElement {
  const overlay = document.createElement("div");
  overlay.className = "screen-overlay";

  const bar = document.createElement("div");
  bar.className = "screen-controls";
  const settingsBtn = document.createElement("button");
  settingsBtn.type = "button";
  settingsBtn.className = "btn screen-btn";
  settingsBtn.replaceChildren(icon("settings"), S.od.screen.settings());
  settingsBtn.setAttribute("aria-expanded", screenPanelOpen ? "true" : "false");
  settingsBtn.addEventListener("click", () => {
    screenPanelOpen = !screenPanelOpen;
    updateScreenControls();
  });
  const chromeBtn = document.createElement("button");
  chromeBtn.type = "button";
  chromeBtn.className = "btn screen-btn";
  chromeBtn.textContent = chromeHidden ? S.od.screen.chromeShow() : S.od.screen.chromeHide();
  chromeBtn.addEventListener("click", toggleChrome);
  bar.append(settingsBtn, chromeBtn);
  wrapper._screenSettingsBtn = settingsBtn;
  wrapper._screenChromeBtn = chromeBtn;

  overlay.append(bar, buildScreenPanel(wrapper));
  return overlay;
}

function buildScreenPanel(wrapper: ScreenWrapper): HTMLElement {
  const panel = document.createElement("div");
  panel.className = "screen-panel";
  panel.hidden = !screenPanelOpen;
  const s = screenSettings;

  const colorField = (label: string, key: "bg" | "fg" | "muted") => {
    const f = document.createElement("label");
    f.className = "field screen-field";
    const span = document.createElement("span");
    span.textContent = label;
    const input = document.createElement("input");
    input.type = "color";
    input.value = s[key] || SCREEN_DEFAULTS[key];
    input.addEventListener("input", () => {
      s[key] = input.value;
      applyScreenColors(wrapper);
      saveScreenSettings();
    });
    f.append(span, input);
    return f;
  };
  panel.append(
    colorField(S.od.screen.bg(), "bg"),
    colorField(S.od.screen.fg(), "fg"),
    colorField(S.od.screen.muted(), "muted"),
  );

  const fontField = document.createElement("label");
  fontField.className = "field screen-field";
  const fontSpan = document.createElement("span");
  fontSpan.textContent = S.od.screen.font();
  const fontInput = document.createElement("input");
  fontInput.type = "range";
  fontInput.min = "0.4";
  fontInput.max = "2";
  fontInput.step = "0.05";
  fontInput.value = String(s.fontScale);
  fontInput.addEventListener("input", () => {
    s.fontScale = Math.min(Math.max(parseFloat(fontInput.value) || 1, SCREEN_FONT_SCALE_MIN), SCREEN_FONT_SCALE_MAX);
    scheduleScreenFit();
    saveScreenSettings();
  });
  fontField.append(fontSpan, fontInput);
  panel.appendChild(fontField);

  const colField = document.createElement("label");
  colField.className = "field screen-field";
  const colSpan = document.createElement("span");
  colSpan.textContent = S.od.screen.columns();
  const colInput = document.createElement("input");
  colInput.type = "number";
  colInput.min = "0";
  colInput.max = "20";
  colInput.step = "1";
  colInput.className = "input";
  colInput.value = String(s.columns);
  colInput.addEventListener("change", () => {
    s.columns = Math.max(0, Math.round(parseFloat(colInput.value) || 0));
    colInput.value = String(s.columns);
    scheduleScreenFit();
    saveScreenSettings();
  });
  colField.append(colSpan, colInput);
  panel.appendChild(colField);

  const checkbox = (label: string, key: "showCity" | "showCountry", onToggle: () => void) => {
    const l = document.createElement("label");
    l.className = "checkbox screen-check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = Boolean(s[key]);
    input.addEventListener("change", () => {
      s[key] = input.checked;
      onToggle();
      saveScreenSettings();
    });
    const span = document.createElement("span");
    span.textContent = label;
    l.append(input, span);
    return l;
  };
  panel.append(
    checkbox(S.od.screen.showCity(), "showCity", refreshScreen),
    checkbox(S.od.screen.showCountry(), "showCountry", refreshScreen),
  );

  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "btn screen-reset";
  reset.textContent = S.od.screen.reset();
  reset.addEventListener("click", () => {
    screenSettings = {...SCREEN_DEFAULTS};
    saveScreenSettings();
    invalidateTabCache("screen");
    render();
  });
  panel.appendChild(reset);

  return panel;
}

// currentTourIndex returns the 0-based tour that the last entered question
// belongs to, or 0 before the game starts (so the board shows T1).
function currentTourIndex(): number {
  if (!tourLengths.length) return -1;
  const lastQ = lastEnteredQuestion();
  if (lastQ <= 0) return 0;
  const starts = tourStartIndexes();
  const qi = lastQ - 1;
  let tour = 0;
  for (let i = 0; i < starts.length; i++) {
    if (qi >= starts[i]) tour = i;
  }
  return tour;
}

// makeScreenColumn builds one results-table holding the given row items. A gap
// row is inserted between two consecutive rows that belong to different place
// groups (so same-place teams stay glued and different places get breathing
// room, like the results sheet). A group that doesn't fit a column simply continues in the
// next one — the column break falls between rows with no gap.
function makeScreenColumn(tourLabel: string | undefined, rowItems: ScreenRowItem[]): HTMLTableElement {
  const table = document.createElement("table");
  table.className = "results-table od-results-table screen-table";
  const headRow = document.createElement("tr");
  headRow.appendChild(RESULTS_PINS.mark(th(S.od.head.placeShort(), "results-place-head"), "place"));
  headRow.appendChild(RESULTS_PINS.mark(th(S.od.head.team(), "results-team-head"), "name"));
  headRow.appendChild(RESULTS_PINS.mark(th(S.od.head.total(), "results-num-head results-total-head"), "total"));
  headRow.appendChild(th(tourLabel, "results-num-head results-tour-head"));
  table.appendChild(sheetHead([{row: headRow}]));
  const tbody = document.createElement("tbody");
  rowItems.forEach((item, i) => {
    if (i > 0 && item.group !== rowItems[i - 1].group) {
      const gap = document.createElement("tr");
      gap.className = "results-group-gap";
      gap.appendChild(td("", "results-group-gap-cell", {colSpan: SCREEN_TABLE_COLS}));
      tbody.appendChild(gap);
    }
    tbody.appendChild(item.tr);
  });
  table.appendChild(tbody);
  return table;
}

// populateScreenRows (re)builds the board's rows from the current state and
// settings into wrapper._screenRows and lays out a provisional single column;
// layoutScreen() rebalances once it can measure. Split out from buildScreenView
// so toggles that change row content (city/country) can refresh without
// rebuilding the floating controls/panel.
function populateScreenRows(wrapper: ScreenWrapper): void {
  const cols = wrapper.querySelector<HTMLElement>(".screen-cols")!;
  applyScreenColors(wrapper);

  const members = lens.members();
  if (!state.teams.length || (members && !members.length)) {
    const empty = document.createElement("div");
    empty.className = "screen-empty";
    empty.textContent = S.od.screen.noTeams();
    cols.replaceChildren(empty);
    wrapper._screenRows = [];
    return;
  }

  const stats = questionStats();
  const totals = state.teams.map((_, i) => sumRow(i, stats));
  const tiebreaks = state.teams.map((_, i) => shootoutTiebreakForTeam(i));
  const tourTotals = state.teams.map((_, i) => tourSumsForTeam(i, stats));
  const tourIndex = currentTourIndex();
  const tourStarted = tourIndex >= 0 && tourHasStarted(tourIndex, stats);

  const sortKeys = standingOrder(totals, tiebreaks);

  const placeMap = standingPlaces(totals);

  // Group consecutive teams that share a place, like buildResultsTableInner.
  const placeGroups: Array<{placeText: string; keys: RankKey[]}> = [];
  sortKeys.forEach((key) => {
    const placeText = placeMap[key.index] || "—";
    const last = placeGroups[placeGroups.length - 1];
    if (last && last.placeText === placeText) last.keys.push(key);
    else placeGroups.push({placeText, keys: [key]});
  });

  // Flatten into row items tagged with their group index, so the packer can wrap
  // a group across columns when needed while keeping same-group rows glued.
  const rowItems: ScreenRowItem[] = [];
  placeGroups.forEach(({placeText, keys}, groupIdx) => {
    keys.forEach(({index, total}, rowIdx) => {
      const tr = document.createElement("tr");
      const classes = ["results-row"];
      if (rowIdx === 0) classes.push("results-group-first");
      if (rowIdx === keys.length - 1) classes.push("results-group-last");
      tr.className = classes.join(" ");
      tr.appendChild(RESULTS_PINS.mark(td(placeText, "results-place"), "place"));
      tr.appendChild(RESULTS_PINS.mark(resultsTeamCell(teamLabel(index), {
        city: screenSettings.showCity ? teamPlace(index) : "",
        flag: screenSettings.showCountry ? teamFlagEmoji(index) : "",
        badges: lens.badges(index),
      }), "name"));
      tr.appendChild(RESULTS_PINS.mark(td(total, "results-num total-cell results-total"), "total"));
      const tourValue = tourStarted ? tourTotals[index][tourIndex] : "·";
      tr.appendChild(td(tourValue, "results-tour" + (tourStarted ? "" : " results-tour-pending")));
      rowItems.push({tr, group: groupIdx});
    });
  });

  const tourLabel = tourIndex >= 0 ? `T${tourIndex + 1}` : "T";
  wrapper._screenRows = rowItems;
  wrapper._screenTourLabel = tourLabel;
  // Provisional single column; layoutScreen() rebalances once it can measure.
  cols.replaceChildren(makeScreenColumn(tourLabel, rowItems));
}

function buildScreenView(): HTMLElement {
  const wrapper = document.createElement("div") as ScreenWrapper;
  wrapper.className = "screen-wrapper";
  // The board is a host-only tool; only hosts get the configure/project controls.
  if (!viewer) {
    wrapper.appendChild(buildScreenOverlay(wrapper));
    wrapper.addEventListener("mousemove", (e) => setScreenOverlayActive(wrapper, screenPointerInCorner(wrapper, e)));
    wrapper.addEventListener("mouseleave", () => setScreenOverlayActive(wrapper, false));
  }
  const cols = document.createElement("div");
  cols.className = "screen-cols";
  wrapper.appendChild(cols);
  populateScreenRows(wrapper);
  return wrapper;
}

// refreshScreen rebuilds the rows in place (settings that change row content)
// and relays out, leaving the floating controls/panel untouched.
function refreshScreen(): void {
  const pane = tabCache.get("screen");
  const wrapper = pane?.querySelector<ScreenWrapper>(".screen-wrapper");
  if (!wrapper) return;
  populateScreenRows(wrapper);
  scheduleScreenFit();
}

let screenFitRAF = 0;
function scheduleScreenFit(): void {
  if (screenFitRAF) cancelAnimationFrame(screenFitRAF);
  screenFitRAF = requestAnimationFrame(() => {
    screenFitRAF = 0;
    const pane = tabCache.get("screen");
    if (!pane || pane.hidden) return;
    const wrapper = pane.querySelector<ScreenWrapper>(".screen-wrapper");
    if (!wrapper) return;
    layoutScreen(wrapper);
  });
}

// measureScreen reads the probe column cols holds and the room frame offers.
function measureScreen(cols: HTMLElement, frame: HTMLElement): ScreenMetrics {
  const MARGIN = 6; // px of breathing room inside the frame (kept small to use all space)
  const probe = cols.firstChild as HTMLTableElement;
  const gapRow = probe.querySelector("tbody tr.results-group-gap");
  return {
    headH: probe.querySelector("thead")!.getBoundingClientRect().height,
    rowH: probe.querySelector("tbody tr.results-row")!.getBoundingClientRect().height,
    gapH: gapRow ? gapRow.getBoundingClientRect().height : 0,
    colW: probe.getBoundingClientRect().width,
    gapPx: parseFloat(getComputedStyle(cols).columnGap) || 0,
    availW: Math.max(1, frame.clientWidth - MARGIN),
    availH: Math.max(1, frame.clientHeight - MARGIN),
  };
}

// layoutScreen measures one probe column at zoom 1, lets planScreen choose the
// columns and zoom, then renders the plan.
function layoutScreen(wrapper: ScreenWrapper): void {
  const rowItems = wrapper._screenRows;
  const cols = wrapper.querySelector<HTMLElement>(".screen-cols");
  const frame = scrollFrame();
  if (!cols || !frame || !rowItems || !rowItems.length) return;

  wrapper.style.height = `${frame.clientHeight}px`;
  cols.style.removeProperty("--screen-team-col");
  cols.style.zoom = "1";
  cols.replaceChildren(makeScreenColumn(wrapper._screenTourLabel, rowItems));
  const plan = planScreen(rowItems, measureScreen(cols, frame), screenSettings);
  if (!plan) return;
  if (plan.teamCol !== null) cols.style.setProperty("--screen-team-col", `${plan.teamCol}px`);
  cols.replaceChildren(...plan.columns.map((colRows) => makeScreenColumn(wrapper._screenTourLabel, colRows)));
  cols.style.zoom = String(plan.zoom);
}

function buildResultsTable(): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "results-wrapper";
  wrapper.appendChild(buildResultsTableInner());
  return wrapper;
}

function buildResultsTableInner(): HTMLTableElement {
  const stats = questionStats();
  const totals = state.teams.map((_, i) => sumRow(i, stats));
  const shootoutRoundTotals = state.teams.map((_, teamIndex) =>
    state.shootoutRounds.map((__, roundIndex) => shootoutRoundTotalForTeam(teamIndex, roundIndex)));
  const tiebreaks = state.teams.map((_, i) => shootoutTiebreakForTeam(i));
  const ratings = state.teams.map((_, i) => ratingForTeam(i, stats));
  const outsiders = outsideRows();
  const tourTotals = state.teams.map((_, i) => tourSumsForTeam(i, stats));
  const tourStarts = tourStartIndexes();
  const tourStarted = tourLengths.map((_, tourIndex) => tourHasStarted(tourIndex, stats));
  const shootoutRoundCount = state.shootoutRounds.length;

  const sortKeys = standingOrder(totals, tiebreaks);

  const placeMap = standingPlaces(totals);

  const table = document.createElement("table");
  table.className = "results-table od-results-table";

  const head = document.createElement("tr");
  head.appendChild(RESULTS_PINS.mark(th(S.od.head.place(), "results-place-head"), "place"));
  head.appendChild(RESULTS_PINS.mark(th(S.od.head.team(), "results-team-head"), "name"));
  head.appendChild(RESULTS_PINS.mark(th(S.od.head.total(), "results-num-head results-total-head"), "total"));
  for (let t = 0; t < tourLengths.length; t++) {
    head.appendChild(resultsTourHeader(t));
    if (resultsExpandedTours.has(t)) {
      for (let q = 0; q < tourLengths[t]; q++) {
        head.appendChild(th(questionNumberNode(tourStarts[t] + q + 1), "results-answer-head"));
      }
    }
  }
  for (let roundIndex = 0; roundIndex < shootoutRoundCount; roundIndex++) {
    head.appendChild(resultsShootoutHeader(roundIndex));
    if (resultsExpandedShootouts.has(roundIndex)) {
      const round = state.shootoutRounds[roundIndex];
      for (let q = 0; q < (round?.answers || []).length; q++) {
        head.appendChild(th(questionNumberNode(shootoutQuestionNumber(roundIndex, q)), "results-answer-head results-shootout-answer-head"));
      }
    }
  }
  head.appendChild(th("R", "results-num-head"));
  table.appendChild(sheetHead([{row: head}]));

  const colCount = RESULTS_FIXED_COLS + tourLengths.length + shootoutRoundCount +
    expandedResultsQuestionCount() + expandedResultsShootoutQuestionCount();
  const groups: Array<{placeText: string; rows: RankKey[]}> = [];
  sortKeys.forEach((row) => {
    const placeText = placeMap[row.index] || "—";
    const last = groups[groups.length - 1];
    if (last && last.placeText === placeText) last.rows.push(row);
    else groups.push({placeText, rows: [row]});
  });

  const tbody = document.createElement("tbody");
  groups.forEach((group, groupIdx) => {
    if (groupIdx > 0) {
      const gap = document.createElement("tr");
      gap.className = "results-group-gap";
      gap.appendChild(td("", "results-group-gap-cell", {colSpan: colCount}));
      tbody.appendChild(gap);
    }
    group.rows.forEach(({index, total}, rowIdx) => {
      const tr = document.createElement("tr");
      const classes = ["results-row"];
      if (rowIdx === 0) classes.push("results-group-first");
      if (rowIdx === group.rows.length - 1) classes.push("results-group-last");
      tr.className = classes.join(" ");
      tr.appendChild(RESULTS_PINS.mark(td(group.placeText, "results-place"), "place"));
      tr.appendChild(RESULTS_PINS.mark(resultsTeamCell(teamLabel(index), {city: teamPlace(index), badges: lens.badges(index)}), "name"));
      const score = pendingScore(total, index);
      tr.appendChild(RESULTS_PINS.mark(td(score.content, "results-num total-cell results-total", score.attrs), "total"));
      for (let t = 0; t < tourLengths.length; t++) {
        const tourScore = pendingScore(tourTotals[index][t], index, tourStarts[t], tourStarts[t] + tourLengths[t]);
        if (tourStarted[t]) tr.appendChild(td(tourScore.content, "results-tour", tourScore.attrs));
        else tr.appendChild(td("·", "results-tour results-tour-pending"));
        if (resultsExpandedTours.has(t)) {
          for (let q = 0; q < tourLengths[t]; q++) {
            tr.appendChild(resultsAnswerCell(index, tourStarts[t] + q, stats, q, tourLengths[t]));
          }
        }
      }
      for (let roundIndex = 0; roundIndex < shootoutRoundCount; roundIndex++) {
        const value = shootoutRoundTotals[index][roundIndex];
        tr.appendChild(td(value == null ? "" : value, "results-num"));
        if (resultsExpandedShootouts.has(roundIndex)) {
          const round = state.shootoutRounds[roundIndex];
          for (let q = 0; q < (round?.answers || []).length; q++) {
            tr.appendChild(resultsShootoutAnswerCell(index, roundIndex, q));
          }
        }
      }
      tr.appendChild(td(outsiders.has(index) ? "" : ratings[index], "results-num"));
      tbody.appendChild(tr);
    });
  });
  table.appendChild(tbody);
  return table;
}

function resultsTourHeader(tourIndex: number): HTMLElement {
  const expanded = resultsExpandedTours.has(tourIndex);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "results-tour-toggle";
  button.textContent = `T${tourIndex + 1}`;
  button.setAttribute("aria-expanded", expanded ? "true" : "false");
  button.title = expanded ? S.od.results.tourCollapse() : S.od.results.tourExpand();
  button.addEventListener("click", () => toggleResultsTour(tourIndex));
  return th(button, "results-tour-head results-tour-toggle-head" + (expanded ? " expanded" : ""));
}

function resultsShootoutHeader(roundIndex: number): HTMLElement {
  const expanded = resultsExpandedShootouts.has(roundIndex);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "results-tour-toggle";
  button.textContent = S.od.shootout.round(String(roundIndex + 1));
  button.setAttribute("aria-expanded", expanded ? "true" : "false");
  button.title = expanded ? S.od.results.shootoutCollapse() : S.od.results.shootoutExpand();
  button.addEventListener("click", () => toggleResultsShootout(roundIndex));
  return th(button, "results-num-head results-tour-toggle-head results-shootout-toggle-head" + (expanded ? " expanded" : ""));
}

function resultsAnswerCell(teamIndex: number, qIndex: number, stats: QuestionStat[], tourQuestionIndex: number, tourSize: number): HTMLElement {
  const answered = teamTookQuestion(teamIndex, qIndex, stats);
  const contested = contestedMark(teamIndex, qIndex, answered);
  const classes = ["results-answer"];
  if (tourQuestionIndex === 0) classes.push("results-answer-left");
  if (tourQuestionIndex === tourSize - 1) classes.push("results-answer-right");
  if (contested.pending) classes.push("od-contested");
  const cell = td("", classes.join(" "));
  if (contested.title) cell.title = contested.title;
  const mark = document.createElement("span");
  mark.className = "results-answer-mark";
  mark.textContent = answered ? String(qIndex + 1) : contested.pending ? "?" : "";
  cell.appendChild(mark);
  if (answered) cell.classList.add("right");
  else if (teamWrongOnQuestion(teamIndex, qIndex, stats)) cell.classList.add("wrong");
  return cell;
}

function resultsShootoutAnswerCell(teamIndex: number, roundIndex: number, questionIndex: number): HTMLElement {
  const round = state.shootoutRounds[roundIndex];
  const questionCount = (round?.answers || []).length;
  const number = teamNumber(teamIndex);
  const participantIndex = round?.teams?.indexOf(number) ?? -1;
  const participating = participantIndex >= 0;
  const completed = shootoutQuestionCompleted(roundIndex, questionIndex);
  const mark = participating && completed
    ? normalizeShootoutMark(round?.answers[questionIndex]?.[participantIndex])
    : "";
  const classes = ["results-answer", "results-shootout-answer"];
  if (questionIndex === 0) classes.push("results-answer-left");
  if (questionIndex === questionCount - 1) classes.push("results-answer-right");
  if (!participating) classes.push("results-answer-excluded");
  const cell = td("", classes.join(" "));
  if (!participating) return cell;
  const markNode = document.createElement("span");
  markNode.className = "results-answer-mark";
  cell.appendChild(markNode);
  if (mark === "right") cell.classList.add("right");
  return cell;
}

function tourStartIndexes(): number[] {
  const starts: number[] = [];
  let qIndex = 0;
  for (const size of tourLengths) {
    starts.push(qIndex);
    qIndex += size;
  }
  return starts;
}

// tourHasStarted says a question of the tour is completed, as questionStats
// reckons it: in a minus game (the minefield) by the teams' ticks, since
// state.completed says nothing there.
function tourHasStarted(tourIndex: number, stats: QuestionStat[] = questionStats()): boolean {
  const start = tourStartIndexes()[tourIndex] || 0;
  const end = start + (tourLengths[tourIndex] || 0);
  for (let q = start; q < end; q++) {
    if (stats[q]?.completed) return true;
  }
  return false;
}

function expandedResultsQuestionCount(): number {
  let count = 0;
  for (const tourIndex of resultsExpandedTours) {
    count += tourLengths[tourIndex] || 0;
  }
  return count;
}

function expandedResultsShootoutQuestionCount(): number {
  let count = 0;
  for (const roundIndex of resultsExpandedShootouts) {
    count += (state.shootoutRounds[roundIndex]?.answers || []).length;
  }
  return count;
}

function shootoutQuestionNumber(roundIndex: number, questionIndex: number): number {
  let number = questionIndex + 1;
  for (let i = 0; i < roundIndex; i++) {
    number += (state.shootoutRounds[i]?.answers || []).length;
  }
  return number;
}

// === scoring helpers ===











// === persistence ===

function saveState(path: PatchPath, value: unknown): void {
  doc.save(entryPath(path), value);
  refreshPendingMarkers();
}


// refreshPendingMarkers reconciles the per-cell "pending" spinner with the sync
// controller's un-acked edits: an entry cell stays marked until the edit
// covering it is confirmed (isPending is ancestor-aware, so a whole-column or
// whole-grid patch marks the cells under it too). Driven from saveState (edit)
// and applyRemoteState (ack / any remote update, incl. after a full rebuild).
function refreshPendingMarkers(): void {
  if (viewer) return;
  eachSheet(() => entryRoot().querySelectorAll<HTMLElement>(".entry-cell").forEach((cell) => {
    const q = Number(cell.dataset.q);
    const row = Number(cell.dataset.row);
    const pending = Number.isInteger(q) && Number.isInteger(row) &&
      doc.isPending(entryPath(["entries", q, row]));
    cell.classList.toggle("pending", Boolean(pending));
  }));
  const shootoutPending = doc.isPending(["shootoutRounds"]);
  odRoot.querySelectorAll(".od-shootout-cell").forEach((cell) => {
    cell.classList.toggle("pending", shootoutPending);
  });
}

function setHeading(text: string): void {
  if (pageHeading) pageHeading.textContent = text;
  shell.renderChrome();
}



// repaintEntrySheet writes a remote update into the input sheet in place, for
// when rebuilding it would take the cursor from under the operator: another
// host's numbers, ticks and column heads, all but the cell being typed into.
function repaintEntrySheet(): void {
  const editing = activeEntryEditor?.cell;
  eachSheet(() => {
    const root = entryRoot();
    root.querySelectorAll<HTMLElement>(".entry-cell").forEach((cell) => {
      const pos = entryCellPosition(cell);
      if (pos && cell !== editing) applyEntryCellDisplay(cell, pos.q, pos.row);
    });
    root.querySelectorAll<HTMLInputElement>(".entry-lock-checkbox").forEach((box) => {
      if (box.dataset.entryKind !== "shootout") box.checked = Boolean(entrySheet.completed[Number(box.dataset.q)]);
    });
    for (let q = 0; q < totalQuestions; q++) refreshEntryQuestionHead(q);
    updateInputValidity();
  });
  syncContestedButton();
}

function applyRemoteState(nextState: unknown): void {
  // The host gave the Game new tours when the server's sheet grew or shrank:
  // they are in the scheme, which the page fetches.
  const stored = od.questionsStored(nextState);
  if (stored !== null && storedQuestions !== null && stored !== storedQuestions) void doc.refresh();
  storedQuestions = stored ?? storedQuestions;
  const active = document.activeElement as HTMLElement | null;
  const editingInput = active && active.classList.contains("entry-input");
  const focusedLock = Boolean(active && active.classList.contains("entry-lock-checkbox"));
  const editingShootout = active && (
    active.classList.contains("shootout-entry-checkbox") ||
    (focusedLock && active.dataset.entryKind === "shootout")
  );
  // A focused (non-shootout) column tickbox must keep focus across a remote
  // update — otherwise the echo of the operator's own toggle rebuilds the table
  // and the cursor vanishes, so a second Space/Enter can't untick it.
  const focusedLockCol = focusedLock && active?.dataset.entryKind !== "shootout";
  // A selected entry cell should keep keyboard focus too: the re-render below
  // replaces its node, so re-focus the cursor afterwards (else arrow keys, which
  // are handled on the focused cell, stop working after a remote update).
  const focusedCell = Boolean(active && active.classList.contains("entry-cell") && !isShootoutEntryCell(active));
  state = nextState as ODState;
  ensureState();
  updateHeaderProgress();
  if (editingInput || editingShootout || focusedLockCol) {
    questionStatsCache = null;
    numberToIndexCache = null;
    entryStatsCache = null;
    entryIndexCache = null;
    // The players tab draws from the state too, and its buttons read the
    // document through a getter, so it is drawn again when next shown.
    invalidateTabCache("detailed", "results", "screen", "personal", "players", "contested");
    repaintEntrySheet();
    refreshPendingMarkers();
    return;
  }
  // A remote update redraws every tab, and the echo of the host's own save is
  // one: what he is typing into the players' add row is carried across.
  if (kdGame) playersDraft = captureDraft(odRoot) || playersDraft;
  invalidateAllCaches();
  render();
  refreshPendingMarkers();
  if (focusedCell) focusEntrySelection();
}

// The bar counts what this device has not sent: the outbox's team changes and
// the answers the page keeps unsent.
if (!viewer && gameSheets.some((sheet) => sheet.editable)) {
  mountOfflineBar(() => {
    let answers = 0;
    try {
      answers = (JSON.parse(localStorage.getItem(`dope.pending.v2:game-state:${shell.scopeGameID}`) || "[]") as unknown[]).length;
    } catch (_) {
      answers = 0;
    }
    return readOutbox(offlineFest).ops.length + answers;
  }, {
    offline: (n) => n ? S.host.offline.waiting(String(n)) : S.host.offline.noNetwork(),
    sending: (n) => S.host.offline.sending(String(n)),
    failing: () => {
      const failing = readOutbox(offlineFest).failing;
      if (!failing) return "";
      return failing.team ? S.host.offline.failingTeam(failing.team) : S.host.offline.failing();
    },
  });
}

doc.load().catch((error: unknown) => {
  indicator.fail();
  console.error(error);
});
