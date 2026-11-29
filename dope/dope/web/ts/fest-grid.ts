import {festLetters, letteredTitle, seededName, standingsTable} from "./standings.js";
import type {StageRef} from "./standings.js";
import {normalizeVenue, venueLabel, venueShort, venuesShort, withStartsAt} from "./venue.js";
import type {Venue} from "./venue.js";
import {nameCell} from "./name-cell.js";
import {icon} from "./icons_gen.js";
import {toggleAnchoredPanel} from "./widgets.js";
import { blockLabel, groupLabel } from "./game-tabs.js";
import S from "./i18nstrings.js";
import {PERCENT, roundTo} from "./cells.js";

export interface FestGridVenueObject {
  number?: unknown;
  Number?: unknown;
  title?: unknown;
  Title?: unknown;
  hosts?: unknown;
}

export type FestGridVenue = number | string | FestGridVenueObject | null | undefined;

export interface FestGridSlotObject {
  label?: string;
  seed?: { number?: number | string; position?: number | string; basket?: number | string };
  fromMatch?: { match?: string | number; place?: string | number };
  reseed?: { rank?: number | string };
  team?: { name?: string; label?: string; id?: string };
  placeholder?: string;
}

export type FestGridSlot = string | FestGridSlotObject;

export interface FestGridLiveParticipant {
  name?: string;
  source?: string;
  // seed is the seed number of the team a seed's slot seats, set by the
  // server only once a team sits there.
  seed?: number;
  total?: unknown;
  place?: number;
  // draw is set on a seat a lot fills: the slot's own code, who is sitting in
  // it, and whom it may be filled from once the round it draws from is played
  // out. The server resolves the candidates (ADR-0011).
  draw?: DrawSlot;
}

export interface DrawSlot {
  code: string;
  seated?: number;
  // apart: the other drawn seats of this Match may not hold anyone from the
  // same source (a group), which each candidate names.
  apart?: boolean;
  candidates?: Array<{id: number; name: string; source?: string}>;
  // substitutes: whom an admin may seat instead of a drawn team that drops
  // out — the teams of the same tables that went through on no place. The
  // server lists them only once the candidates are known.
  substitutes?: Array<{id: number; name: string; source?: string}>;
}

export interface FestGridMatch {
  code?: string;
  title?: string;
  status?: string;
  letter?: string;
  venue?: FestGridVenue;
  // startsAt: when the bout starts, as the host typed it; absent, no time.
  startsAt?: string;
  slots?: FestGridSlot[];
  participants?: FestGridLiveParticipant[];
  participantCount?: number | string;
  // bracket is a double elimination's bracket for the Match, "upper" or
  // "lower" (the compiler's store.SchemeMatch.Bracket); the box's head row
  // wears its colour.
  bracket?: string;
  // row pins the Match to a row of the grid's shared row layout (1-based);
  // unset, it flows under the Match before it.
  row?: number;
}

export interface SortRule {
  metric: string;
  dir?: string;
}

export interface ReseedEntry {
  rank?: number;
  participantID?: number;
  name?: string;
  metrics?: Record<string, unknown>;
}

export interface FestGridStage {
  code?: string;
  title?: string;
  stage_type?: string;
  type?: string;
  kind?: string;
  grain?: {block?: string; group?: string; wave?: number};
  standings?: ReseedEntry[];
  reseedReady?: boolean;
  // sort is the Ranker's order, from the server: the columns a table shows.
  sort?: SortRule[] | null;
  layout?: { columns?: number };
  // sources names the stages a table with no Matches of its own ranks — a
  // Block's table over its Rounds, as Hamsa's group stage has.
  sources?: string[] | null;
  matches?: FestGridMatch[];
  reseedEntries?: ReseedEntry[];
  reseedBlockedMessage?: string;
  reseedPendingMatches?: Array<string | number | null | undefined>;
  // config is the stage's config: the fest view wraps the stage's own in
  // config.config, the scheme's copy is the stage's own.
  config?: ({config?: GridStageParams | null} & GridStageParams) | null;
}

// GridStageParams are the protocol params a grid reads off a stage: Brain's
// bold_winner drops the places from a two-seat bout's box and sets its
// winner in bold.
export interface GridStageParams {
  boldWinner?: boolean;
}

export interface FestGridData {
  schemaJson?: unknown;
  stages?: FestGridStage[];
  // gridWidth is the Game's column width in pixels, set in its settings; 0
  // or none keeps the default.
  gridWidth?: number;
}

export interface FestScheme {
  stages?: FestGridStage[];
}

export interface FestGridOptions {
  editable?: boolean;
  canCalculate?: boolean;
  blockedMessage?: string;
  onCalculate?: () => void;
  // error is why the server refused the last calculation, shown under the
  // panel; "" or absent for none.
  error?: string;
  // onDraw seats a Draw Slot, or clears it with a participant of 0. A grid
  // without it draws the panel read-only.
  onDraw?: (slot: string, participant: number) => void;
  // A head or a title is a link only where the caller says where it leads;
  // "" or absent for none. stageHref is where a column's head leads,
  // matchHref a bout's title, groupHref a group table's head.
  stageHref?: (stage: FestGridStage) => string;
  matchHref?: (code: string) => string;
  groupHref?: (stage: FestGridStage) => string;
  // letters is the whole game's letter map — a caller drawing a slice of the
  // scheme passes it, so a slot that names a Match outside the slice still
  // reads its default "Match BU" label.
  letters?: Map<string, string>;
  // editVenue opens a bout's venue dialog (its room, hosts and start time);
  // a host's grid offers it on the bout's card.
  editVenue?: (code: string, title: string) => void;
}

// A drawn grid: its root, its Blocks of Groups (re-shaped to the screen on
// every resize) and the frame that update waits on. One entry per grid, so
// two on a page — the brain grid and its pod board — never share state; a
// grid whose root has left the page is forgotten at the next build or resize.
interface Grid {
  root: HTMLElement;
  blocks: Array<{section: HTMLElement; stack: HTMLElement; units: number[]}>;
  frame: number;
}

const grids = new Set<Grid>();
let resizeListenerBound = false;

// Registered lazily on the first buildFestGrid so the module stays importable
// under plain node; before a grid exists the listener would no-op anyway.
function bindFestGridResizeListener(): void {
  if (resizeListenerBound) return;
  resizeListenerBound = true;
  window.addEventListener("resize", () => {
    for (const grid of liveGrids()) scheduleFestGridUpdate(grid);
  });
}

function liveGrids(): Set<Grid> {
  for (const grid of grids) {
    if (!grid.root.isConnected) grids.delete(grid);
  }
  return grids;
}

interface PaintContext {
  letters: Map<string, string> | null;
  options: FestGridOptions;
}

export function buildFestGrid(data: FestGridData, options: FestGridOptions = {}): HTMLElement {
  bindFestGridResizeListener();
  const scheme = parseScheme(data.schemaJson);
  const stages = scheme?.stages?.length ? scheme.stages : data.stages || [];
  const liveStages = new Map((data.stages || []).map((stage) => [stage.code, stage]));
  const plan = planGrid(stages, liveStages);
  const ctx: PaintContext = {letters: options.letters || festLetters(data.stages as StageRef[]), options};
  liveGrids();

  const root = document.createElement("div");
  root.className = "fest-grid";
  root.style.setProperty("--grid-unit-rows", String(plan.unitRows));
  const width = Number(data.gridWidth) || 0;
  if (width > 0) {
    root.style.setProperty("--fest-col-min", `${width}px`);
    root.style.setProperty("--fest-col-max", `${width}px`);
  }
  const columns = document.createElement("div");
  columns.className = "fest-columns";
  const grid: Grid = {root, blocks: [], frame: 0};
  for (const section of plan.sections) {
    if (section.kind === "block") columns.appendChild(buildBlockColumn(section, grid, ctx));
    else if (section.kind === "standings") columns.appendChild(buildStandingsStage(section, ctx));
    else columns.appendChild(buildMatchesStage(section, ctx));
  }
  root.appendChild(columns);
  grids.add(grid);
  scheduleFestGridUpdate(grid);
  return root;
}

// --- the plan ---------------------------------------------------------------
//
// planGrid is the grid's layout without its DOM: what each column is, how
// many rows each box takes of the shared row grid, and how a Block of Groups
// packs into columns. The builders below read it and add nothing.

// GridItem is one box — a Match or a Group's table — its rows (a head and its
// seats), the units of the shared row it spans, and the row it is pinned to.
export interface GridItem {
  rows: number;
  units: number;
  row?: number;
}

// GridTable is a ranked stage drawn as a table: its rows in seating order,
// and the sort whose first key is the table's one number — none until the
// Ranker has written the table.
export interface GridTable {
  stage: FestGridStage;
  live: FestGridStage;
  entries: ReseedEntry[];
  order: string[];
  // seeds is the seed number of each team seated from a seed, by name.
  seeds?: Map<string, string>;
  sort?: SortRule[] | null;
  item: GridItem;
}

// GridBoxes is a stage drawn as Match boxes, one item per Match.
export interface GridBoxes {
  stage: FestGridStage;
  live: FestGridStage;
  boxes: Array<GridItem & {match: FestGridMatch}>;
}

// GridBlock is a Block of Groups: its tables (or a legacy stage's boxes)
// stacked under one head, wrapped into `cols` columns of `rows` units — one
// column until the screen is measured.
export interface GridBlock {
  stages: FestGridStage[];
  entries: Array<GridTable | GridBoxes>;
  rows: number;
  cols: number;
}

export type GridSection =
  | ({kind: "matches"} & GridBoxes)
  | ({kind: "standings"} & GridTable)
  | ({kind: "block"} & GridBlock);

export interface GridPlan {
  unitRows: number;
  sections: GridSection[];
}

// The grid's rows are shared across its columns, like the sheet's: a row is
// the grid's tallest box, up to a head and four seats, and anything taller
// spans as many rows as it needs, so what stands beside it stays level. A
// board of two-seat Matches gets three-row units; every grid with a group table
// gets five.
const MAX_UNIT_ROWS = 5;
// A three-team Match is drawn as tall as a four-team one, with an empty last
// row, so the boxes beside it line up.
const THREE_TEAM_MATCH = 3;
const FOUR_TEAM_MATCH = 4;

export function planGrid(stages: FestGridStage[], liveStages: Map<string | undefined, FestGridStage> = new Map()): GridPlan {
  const liveOf = (stage: FestGridStage) => liveStages.get(stage.code) || stage;
  const items: GridItem[] = [];
  // A Group is a table, not a wall of Matches: a group of nine plays twelve of
  // them, and twelve boxes say less about who is winning than nine rows do.
  // The Matches are still there — the detailed tab lists them. A Group the Ranker
  // has not written yet gets placeless rows in seating order, so the map of
  // who sits where is there before a Match is played. Bracket rounds carry no
  // group and keep their boxes, and so does a legacy grouped stage the scheme
  // never graded (kind unknown).
  const table = (stage: FestGridStage): GridTable | null => {
    const live = liveOf(stage);
    const seats = blockOf(stage) !== "" ? stageSeats(stage, live) : [];
    const order = seats.map((seat) => seat.name);
    const seeds = seedsByName(seats);
    const standings = live.standings || stage.standings || [];
    let ranked: Pick<GridTable, "entries" | "sort">;
    // A table over other stages holds whoever sits in the first of them, so
    // before a Match is played it lists those seats, placeless, rather than
    // drawing a heading over nothing.
    const source = stage.sources?.length && !(stage.matches || []).length
      ? stages.find((other) => other.code === stage.sources?.[0])
      : undefined;
    const sourceOrder = source ? stageSeats(source, liveOf(source)).map((seat) => seat.name) : [];
    if (standings.length) ranked = {entries: standings, sort: live.sort || stage.sort};
    else if (stage.grain?.group && order.length && stage.kind) ranked = {entries: order.map((name) => ({name, metrics: {}}))};
    else if (sourceOrder.length) ranked = {entries: sourceOrder.map((name) => ({name, metrics: {}})), sort: live.sort || stage.sort};
    else return null;
    const item = {rows: 1 + ranked.entries.length, units: 1};
    items.push(item);
    return {stage, live, order, seeds, item, ...ranked};
  };
  const boxes = (stage: FestGridStage): GridBoxes => ({
    stage,
    live: liveOf(stage),
    boxes: (stage.matches || []).map((match) => {
      const item = {match, rows: 1 + gridSlotRowCount(match, match.slots || []), units: 1, row: match.row};
      items.push(item);
      return item;
    }),
  });
  const sections: GridSection[] = groupStagesByBlock(stages).map((bucket) => {
    if (bucket.length > 1) {
      return {kind: "block", stages: bucket, entries: bucket.map((stage) => table(stage) || boxes(stage)), rows: 1, cols: 1};
    }
    const ranked = table(bucket[0]);
    return ranked ? {kind: "standings", ...ranked} : {kind: "matches", ...boxes(bucket[0])};
  });
  const unitRows = Math.min(MAX_UNIT_ROWS, Math.max(1, ...items.map(({rows}) => rows)));
  for (const item of items) item.units = Math.max(1, Math.ceil(item.rows / unitRows));
  for (const section of sections) {
    if (section.kind === "block") Object.assign(section, packBlock(blockUnits(section.entries)));
  }
  return {unitRows, sections};
}

// A table spans its units; a stage of boxes one.
function blockUnits(entries: Array<GridTable | GridBoxes>): number[] {
  return entries.map((entry) => ("item" in entry ? entry.item.units : 1));
}

// A Block of Groups wraps into as many columns as the screen's height asks
// for: as many rows as fit below the block's head, then the next column — so
// the whole grid fits one screen where its Match columns do. The row is the
// unit the CSS sizes; the JS only counts, and evens the columns out. Until
// the screen is measured the stack is one column.
const MIN_BLOCK_ROWS = 2;

export function packBlock(units: number[], viewportRows?: number): {rows: number; cols: number} {
  const total = units.reduce((sum, span) => sum + span, 0);
  if (viewportRows === undefined) return {rows: total || 1, cols: 1};
  const most = Math.max(viewportRows, MIN_BLOCK_ROWS, ...units);
  const cols = columnsFor(units, most);
  // The fewest rows that still pack into that many columns — 12 groups at
  // five to a column read as 4+4+4, not 5+5+2.
  let rows = Math.ceil(total / cols);
  while (rows < most && columnsFor(units, rows) > cols) rows += 1;
  return {rows, cols};
}

// columnsFor packs the stack the way CSS auto-placement will: down a column
// while the next item fits, else the next column.
function columnsFor(units: number[], rows: number): number {
  let cols = 1;
  let filled = 0;
  for (const span of units) {
    if (filled + span > rows) {
      cols += 1;
      filled = 0;
    }
    filled += span;
  }
  return cols;
}

// --- the paint --------------------------------------------------------------

// groupStagesByBlock buckets consecutive group stages of one Block together
// (reseeds dropped — the reseed tab holds those), leaving every other stage
// in a bucket of its own.
// blockOf names a Group stage's Block, as the grain says; a stage without a
// Group is its own column.
function blockOf(stage: FestGridStage): string {
  return stage.grain?.group ? stage.grain.block || "" : "";
}

function groupStagesByBlock(stages: FestGridStage[]): FestGridStage[][] {
  const buckets: FestGridStage[][] = [];
  let block = "";
  for (const stage of stages) {
    if ((stage.stage_type || stage.type) === "reseed") {
      block = "";
      continue;
    }
    const grouped = blockOf(stage);
    if (grouped && grouped === block) {
      buckets[buckets.length - 1].push(stage);
    } else {
      buckets.push([stage]);
    }
    block = grouped;
  }
  return buckets;
}

// stageColumn is a column of the grid: one stage, or a Block's stack.
function stageColumn(stage: FestGridStage, columns: number, className = ""): HTMLElement {
  const column = document.createElement("section");
  column.className = `grid-stage${className ? " " + className : ""}`;
  if (stage.code) column.classList.add(`grid-stage-${stageClassSuffix(stage.code)}`);
  column.dataset.stageCode = stage.code || "";
  column.style.setProperty("--stage-columns", String(columns));
  return column;
}

function buildBlockColumn(section: GridBlock, grid: Grid, ctx: PaintContext): HTMLElement {
  const column = stageColumn(section.stages[0], 1, "grid-stage-block");

  const header = document.createElement("div");
  header.className = "grid-stage-head";
  header.appendChild(el("h2", "", blockLabel(section.stages as StageRef[])));
  column.appendChild(header);

  // One container for the whole stack: .grid-stage lays out via
  // `display: contents`, so loose children would each take a column.
  const stack = document.createElement("div");
  stack.className = "grid-block-stack";
  for (const entry of section.entries) {
    stack.appendChild("item" in entry ? buildStandingsTable(entry, ctx.options) : buildMatchBoxes(entry, ctx));
  }
  setBlockShape(column, section.rows, section.cols);
  grid.blocks.push({section: column, stack, units: blockUnits(section.entries)});
  column.appendChild(stack);
  return column;
}

function setBlockShape(section: HTMLElement, rows: number, cols: number): void {
  section.style.setProperty("--block-rows", String(rows));
  section.style.setProperty("--block-cols", String(cols));
}

// layoutBlockColumns re-shapes every Block of Groups to the screen: measure
// the rows that fit below its head, re-pack, repaint the shape.
function layoutBlockColumns(grid: Grid): void {
  for (const {section, stack, units} of grid.blocks) {
    const unit = parseFloat(getComputedStyle(stack).gridTemplateRows) || 0;
    if (!unit) continue; // not laid out yet — the plan's one column stands
    const top = stack.getBoundingClientRect().top + window.scrollY;
    const shape = packBlock(units, Math.floor((window.innerHeight - top) / unit));
    setBlockShape(section, shape.rows, shape.cols);
  }
}

export function buildReseedStagePanel(
  stage: FestGridStage | null | undefined,
  options: FestGridOptions = {},
): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "results-wrapper reseed-results-wrapper";

  const entries = Array.isArray(stage?.reseedEntries) ? stage.reseedEntries : [];
  const blockedMessage = reseedBlockedMessage(stage, options);
  if (options.editable) {
    const actions = document.createElement("div");
    actions.className = "cluster";
    const calculateButton = document.createElement("button");
    calculateButton.type = "button";
    calculateButton.className = "btn";
    calculateButton.textContent = entries.length > 0
      ? S.fest.reseed.recalculate()
      : S.fest.reseed.calculate();
    calculateButton.disabled = !options.canCalculate;
    if (!options.canCalculate) {
      calculateButton.title = blockedMessage || S.fest.reseed.blockedDefault();
    }
    calculateButton.addEventListener("click", () => {
      if (calculateButton.disabled) return;
      options.onCalculate?.();
    });
    actions.appendChild(calculateButton);
    wrapper.appendChild(actions);
  }

  // The columns are the Ranker's sort rules, one each, as the server sent them.
  // The lot is the last of them and is drawn only for teams level on all the
  // rest, so where nobody needed one its column is all zeros and goes.
  const sortRules = stage?.sort || [];
  const metricColumns = sortRules.map((rule) => rule.metric)
    .filter((metric, index, values) => values.indexOf(metric) === index)
    .filter((metric) => metric !== "draw" || entries.some((entry) => Number(entry.metrics?.draw) > 0));
  // The source Matches speak in letters; a column that reads the same in
  // every row — the qualifier seats everyone from one Match — says nothing
  // and goes.
  const letters = options.letters;
  const sources = entries.map((entry) => String(entry.metrics?.match || "").split("+").filter(Boolean)
    .map((code) => letters?.get(code) || code).join(", "));
  const hasSourceMatch = sources.some(Boolean) && new Set(sources).size > 1;

  wrapper.appendChild(standingsTable({
    className: "reseed-results-table",
    columns: [
      {label: S.fest.reseed.colPlace(), kind: "place"},
      {label: S.fest.reseed.colTeam(), kind: "name"},
      ...(hasSourceMatch ? [{label: S.fest.reseed.colMatch(), kind: "num" as const}] : []),
      ...metricColumns.map((metric) => ({label: reseedMetricHeader(metric, sortRules), kind: "num" as const})),
    ],
    rows: entries.map((entry, index) => [
      entry.rank || index + 1,
      entry.name || "",
      ...(hasSourceMatch ? [sources[index]] : []),
      ...metricColumns.map((metric) => reseedMetricValue(metric, entry.metrics?.[metric])),
    ]),
  }));

  if (options.editable && !options.canCalculate && blockedMessage) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = blockedMessage;
    wrapper.appendChild(empty);
  } else if (entries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = S.fest.reseed.empty();
    wrapper.appendChild(empty);
  }
  // The line that says what the reseed waits for already says why; a refusal
  // stands under a panel the server called ready.
  if (options.editable && options.error && (options.canCalculate || !blockedMessage)) {
    const refusal = document.createElement("p");
    refusal.className = "hint hint-danger";
    refusal.textContent = options.error;
    wrapper.appendChild(refusal);
  }

  return wrapper;
}

// reseedBlockedMessage names the bouts a reseed still waits for, by their
// letters where the caller passed them; the server's own line names them by
// code, so it comes second.
function reseedBlockedMessage(stage: FestGridStage | null | undefined, options: FestGridOptions = {}): string {
  const fromOptions = String(options.blockedMessage || "").trim();
  if (fromOptions) return fromOptions;
  const pending = Array.isArray(stage?.reseedPendingMatches)
    ? stage.reseedPendingMatches.map((code) => String(code || "").trim()).filter(Boolean)
      .map((code) => options.letters?.get(code) || code)
    : [];
  if (pending.length === 1) return S.fest.reseed.blockedOne(pending[0]);
  if (pending.length > 1) return S.fest.reseed.blockedMany(pending.join(", "));
  return String(stage?.reseedBlockedMessage || "").trim();
}

// buildStandingsStage draws a ranking Kind as its own table — place, team, and
// whatever the block ranks by. It is what the source sheets show for a group,
// and it fits a column where a dozen Match boxes do not.
function buildStandingsStage(section: GridTable, ctx: PaintContext): HTMLElement {
  const {stage} = section;
  const column = stageColumn(stage, 1);
  column.appendChild(stageHead(stage, stage.grain?.group ? blockLabel([stage as StageRef]) : stage.title, ctx));
  const body = document.createElement("div");
  body.className = "grid-matches";
  body.appendChild(buildStandingsTable(section, ctx.options));
  column.appendChild(body);
  return column;
}

// stageHead is a column's title, a link where the caller says where the
// stage is.
function stageHead(stage: FestGridStage, title: string | undefined, ctx: PaintContext): HTMLElement {
  const href = ctx.options.stageHref?.(stage) || "";
  const header = document.createElement(href ? "a" : "div");
  header.className = "grid-stage-head";
  if (href) {
    (header as HTMLAnchorElement).href = href;
    header.classList.add("grid-stage-link");
  }
  header.appendChild(el("h2", "", title));
  return header;
}

// A table's head row names what the table is — the group, or the Block when
// it is the Block's only table — and the table it plays at, the way a Match
// box says "Match A · venue 1". A Group holds one table, so the venue is its
// own.
interface TableHead {
  title: string;
  // where is the venues the stage's Matches play at, as its head says it.
  where: string;
}

function tableHead(stage: FestGridStage, liveStage: FestGridStage): TableHead {
  return {
    title: stage.grain?.group ? groupLabel(stage as StageRef) : String(stage.title || ""),
    where: stageWhere(stage, liveStage),
  };
}

// stageWhere is where a stage's Matches are played: the one table they all
// sit at with its title, or the tables a group spreads over by number
// (venues 1, 2), or nothing when some Match has no table.
function stageWhere(stage: FestGridStage, liveStage: FestGridStage): string {
  const liveMatches = new Map((liveStage.matches || []).map((match) => [match.code, match]));
  const found = new Map<number, Venue>();
  for (const match of stage.matches || []) {
    const venue = firstVenue(liveMatches.get(match.code)?.venue, match.venue);
    if (!venue) return "";
    found.set(venue.number, venue);
  }
  const venues = [...found.values()];
  if (venues.length === 1) return venueText(venues[0]);
  return venuesShort(venues);
}

// seedsByName is the seed number of each seat a seed filled, by its name.
function seedsByName(seats: ReadonlyArray<{name: string; seed: string}>): Map<string, string> {
  return new Map(seats.filter((seat) => seat.seed).map((seat) => [seat.name, seat.seed]));
}

// stageSeats is the seating order of a stage's participants — first
// appearance across its Matches, which is how the schedule dealt them — each
// with its seed number when a seed seated it. The grid's rows sit in this
// order, not place order, so a live group never reshuffles under the reader.
// An unseated slot contributes its label ("Reseed-3"), so the map of who
// proceeds where survives until the reseed fills the names.
function stageSeats(stage: FestGridStage, liveStage: FestGridStage): Array<{name: string; seed: string}> {
  const seats: Array<{name: string; seed: string}> = [];
  const seen = new Set<string>();
  const liveMatches = new Map((liveStage.matches || []).map((match) => [match.code, match]));
  (stage.matches || []).forEach((match) => {
    const live = liveMatches.get(match.code);
    const liveTeams = live?.participants || match.participants || [];
    const slots = match.slots || [];
    const count = Math.max(liveTeams.length, slots.length);
    for (let index = 0; index < count; index += 1) {
      const team = liveTeams[index] || {};
      const name = String(team.name || "") ||
        (slots[index] !== undefined ? slotLabel(slots[index], team) : "");
      if (!name || seen.has(name)) continue;
      seen.add(name);
      seats.push({name, seed: slotSeed(slots[index], team)});
    }
  });
  return seats;
}

// A Group's table is a Match box: the same article and cells the Match boxes
// beside it wear, so one skin covers both by construction. The rows sit in
// seating order; the columns are the name, the place, and the one number the
// Block ranks by first — a second number costs forty pixels the names need,
// and everything else belongs on the stage's own page.
function buildStandingsTable({stage, live, entries, order, seeds, sort, item}: GridTable, options: FestGridOptions = {}): HTMLElement {
  const metric = sort?.[0]?.metric;
  const head = tableHead(stage, live);
  const box = el("article", `grid-box grid-standings${metric ? "" : " grid-standings-bare"}`, "");
  const grid = el("div", "grid-slot-grid", "");
  const title = gridCell("grid-slot-head grid-match-head-cell", "");
  title.appendChild(headLayout(groupTitleNode(stage, head.title, options), head.where));
  grid.appendChild(title);
  if (metric) grid.appendChild(gridHeadCell("slot-total-head", standingsMetricLabel(metric)));
  grid.appendChild(gridHeadCell("slot-place-head", S.fest.grid.colPlace()));
  const rows = order.length
    ? entries.slice().sort((a, b) => slotIndex(order, a) - slotIndex(order, b))
    : entries;
  spanRows(box, item);
  const realRows = rows.map((entry) => {
    const name = String(entry.name || "");
    const cells = [slotTeamCell(name, seeds?.get(name))];
    if (metric) cells.push(gridCell("slot-total", reseedMetricValue(metric, entry.metrics?.[metric])));
    cells.push(gridCell("slot-place", placeText(Number(entry.metrics?.place ?? entry.rank) || null)));
    cells.forEach((cell) => grid.appendChild(cell));
    return cells;
  });
  decorateGridSlotRows(realRows);
  box.appendChild(grid);
  return box;
}

// slotIndex finds an entry's seat in the slot order; a name the schedule never
// seated sinks below everyone it did.
function slotIndex(order: string[], entry: ReseedEntry): number {
  const index = order.indexOf(String(entry.name || ""));
  return index < 0 ? order.length + Number(entry.rank || 0) : index;
}

// The grid's columns are a glance wide, and it already writes M and Σ rather
// than "place" and "sum". The few metrics whose names do not fit get the same
// treatment; everything else keeps the word the reseed panel uses.
function standingsMetricLabel(metric: string): string {
  const short: Record<string, string> = {
    points: S.fest.metricShort.points(),
    taken: S.fest.metricShort.taken(),
    bouts: S.fest.metricShort.bouts(),
    place_sum: S.fest.metricShort.placeSum(),
  };
  return short[metric] || reseedMetricLabel(metric);
}

function buildMatchesStage(section: GridBoxes, ctx: PaintContext): HTMLElement {
  const {stage} = section;
  const column = stageColumn(stage, stage.layout?.columns || preferredColumns(stage.matches?.length || 1));
  column.appendChild(stageHead(stage, stage.title, ctx));
  column.appendChild(buildMatchBoxes(section, ctx));
  const draw = buildDrawPanel(section, ctx);
  if (draw) column.appendChild(draw);
  return column;
}

// buildDrawPanel is the Draw a host makes on the day: a Round whose seats no
// result fills — Hamsa's three fourth places before its second Game — gets a
// select per seat under its boxes, offering whoever is still to be drawn. It
// stands where a reseed's calculate button does, and for the same reason: the
// seats above it stay empty until somebody presses it.
function buildDrawPanel(section: GridBoxes, ctx: PaintContext): HTMLElement | null {
  const seats: Array<{match: FestGridMatch; draw: DrawSlot; label: string}> = [];
  const liveMatches = new Map((section.live.matches || []).map((match) => [match.code, match]));
  for (const {match} of section.boxes) {
    const live = liveMatches.get(match.code) || match;
    for (const participant of live.participants || []) {
      if (participant.draw?.code) seats.push({match: live, draw: participant.draw, label: participant.source || ""});
    }
  }
  if (!seats.length || !ctx.options.editable) return null;

  const panel = document.createElement("section");
  panel.className = "grid-draw-panel u-col u-gap-xs";
  panel.appendChild(el("h3", "grid-draw-head", S.fest.draw.title()));

  const ready = seats.some((seat) => (seat.draw.candidates || []).length > 0);
  if (!ready) {
    panel.appendChild(el("p", "empty", S.fest.draw.pending()));
    return panel;
  }
  // A team already drawn into another seat of this Round is off the list: it
  // plays one table per Round, and offering it twice would leave one short.
  const taken = new Set(seats.map((seat) => seat.draw.seated || 0).filter(Boolean));
  for (const seat of seats) {
    // The kit's field: the label over the control, which is what a column
    // 200px wide has room for.
    const row = el("label", "field grid-draw-row", "");
    const bout = ctx.letters?.get(seat.match.code || "") || seat.match.title || seat.match.code || "";
    const partners = seats.filter((other) => other.match === seat.match && other !== seat);
    row.appendChild(el("span", "", partners.length && seat.label ? S.fest.draw.seatOf(bout, seat.label) : S.fest.draw.seat(bout)));
    // An apart seat hides whoever comes from the group a partner seat already
    // drew from; the server refuses that pairing anyway.
    const blocked = new Set<string>();
    if (seat.draw.apart) {
      for (const other of partners) {
        const source = drawOptions(other.draw).find((candidate) => candidate.id === other.draw.seated)?.source;
        if (source) blocked.add(source);
      }
    }
    const select = document.createElement("select");
    const none = document.createElement("option");
    none.value = "0";
    none.textContent = S.fest.draw.none();
    select.appendChild(none);
    const offer = (parent: HTMLElement, list: Array<{id: number; name: string; source?: string}>) => {
      for (const candidate of list) {
        if (taken.has(candidate.id) && candidate.id !== seat.draw.seated) continue;
        if (candidate.source && blocked.has(candidate.source) && candidate.id !== seat.draw.seated) continue;
        const item = document.createElement("option");
        item.value = String(candidate.id);
        item.textContent = candidate.name;
        item.selected = candidate.id === seat.draw.seated;
        parent.appendChild(item);
      }
    };
    offer(select, seat.draw.candidates || []);
    // A team that drops out is replaced by one that went through on no
    // place; they stand apart under their own heading so nobody draws one by
    // mistake.
    if ((seat.draw.substitutes || []).length) {
      const group = document.createElement("optgroup");
      group.label = S.fest.draw.substitutes();
      offer(group, seat.draw.substitutes || []);
      if (group.children.length) select.appendChild(group);
    }
    select.value = String(seat.draw.seated || 0);
    select.addEventListener("change", () => ctx.options.onDraw?.(seat.draw.code, Number(select.value) || 0));
    row.appendChild(select);
    if ((seat.draw.substitutes || []).some((candidate) => candidate.id === seat.draw.seated)) {
      row.appendChild(el("span", "hint", S.fest.draw.substituted()));
    }
    panel.appendChild(row);
  }
  return panel;
}

// drawOptions is everyone a drawn seat may hold: its candidates, then the
// substitutes.
function drawOptions(draw: DrawSlot): Array<{id: number; name: string; source?: string}> {
  return [...(draw.candidates || []), ...(draw.substitutes || [])];
}

function buildMatchBoxes({stage, live, boxes}: GridBoxes, ctx: PaintContext): HTMLElement {
  const matches = document.createElement("div");
  matches.className = "grid-matches";
  const liveMatches = new Map((live.matches || []).map((match) => [match.code, match]));
  const bold = Boolean(live.config?.config?.boldWinner ?? stage.config?.boldWinner);
  for (const item of boxes) {
    const box = buildMatchBox(item.match, liveMatches.get(item.match.code), item.rows, ctx, undefined, bold);
    spanRows(box, item);
    matches.appendChild(box);
  }
  return matches;
}

// BoutColumn is a column a caller adds to a bout's box after the place: its head and
// one value per seat, in seat order.
export interface BoutColumn {
  head: string;
  values: string[];
}

// buildBoutBox is one bout as the grid draws it, standing on its own: the
// letter, the start time and the venue in its head, then the seats with Σ and
// the place, and the caller's column after them (a group's points). The group view of a
// bout page lays a group's bouts out with it.
export function buildBoutBox(match: FestGridMatch, liveMatch: FestGridMatch | undefined, options: FestGridOptions, extra?: BoutColumn): HTMLElement {
  const ctx: PaintContext = {letters: options.letters || null, options};
  const rows = gridSlotRowCount(match, match.slots || []) + 1;
  return buildMatchBox(match, liveMatch, rows, ctx, extra);
}

// spanRows sets a box on the shared row grid: its span, at the row it is
// pinned to or flowing under the box before it.
function spanRows(box: HTMLElement, item: GridItem): void {
  box.dataset.units = String(item.units);
  box.style.setProperty("grid-row", item.row ? `${item.row} / span ${item.units}` : `span ${item.units}`);
}

// boldWinner, on a bout of two seats, leaves the place out and sets the
// winner's row in bold instead; a bout of more seats keeps its places.
function buildMatchBox(match: FestGridMatch, liveMatch: FestGridMatch | undefined, rows: number, ctx: PaintContext, extra?: BoutColumn, boldWinner = false): HTMLElement {
  const box = document.createElement("article");
  box.className = `grid-box grid-match ${liveMatch?.status || "pending"}`;
  box.dataset.matchCode = match.code || "";
  if (match.bracket) box.dataset.bracket = match.bracket;

  const placeless = boldWinner && !extra && rows - 1 === 2;
  const venue = firstVenue(liveMatch?.venue, match.venue);
  const grid = document.createElement("div");
  grid.className = extra ? "grid-slot-grid grid-slot-grid-extra" : placeless ? "grid-slot-grid grid-slot-grid-placeless" : "grid-slot-grid";
  grid.appendChild(matchHeadCell(match, venue, ctx, liveMatch?.startsAt ?? match.startsAt));
  grid.appendChild(gridHeadCell("slot-total-head", "Σ"));
  if (!placeless) grid.appendChild(gridHeadCell("slot-place-head", S.fest.grid.colPlace()));
  if (extra) grid.appendChild(gridHeadCell("slot-total-head", extra.head));
  const liveTeams = liveMatch?.participants || [];
  const slots = match.slots || [];
  const realRows: HTMLElement[][] = [];
  for (let index = 0; index < rows - 1; index += 1) {
    const slot = slots[index];
    if (!slot) {
      phantomSlotCells().slice(0, placeless ? 2 : 3).forEach((cell) => grid.appendChild(cell));
      if (extra) grid.appendChild(gridCell("slot-total grid-slot-phantom-cell", ""));
      continue;
    }
    const live = liveTeams[index] || {};
    const cells = [
      slotTeamCell(slotLabel(slot, live, ctx.letters), slotSeed(slot, live)),
      gridCell("slot-total", scoreText(live.total)),
    ];
    if (!placeless) cells.push(gridCell("slot-place", placeText(live.place)));
    // A finished bout's winner: the one place 1 of the two (a draw has two).
    if (placeless && liveMatch?.status === "finished" && live.place === 1 && liveTeams.filter((team) => team?.place === 1).length === 1) {
      cells.forEach((cell) => cell.classList.add("grid-slot-winner"));
    }
    if (extra) cells.push(gridCell("slot-total", extra.values[index] || ""));
    realRows.push(cells);
    cells.forEach((cell) => grid.appendChild(cell));
  }
  decorateGridSlotRows(realRows);
  box.appendChild(grid);
  return box;
}

function gridSlotRowCount(match: FestGridMatch, slots: FestGridSlot[]): number {
  const declared = Number(match.participantCount);
  const rowCount = Math.max(slots.length, Number.isFinite(declared) ? declared : 0);
  return rowCount === THREE_TEAM_MATCH ? FOUR_TEAM_MATCH : rowCount;
}

function gridHeadCell(className: string, text: string): HTMLElement {
  const cell = gridCell(`grid-slot-head ${className}`, "");
  cell.appendChild(el("span", "grid-head-metric", text));
  return cell;
}

function gridCell(className: string, text: string): HTMLElement {
  return el("div", `grid-slot-cell ${className}`, text);
}

function phantomSlotCells(): HTMLElement[] {
  return [
    gridCell("slot-source grid-slot-phantom-cell", ""),
    gridCell("slot-total grid-slot-phantom-cell", ""),
    gridCell("slot-place grid-slot-phantom-cell", ""),
  ].map((cell) => {
    cell.setAttribute("aria-hidden", "true");
    return cell;
  });
}

function decorateGridSlotRows(rows: HTMLElement[][]): void {
  if (rows.length === 0) return;
  const first = rows[0];
  const last = rows[rows.length - 1];
  first[0].classList.add("grid-slot-top-left");
  first[first.length - 1].classList.add("grid-slot-top-right");
  last.forEach((cell) => cell.classList.add("grid-slot-row-last"));
  last[0].classList.add("grid-slot-bottom-left");
  last[last.length - 1].classList.add("grid-slot-bottom-right");
}

// A bout's head holds what fits a narrow column: the letter, the start time
// and the venue's number. Everything else about the bout (its whole title,
// its bracket, the venue's name) is on the card its ⓘ opens; the venue and
// time are part of that button, so a click on them opens the card too.
function matchHeadCell(match: FestGridMatch, venue: Venue | null, ctx: PaintContext, startsAt?: string): HTMLElement {
  const cell = gridCell("grid-slot-head grid-match-head-cell", "");
  const where = venue ? venueShort(venue) : "";
  const layout = headLayout(matchTitleNode(match, ctx), "");
  layout.appendChild(matchInfoButton(match, venue, ctx, startsAt, venueLabel(null, "grid-match-venue", withStartsAt(where, startsAt))));
  cell.appendChild(layout);
  return cell;
}

function headLayout(title: HTMLElement, where: string): HTMLElement {
  const layout = document.createElement("span");
  layout.className = "grid-match-head-layout";
  // A title is a heading, not a name to read whole: a long one fades the
  // kit's way, with no popover.
  title.classList.add("u-clip-fade");
  layout.appendChild(title);
  // The venue clips where the head ends; its whole title is a popover away.
  const label = venueLabel(null, "grid-match-venue", where);
  if (label) layout.appendChild(label);
  return layout;
}

function matchInfoButton(match: FestGridMatch, venue: Venue | null, ctx: PaintContext, startsAt: string | undefined, where: HTMLElement | null): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "grid-match-info";
  if (where) button.appendChild(where);
  button.title = S.fest.grid.matchInfo();
  button.setAttribute("aria-label", S.fest.grid.matchInfo());
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  button.appendChild(icon("info"));
  button.addEventListener("click", () => {
    toggleAnchoredPanel(button, () => matchCard(match, venue, ctx, startsAt));
  });
  return button;
}

// matchCard is the whole of what the grid knows about a bout: its title in
// full, its bracket, when and where it is played, and the way to it.
function matchCard(match: FestGridMatch, venue: Venue | null, ctx: PaintContext, startsAt?: string): HTMLElement {
  const card = document.createElement("div");
  card.className = "popover grid-match-card u-col u-gap-xs u-align-start";
  card.setAttribute("role", "dialog");
  const title = fullMatchLabel(match, ctx.letters);
  card.setAttribute("aria-label", title);
  card.appendChild(el("strong", "", title));
  const bracket = match.bracket === "upper" ? S.fest.grid.bracketUpper() : match.bracket === "lower" ? S.fest.grid.bracketLower() : "";
  if (bracket) {
    card.dataset.bracket = String(match.bracket);
    card.appendChild(el("span", "grid-match-card-bracket", bracket));
  }
  const time = (startsAt || "").trim();
  if (time) card.appendChild(el("span", "", S.fest.grid.cardStartsAt(time)));
  if (venue) card.appendChild(el("span", "", venueText(venue)));
  if (venue?.hosts) card.appendChild(el("span", "", venue.hosts));
  const editVenue = ctx.options.editVenue;
  if (editVenue && match.code) {
    const edit = el("button", "btn btn-xs", "");
    edit.setAttribute("type", "button");
    edit.append(icon("pencil"), S.ek.venue.edit());
    edit.addEventListener("click", () => editVenue(String(match.code), title));
    card.appendChild(edit);
  }
  const href = matchTitleHref(match, ctx);
  if (href) {
    const link = el("a", "", S.fest.grid.cardOpen());
    link.href = href;
    card.appendChild(link);
  }
  return card;
}

// groupTitleNode is a group table's name, a link where the page says where
// the group's bouts are.
function groupTitleNode(stage: FestGridStage, title: string, options: FestGridOptions): HTMLElement {
  const href = options.groupHref?.(stage) || "";
  if (!href) return el("span", "grid-match-title", title);
  const link = el("a", "grid-match-title grid-match-title-link", title);
  link.href = href;
  return link;
}

function matchTitleNode(match: FestGridMatch, ctx: PaintContext): HTMLElement {
  const label = matchLabel(match, ctx.letters);
  const href = matchTitleHref(match, ctx);
  if (!href) return el("span", "grid-match-title", label);
  const link = el("a", "grid-match-title grid-match-title-link", label);
  link.href = href;
  return link;
}

// matchTitleHref is where a bout's title leads: the page's own link for it,
// or nowhere.
function matchTitleHref(match: FestGridMatch, ctx: PaintContext): string {
  return ctx.options.matchHref?.(String(match.code || "")) || "";
}

export function parseScheme(raw: unknown): FestScheme | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw as string) as FestScheme;
  } catch (error) {
    return null;
  }
}

export function reseedMetricHeader(metric: string, sortRules: SortRule[]): string {
  const rule = sortRules.find((item) => item.metric === metric);
  const direction = rule?.dir === "asc" ? "↑" : rule?.dir === "desc" ? "↓" : "";
  return direction ? `${reseedMetricLabel(metric)} ${direction}` : reseedMetricLabel(metric);
}

function reseedMetricLabel(metric: string): string {
  const labels: Record<string, string> = {
    place_sum: S.fest.metric.placeSum(),
    total: "Σ",
    plus: "Σ+",
    tiebreak: S.fest.metric.tiebreak(),
    correct_50: "+50",
    correct_40: "+40",
    correct_30: "+30",
    correct_20: "+20",
    correct_10: "+10",
    taken50: "+50",
    taken40: "+40",
    taken30: "+30",
    taken20: "+20",
    taken10: "+10",
    wrong_50: "−50",
    wrong_40: "−40",
    wrong_30: "−30",
    wrong_20: "−20",
    wrong_10: "−10",
    points_share: S.fest.metric.pointsShare(),
    taken_share: S.fest.metric.takenShare(),
    diff: "+/−",
    taken_base: S.fest.metric.takenBase(),
    points: S.fest.metric.points(),
    rating: S.fest.metric.rating(),
    taken: S.fest.metric.taken(),
    bouts: S.fest.metric.bouts(),
    draw: S.fest.metric.draw(),
    stage: S.fest.metric.stage(),
    wins: S.fest.metric.wins(),
    losses: S.fest.metric.losses(),
    seed: S.fest.metric.seed(),
    first: S.fest.metric.first(),
  };
  return labels[metric] || metric;
}

export function reseedMetricValue(metric: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  const number = Number(value);
  if (!Number.isFinite(number) || String(value).trim() === "") return String(value);
  if (metric.endsWith("_share")) return `${scoreText(roundTo(number * PERCENT, 1))}%`;
  // A rating score is points plus taken over fifty: exact in two places,
  // printed with the binary noise of the sum otherwise.
  return scoreText(roundTo(number, 2));
}

// Column counts a stage of Matches is laid out in, by how many it holds.
const WIDE_STAGE_COLUMNS = 6;
const MEDIUM_STAGE_COLUMNS = 4;

function preferredColumns(count: number): number {
  if (count >= WIDE_STAGE_COLUMNS) return WIDE_STAGE_COLUMNS;
  if (count >= MEDIUM_STAGE_COLUMNS) return MEDIUM_STAGE_COLUMNS;
  if (count >= 2) return 2;
  return 1;
}

// The Matches wear their letter — the sheets' A..Z, AA.. handle — as the
// compiler dealt them and the fest view carries them; a URL says the letter too.
// A bout with no title of its own is its letter alone in a box's head, where
// the column is narrow, and the full default title on its card.
function matchLabel(match: FestGridMatch, letters: Map<string, string> | null): string {
  const full = fullMatchLabel(match, letters);
  // Whatever wears the default wording keeps only its handle: the
  // letter the grid dealt, or the one a scheme already wrote into the title.
  const prefix = S.fest.grid.matchDefault("");
  const handle = full.startsWith(prefix) ? full.slice(prefix.length) : "";
  return handle && !/\s/.test(handle) ? handle : full;
}

function fullMatchLabel(match: FestGridMatch, letters: Map<string, string> | null): string {
  const letter = letters?.get(match.code || "");
  if (hasDefaultTitle(match)) return S.fest.grid.matchDefault(String(letter || match.code));
  return letteredTitle(String(match.title), letter);
}

function hasDefaultTitle(match: FestGridMatch): boolean {
  return !match.title || match.title === S.fest.grid.matchDefault(String(match.code));
}

// slotTeamCell is a seat's team, the grid's clipped name (name-cell.ts),
// with its seed number before it when a seed seated it.
function slotTeamCell(label: string, seed?: string): HTMLElement {
  return nameCell(label, {tag: "div", className: "grid-slot-cell slot-source grid-slot-team", ...seededName(seed)});
}

// slotSeed is the seed number of the team sitting in a seed's slot, "" for any
// other slot and for one nobody sits in yet, whose label says the seed.
// The live seat says it once seated; a scheme's slot, where the page has one,
// says it for a team the stage seated by name.
function slotSeed(slot: FestGridSlot | undefined, live: FestGridLiveParticipant): string {
  if (live.seed) return String(live.seed);
  const seed = slot && typeof slot !== "string" ? slot.seed : undefined;
  if (!seed || !live.name || live.name === live.source) return "";
  return String(seed.number || seed.position || "");
}

function scheduleFestGridUpdate(grid: Grid): void {
  if (grid.frame) cancelAnimationFrame(grid.frame);
  grid.frame = requestAnimationFrame(() => {
    grid.frame = 0;
    layoutBlockColumns(grid);
  });
}

function slotLabel(slot: FestGridSlot, live: FestGridLiveParticipant = {}, letters: Map<string, string> | null = null): string {
  if (typeof slot === "string") return slot;
  if (live.name && live.name !== live.source) return live.name;
  if (slot.label) {
    const letter = slot.fromMatch ? letters?.get(String(slot.fromMatch.match || "")) : "";
    return letteredTitle(slot.label, letter || undefined);
  }
  if (slot.seed) {
    const number = slot.seed.number || slot.seed.position;
    if (slot.seed.basket) return S.fest.grid.slotBasket(String(slot.seed.basket), String(number));
    return number ? `seed-${number}` : "seed";
  }
  if (slot.fromMatch) {
    // A seat compiled without a label (the bronze Match of a scheme compiled
    // before it had one) still names its bout by letter where the grid knows it.
    const letter = letters?.get(String(slot.fromMatch.match || ""));
    if (letter) return S.structure.macro.seatFromBout(letteredTitle(S.structure.titles.bout("1"), letter), String(slot.fromMatch.place || ""));
    return `${slot.fromMatch.match}${slot.fromMatch.place}`;
  }
  if (slot.reseed) return reseedLabel(slot.reseed);
  if (slot.team) return slot.team.name || slot.team.label || slot.team.id || "";
  if (slot.placeholder) return slot.placeholder;
  return live.source || "";
}

function reseedLabel(reseed: { rank?: number | string }): string {
  const rank = Number(reseed.rank);
  return Number.isFinite(rank) && rank > 0
    ? S.fest.grid.slotReseedRanked(String(rank))
    : S.fest.grid.slotReseed();
}

function venueText(venue: FestGridVenue | Venue | null): string {
  const normalized = normalizeVenue(venue);
  if (!normalized) return "";
  return normalized.title
    ? S.fest.grid.venueTitled(String(normalized.number), normalized.title)
    : S.fest.grid.venue(String(normalized.number));
}

// boutVenueText is a bout's venue as its head names it: the first of the
// venues given that names one, "" when none does.
export function boutVenueText(...venues: FestGridVenue[]): string {
  return venueText(firstVenue(...venues));
}

function firstVenue(...venues: FestGridVenue[]): Venue | null {
  for (const venue of venues) {
    const normalized = normalizeVenue(venue);
    if (normalized) return normalized;
  }
  return null;
}

function stageClassSuffix(code: string): string {
  return String(code).replace(/[^a-z0-9_-]/gi, "-");
}

function scoreText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  return String(value).replace(/^-/, "−");
}

function placeText(value: number | null | undefined): string {
  return value != null && value > 0 ? String(value) : "";
}

function el<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className: string,
  text: string | null | undefined,
  attrs: Record<string, unknown> = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  node.textContent = text ?? null;
  Object.assign(node, attrs);
  return node;
}
