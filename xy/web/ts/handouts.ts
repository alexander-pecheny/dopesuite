// handouts.ts — "Handout generation" (chgksuite .hndt -> PDF): the port of
// `chgksuite handouts 4s2hndt` (hndt.ts) builds an editable .hndt source from
// the list's questions, merging each question's saved layout settings
// (handout_meta) with its live handout text. "Generate PDF" posts the
// source + referenced images to the server, which typesets and streams an
// ephemeral PDF. On close the per-question settings (everything but the handout
// text) are persisted back. The .hndt is edited either as it is or through
// the fields view, a form over the same text (hndt.ts parseHndtForm/composeHndtForm).

import S from "./i18nstrings.js";
import { xyApp, DECIMAL_RADIX } from "./app.js";
import { xyCrypto } from "./crypto.js";
import { xySync } from "./sync.js";
import { chgk4s } from "./chgk/chgk.js";
import { xyHndt } from "./hndt.js";
import { carriesHandouts, KIND } from "./chgk/cardkind.js";
import { xyListExport } from "./listexport.js";
import { xyHandoutSession } from "./handoutsession.js";
import { namedUrl, revokeNamedUrl } from "./namedurl.js";
import { modal } from "./modal.js";
import { createHandoutPage } from "./handoutpage.js";
import { icon } from "./icons_gen.js";
import { anchorPopup } from "./popup.js";
import { xyRank } from "./rank.js";
import type { Attachments } from "./attachments.js";
import type { HndtFormBlock } from "./hndt.js";
import type { Board, ListPanel, ListScope } from "./panels.js";
import type { BoardCard } from "./unlock.js";
import type { OpBody } from "./store.js";
import { translit } from "./translit.js";

// Quiet time after the last keystroke before the preview is rebuilt.
const PREVIEW_DEBOUNCE_MS = 300;
// A PDF that takes longer than this to build shows the busy state.
const BUSY_DELAY_MS = 200;

const { el, byId, errMsg, downloadBlob, onCmdEnter } = xyApp;

export function createHandoutsPanel(board: Board, attachments: Pick<Attachments, "appendImages" | "cardAttachments">): ListPanel {
  const handoutsModal = modal("handouts");
  // page is the tour's handout page setup (handoutpage.ts), sent with every render.
  let handoutsCtx: { cards: BoardCard[]; numbers: Array<string | null>; title: string; listId: number; scope: ListScope; page: string } | null = null;
  const handoutPage = createHandoutPage(board);
  let handoutsPdfUrl: string | null = null;
  let handoutsDlUrl: string | null = null;

  function openHandouts(scope: ListScope): void {
    // Grouped lists generate one set of handouts for the whole list_of_lists, with
    // question numbers continuous across the group (numberQuestionCards over the
    // concatenated cards), matching the board + docx export.
    const cards = scope.cards;
    const { numbers, source } = xyListExport.hndtOf(cards);
    handoutsCtx = { cards, numbers, title: scope.title, listId: scope.lists[0].id, scope, page: scope.handoutPage };
    byId<HTMLTextAreaElement>("handoutsSource").value = source;
    clearHandoutsPdf();
    handoutsModal.open({ onClose: hideHandouts });
    // After the modal is shown: the form measures its text boxes as it draws.
    setView("fields");
    // Pre-stage the referenced images now (in the background) so the first PDF /
    // split_fit generation doesn't pay the gather+upload, and start heartbeating.
    handoutSession.ensure(source).catch(() => {});
    handoutSession.startHeartbeat();
    void refreshPreview();
  }

  // ---- the fields view: the .hndt as a form ----
  // The textarea stays the one document: every edit in the form is composed
  // straight back into it, and switching to the fields re-reads it, so an edit made
  // in the text shows up in the form and nothing is kept on the side.
  const sourceEl = byId<HTMLTextAreaElement>("handoutsSource");
  const fieldsEl = byId("handoutsFields");
  const VIEWS = { fields: byId("handoutsTabFields"), text: byId("handoutsTabText") };
  type View = keyof typeof VIEWS;

  function setView(view: View): void {
    for (const v of Object.keys(VIEWS) as View[]) VIEWS[v].classList.toggle("active", v === view);
    fieldsEl.hidden = view !== "fields";
    sourceEl.hidden = view !== "text";
    if (view === "fields") renderFields();
  }

  function renderFields(): void {
    const blocks = xyHndt.parseHndtForm(sourceEl.value);
    const write = (): void => { sourceEl.value = xyHndt.composeHndtForm(blocks); schedulePreview(); };
    const shown = blocks.filter((b) => !b.blank && !b.preamble);
    if (!shown.length) {
      fieldsEl.replaceChildren(el("p", { class: "hint", text: S.board.handouts.fieldsEmpty() }));
      return;
    }
    const head = preambleHead(blocks, write);
    fieldsEl.replaceChildren(el("div", { class: "u-col u-gap-md" }, head, ...shown.map((b) => handoutBox(b, write))));
  }

  // preambleHead is the top of the fields view: the preamble's own rows with a
  // remove button, or a button that adds one.
  function preambleHead(blocks: HndtFormBlock[], write: () => void): HTMLElement {
    const preamble = blocks.find((b) => b.preamble);
    if (preamble) {
      const rm = el("button", { class: "fld-rm", type: "button", text: "×", title: S.board.handouts.preambleRemove() });
      rm.addEventListener("click", () => { blocks.splice(blocks.indexOf(preamble), 1); write(); renderFields(); });
      const extras = extrasOf(preamble, write);
      return el("div", { class: "hndt-block u-col u-gap-sm" },
        el("div", { class: "u-row u-gap-sm u-align-center u-justify-between" },
          el("span", { class: "section-label", text: S.board.handouts.preambleTitle() }),
          el("div", { class: "u-row u-gap-sm u-align-center" }, extras.more, rm)),
        extras.rows);
    }
    const add = el("button", { class: "btn btn-ghost btn-small", type: "button", title: S.board.handouts.preambleAddTitle(), text: S.board.handouts.preambleAdd() });
    add.addEventListener("click", () => {
      blocks.unshift({ head: [], preamble: true, kind: "text", text: "", image: "", blank: false });
      write();
      renderFields();
    });
    return add;
  }

  // number builds one labelled number field over a setting; empty removes it.
  // The browser's spinner is swapped for two chevrons that fill the right end
  // of the field, which are bigger to hit and follow the theme.
  function number(b: HndtFormBlock, key: string, label: string, write: () => void, title?: string, wide = false): HTMLElement {
    const input = el("input", { class: "hndt-num-input", type: "number", min: "1", inputmode: "numeric" }) as HTMLInputElement;
    input.value = xyHndt.hndtGet(b, key) ?? "";
    input.addEventListener("input", () => { xyHndt.hndtSet(b, key, input.value.trim() || null); write(); });
    const step = (by: number): void => {
      input.value = String(Math.max(1, (parseInt(input.value, DECIMAL_RADIX) || 0) + by));
      input.dispatchEvent(new Event("input"));
    };
    const btn = (glyph: "chevron-up" | "chevron-down", aria: string, by: number): HTMLElement => {
      // Out of the tab order: the arrow keys already step a focused field.
      const node = el("button", { class: "hndt-num-step", type: "button", tabindex: "-1", "aria-label": aria }, icon(glyph));
      node.addEventListener("click", () => step(by));
      return node;
    };
    const field = el("span", { class: wide ? "hndt-num hndt-num-wide" : "hndt-num" }, input,
      el("span", { class: "hndt-num-steps" }, btn("chevron-up", S.board.handouts.stepUp(), 1), btn("chevron-down", S.board.handouts.stepDown(), -1)));
    return el("label", { class: "u-row u-gap-xs u-align-center", title: title || "" }, el("span", { class: "fld-label", text: label }), field);
  }

  // seg builds a two-way switch; `on` says which side is lit.
  function seg(labels: [string, string], on: () => 0 | 1, pick: (i: 0 | 1) => void): HTMLElement {
    const btns = labels.map((text) => el("button", { class: "seg-btn", type: "button", text }) as HTMLButtonElement);
    const sync = (): void => btns.forEach((btn, i) => btn.classList.toggle("active", i === on()));
    btns.forEach((btn, i) => btn.addEventListener("click", () => { pick(i as 0 | 1); sync(); }));
    sync();
    return el("div", { class: "seg" }, ...btns);
  }

  function fitArea(ta: HTMLTextAreaElement): void {
    ta.style.height = "";
    if (ta.scrollHeight > ta.clientHeight) ta.style.height = `${ta.scrollHeight + ta.offsetHeight - ta.clientHeight}px`;
  }
  // The monospace face is fetched the first time a box uses it, after the
  // boxes were measured in the fallback, so they are measured again then.
  document.fonts?.addEventListener("loadingdone", () => {
    for (const ta of fieldsEl.querySelectorAll("textarea")) fitArea(ta);
  });

  // cardFor is the card a block's for_question points at, for its pictures.
  function cardFor(b: HndtFormBlock): BoardCard | null {
    if (!handoutsCtx) return null;
    const i = handoutsCtx.numbers.findIndex((n) => n != null && n === xyHndt.hndtGet(b, "for_question"));
    return i >= 0 ? handoutsCtx.cards[i] : null;
  }

  // The settings the form has no control of its own for, offered by the block's
  // ⋯ button. A value is typed as it goes into the .hndt; `options` makes it a pick.
  const EXTRAS: Array<{ key: string; label: () => string; options?: Array<[string, () => string]> }> = [
    { key: "question_label", label: S.board.handouts.extraQuestionLabel, options: [["inside", S.board.handouts.labelInside], ["above", S.board.handouts.labelAbove]] },
    { key: "cut_note", label: S.board.handouts.extraCutNote },
    { key: "font_size", label: S.board.handouts.extraFontSize },
    { key: "font_family", label: S.board.handouts.extraFontFamily },
    { key: "resize_image", label: S.board.handouts.extraResizeImage },
    { key: "rotate", label: S.board.handouts.extraRotate, options: [["r", S.board.handouts.rotateRight], ["l", S.board.handouts.rotateLeft]] },
    { key: "max_width", label: S.board.handouts.extraMaxWidth },
    { key: "handouts_per_team", label: S.board.handouts.extraPerTeam },
    { key: "grouping", label: S.board.handouts.extraGrouping, options: [["horizontal", S.board.handouts.groupingHorizontal], ["vertical", S.board.handouts.groupingVertical]] },
    { key: "color", label: S.board.handouts.extraColor, options: [["1", S.board.handouts.colorYes], ["0", S.board.handouts.colorNo]] },
    { key: "tikz_mm", label: S.board.handouts.extraPadding },
    { key: "hspace", label: S.board.handouts.extraHspace },
    { key: "vspace", label: S.board.handouts.extraVspace },
  ];

  function extrasOf(b: HndtFormBlock, write: () => void): { rows: HTMLElement; more: HTMLElement } {
    const rows = el("div", { class: "hndt-extras" });
    const added = new Set<string>();
    const draw = (focus?: string): void => {
      rows.replaceChildren(...EXTRAS.filter((x) => added.has(x.key) || xyHndt.hndtGet(b, x.key) !== null).map((x) => {
        const val = xyHndt.hndtGet(b, x.key) ?? "";
        let control: HTMLInputElement | HTMLSelectElement;
        if (x.options) {
          control = el("select", { class: "input hndt-extra-input" }, ...x.options.map(([v, text]) => el("option", { value: v, text: text() }))) as HTMLSelectElement;
          control.value = val || x.options[0][0];
          if (!val) xyHndt.hndtSet(b, x.key, control.value);
        } else {
          control = el("input", { class: "input hndt-extra-input", type: "text", value: val }) as HTMLInputElement;
        }
        control.addEventListener(x.options ? "change" : "input", () => { xyHndt.hndtSet(b, x.key, control.value.trim() || null); write(); });
        const rm = el("button", { class: "fld-rm", type: "button", text: "×", title: S.board.handouts.extraRemove() });
        rm.addEventListener("click", () => { added.delete(x.key); xyHndt.hndtSet(b, x.key, null); write(); draw(); });
        if (x.key === focus) requestAnimationFrame(() => control.focus());
        return [el("label", { class: "fld-label", text: x.label() }), control, rm];
      }).flat());
    };
    const more = el("button", { class: "btn btn-ghost btn-small", type: "button", title: S.board.handouts.moreTitle(), "aria-label": S.board.handouts.moreTitle() }, icon("ellipsis"));
    let popup: { close(): void } | null = null;
    more.addEventListener("click", () => {
      if (popup) { popup.close(); return; }
      const menu = el("div", { class: "menu-dropdown menu-fixed", role: "menu" });
      for (const x of EXTRAS) {
        if (added.has(x.key) || xyHndt.hndtGet(b, x.key) !== null) continue;
        menu.append(el("button", {
          class: "menu-item", type: "button", role: "menuitem", text: x.label(),
          onclick: () => { popup?.close(); added.add(x.key); draw(x.key); if (x.options) write(); },
        }));
      }
      if (!menu.childElementCount) return;
      popup = anchorPopup(menu, more, { anchor: more, onClose: () => { popup = null; } });
    });
    draw();
    return { rows, more };
  }

  function handoutBox(b: HndtFormBlock, write: () => void): HTMLElement {
    const extras = extrasOf(b, write);
    // One line on a desktop pane. Two groups, so a phone breaks the line
    // between them and not inside either.
    const settings = el("div", { class: "u-row u-gap-sm u-align-center u-wrap" },
      el("div", { class: "u-row u-gap-sm u-align-center" },
        // A pack runs past a hundred questions; the count of columns never does.
        number(b, "for_question", S.board.handouts.fieldQuestion(), write, undefined, true)),
      el("div", { class: "u-row u-gap-sm u-align-center" },
        number(b, "columns", S.board.handouts.fieldColumns(), write),
        number(b, "rows", S.board.handouts.fieldRows(), write, S.board.handouts.fieldRowsTitle())));

    const ta = el("textarea", { class: "card-desc", spellcheck: "false", rows: "3" }) as HTMLTextAreaElement;
    ta.value = b.text;
    // It grows with the handout, like the card editor's fields, instead of
    // scrolling inside a box of its own.
    ta.style.overflowY = "hidden";
    ta.addEventListener("input", () => { b.text = ta.value; write(); fitArea(ta); });
    requestAnimationFrame(() => fitArea(ta));
    // The picker offers the pictures attached to the question the block is for,
    // and keeps the one it names even when that is attached elsewhere.
    const sel = el("select", { class: "input", "aria-label": S.board.handouts.fieldImageLabel() }) as HTMLSelectElement;
    const options = (names: string[]): void => {
      const all = !b.image || names.includes(b.image) ? names : [b.image, ...names];
      sel.replaceChildren(...all.map((n) => el("option", { value: n, text: n })));
      sel.value = b.image;
    };
    const loadOptions = async (): Promise<void> => {
      const card = cardFor(b);
      const atts = card ? await attachments.cardAttachments(card.id) : [];
      options(atts.filter((a) => a.mime.startsWith("image/")).map((a) => a.name));
    };
    options([]);
    void loadOptions();
    sel.addEventListener("focus", () => { void loadOptions(); });
    sel.addEventListener("change", () => { b.image = sel.value; write(); });
    const syncKind = (): void => { ta.hidden = b.kind !== "text"; sel.hidden = b.kind !== "image"; };
    const switches = el("div", { class: "u-row u-gap-sm u-align-center u-wrap" },
      seg([S.card.handout.modeText(), S.card.handout.modeImage()], () => (b.kind === "image" ? 1 : 0), (i) => {
        b.kind = i ? "image" : "text";
        if (b.kind === "image" && !b.image && sel.value) b.image = sel.value;
        syncKind(); write();
      }),
      seg([S.board.handouts.alignCenter(), S.board.handouts.alignLeft()], () => (Number(xyHndt.hndtGet(b, "no_center")) ? 1 : 0), (i) => {
        xyHndt.hndtSet(b, "no_center", i ? "1" : null); write();
      }),
      extras.more);
    syncKind();
    return el("div", { class: "hndt-block u-col u-gap-sm" }, settings, switches, extras.rows, ta, sel);
  }

  VIEWS.fields.addEventListener("click", () => setView("fields"));
  VIEWS.text.addEventListener("click", () => setView("text"));

  // WebKit won't render a PDF inside an <iframe> in a standalone web app (macOS
  // Dock app / iOS home-screen PWA — the preview pane comes up blank), and on
  // iOS even the in-browser iframe shows at most a flat first page. No Safari
  // setting changes this, so those contexts get the pages typeset as SVGs.
  function pdfInlinePreviewBroken(): boolean {
    const ua = navigator.userAgent;
    const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const webkitOnly = /AppleWebKit/.test(ua) && !/Chrome|CriOS|EdgiOS|FxiOS|Android/.test(ua);
    const standalone = (navigator as { standalone?: boolean }).standalone === true || (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches);
    return ios || (webkitOnly && standalone);
  }

  async function svgPreviewNode(source: string): Promise<HTMLElement> {
    const fd = await handoutsBody(source);
    fd.append("format", "svg");
    const res = await fetch("/api/handouts/pdf", { method: "POST", credentials: "same-origin", body: fd });
    if (!res.ok) throw new Error((await res.text()).trim() || `HTTP ${res.status}`);
    const { pages } = await res.json() as { pages: string[] };
    return el("div", { class: "handouts-pdf-pages" }, ...pages.map((svg) =>
      el("img", { class: "handouts-pdf-page", alt: "", src: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg) })));
  }

  function clearHandoutsPdf(): void {
    const pane = byId("handoutsPdf");
    pane.replaceChildren();
    const dl = byId<HTMLAnchorElement>("handoutsDownload");
    dl.hidden = true;
    if (handoutsPdfUrl) { revokeNamedUrl(handoutsPdfUrl); handoutsPdfUrl = null; }
    if (handoutsDlUrl) { URL.revokeObjectURL(handoutsDlUrl); handoutsDlUrl = null; }
  }

  // handoutFileBase names a generated handout after the board and the list it came
  // from — "My_board_Tour_1_handouts" — rather than after nothing in particular
  // (issue #43). Only path separators and whitespace are folded away here; every
  // file it names spells its Cyrillic in Latin letters (translit.ts).
  function handoutFileBase(): string {
    const clean = (s: string): string => s.trim().replace(/[\\/\s]+/g, "_");
    return [clean(board.state.name), clean(handoutsCtx?.title || ""), "handouts"].filter(Boolean).join("_");
  }

  // persistHandoutMeta writes the edited per-question settings back onto the cards
  // (everything in each .hndt block except the live handout text/image), so the
  // layout is restored next time the modal opens.
  async function persistHandoutMeta(): Promise<void> {
    if (!handoutsCtx) return;
    const source = byId<HTMLTextAreaElement>("handoutsSource").value;
    const byNumber = xyHndt.parseHndtMetaByQuestion(source);
    const { cards, numbers } = handoutsCtx;
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (!carriesHandouts(c.kind)) continue;
      const num = numbers[i];
      if (num == null || !(String(num) in byNumber)) continue;
      const meta = byNumber[String(num)] || null;
      const norm = meta && meta.trim() ? meta : null;
      if (norm === (c.handoutMeta || null)) continue;
      try {
        const body: OpBody = { handout_meta: norm ? await xyCrypto.encField(board.dk(), norm) : "" };
        await board.verbs.patch("patchCard", `/api/cards/${c.id}`, body);
        c.handoutMeta = norm;
      } catch (_) { /* best-effort: keep editing even if a write fails */ }
    }
  }

  // persistPreamble keeps the tour's preamble card in step with the document's
  // ///preamble block: made on top of the first list when one appears, rewritten
  // when it changes, deleted when it goes. A bare marker is no preamble.
  async function persistPreamble(): Promise<void> {
    if (!handoutsCtx) return;
    const block = xyHndt.preambleOf(byId<HTMLTextAreaElement>("handoutsSource").value);
    const text = block && block !== xyHndt.PREAMBLE_MARKER ? block : null;
    const card = handoutsCtx.cards.find((c) => c.kind === KIND.handoutsPreamble);
    try {
      if (card && !text) {
        await board.verbs.del("deleteCard", `/api/cards/${card.id}`);
        board.state.cards.splice(board.state.cards.indexOf(card), 1);
      } else if (card && text && text !== card.desc.trim()) {
        await board.verbs.patch("patchCard", `/api/cards/${card.id}`, { description: await xyCrypto.encField(board.dk(), text) });
        card.desc = text;
      } else if (!card && text) {
        const listId = handoutsCtx.listId;
        const first = board.cardsOf(listId)[0];
        const rank = xyRank.keyBetween(null, first ? first.rank : null);
        const kind = KIND.handoutsPreamble;
        const res = await board.verbs.create("createCard", `/api/lists/${listId}/cards`, { description: await xyCrypto.encField(board.dk(), text), rank, kind });
        board.state.cards.push({ id: res.id as number, listId, kind, rank, desc: text, handoutMeta: null, alias: null, createdAt: new Date().toISOString() });
      } else return;
      board.render();
    } catch (_) { /* best-effort, like the per-question settings */ }
  }

  async function hideHandouts(): Promise<void> {
    if (previewTimer) clearTimeout(previewTimer);
    void handoutSession.close(); // stop heartbeat + delete the staged images server-side
    await persistHandoutMeta();
    await persistPreamble();
    clearHandoutsPdf();
    handoutsCtx = null;
  }

  // The preview follows the text: 300ms after the last edit it is typeset
  // again, and an edit made while a render runs queues exactly one more.
  let previewTimer: ReturnType<typeof setTimeout> | null = null;
  let rendering = false;
  let renderAgain = false;

  function schedulePreview(): void {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(() => { void refreshPreview(); }, PREVIEW_DEBOUNCE_MS);
  }

  async function refreshPreview(): Promise<void> {
    if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
    if (rendering) { renderAgain = true; return; }
    rendering = true;
    // A render that is quick shows no spinner. One that waits on big images or
    // a long typeset marks the pane busy, so the old preview does not look final.
    const busy = setTimeout(() => byId("handoutsPdf").setAttribute("aria-busy", "true"), BUSY_DELAY_MS);
    try { await generateHandoutsPdf(); } finally { rendering = false; }
    if (renderAgain) { renderAgain = false; clearTimeout(busy); void refreshPreview(); return; }
    clearTimeout(busy);
    byId("handoutsPdf").removeAttribute("aria-busy");
  }

  async function generateHandoutsPdf(): Promise<void> {
    if (!handoutsCtx) return;
    if (!xySync.requireOnline(S.board.handouts.pdfOffline(), byId("handoutsMessage"))) return;
    const source = byId<HTMLTextAreaElement>("handoutsSource").value;
    const msg = byId("handoutsMessage");
    if (!source.trim()) { clearHandoutsPdf(); msg.textContent = S.board.handouts.sourceEmpty(); return; }
    try {
      const fd = await handoutsBody(source);
      const [res, pagesNode] = await Promise.all([
        fetch("/api/handouts/pdf", { method: "POST", credentials: "same-origin", body: fd }),
        pdfInlinePreviewBroken() ? svgPreviewNode(source) : null,
      ]);
      if (!res.ok) throw new Error((await res.text()).trim() || `HTTP ${res.status}`);
      const name = translit(handoutFileBase() + ".pdf");
      const blob = await res.blob();
      if (!handoutsCtx) return; // closed while it rendered
      await showHandoutsPdf(blob, name, pagesNode);
      msg.textContent = "";
    } catch (err) {
      msg.textContent = S.board.handouts.generateFailed(errMsg(err));
    }
  }

  // showHandoutsPdf puts a fresh PDF in the preview pane and behind the
  // download button. pagesNode, when set, replaces the inline viewer.
  async function showHandoutsPdf(blob: Blob, name: string, pagesNode: HTMLElement | null): Promise<void> {
    clearHandoutsPdf();
    handoutsPdfUrl = await namedUrl(blob, name);
    byId("handoutsPdf").replaceChildren(pagesNode || el("iframe", { class: "handouts-pdf-frame", src: handoutsPdfUrl, title: "PDF" }));
    // Only the preview needs /dl/ (the viewer's Save name); Chromium re-issues a
    // download outside the worker, where that path 404s — so the button gets a blob.
    handoutsDlUrl = URL.createObjectURL(blob);
    const dl = byId<HTMLAnchorElement>("handoutsDownload");
    dl.href = handoutsDlUrl;
    dl.setAttribute("download", name);
    dl.hidden = false;
  }

  // ---- handout image staging (server-side cache) ----
  // Opening the modal uploads the referenced images to the server once; every PDF
  // / split_fit generation then just references the session id, so the images
  // aren't re-decrypted + re-uploaded each time (which dominated the latency). A 5s
  // heartbeat keeps the session alive; the server reaps it after ~1 min of silence
  // (tab closed / backgrounded), and we re-stage on demand if it lapsed.
  function wantedImages(source: string): Set<string> {
    const wanted = new Set<string>();
    for (const m of source.matchAll(/^\s*image:\s*(.+?)\s*$/gm)) wanted.add(m[1]);
    for (const n of chgk4s.imgRefs(source)) wanted.add(n);
    return wanted;
  }

  // stageImages gathers + decrypts the referenced images and uploads them to a new
  // server session, returning { session, names } (null when there are none / on
  // error). The session lifecycle around it lives in handoutSession.
  async function stageImages(source: string): Promise<{ session: string; names: Set<string> } | null> {
    if (!handoutsCtx) return null;
    const wanted = wantedImages(source);
    if (!wanted.size) return null;
    const fd = new FormData();
    const found = await attachments.appendImages(fd, handoutsCtx.cards, wanted);
    try {
      const res = await fetch("/api/handouts/stage", { method: "POST", credentials: "same-origin", body: fd });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { session } = (await res.json()) as { session: string };
      return { session, names: found };
    } catch (_) { return null; }
  }

  async function heartbeatPing(sessionId: string): Promise<boolean> {
    try {
      const fd = new FormData();
      fd.append("session", sessionId);
      const res = await fetch("/api/handouts/heartbeat", { method: "POST", credentials: "same-origin", body: fd });
      return res.ok;
    } catch (_) { return false; }
  }

  async function unstageSession(sessionId: string): Promise<void> {
    try { await fetch(`/api/handouts/stage?session=${encodeURIComponent(sessionId)}`, { method: "DELETE", credentials: "same-origin" }); } catch (_) {}
  }

  // handoutSession owns the stage-once/heartbeat/reap/cleanup lifecycle (see
  // handoutsession.ts); the callbacks above are the board-specific network ops.
  const handoutSession = xyHandoutSession.create({
    wantedNames: wantedImages,
    stage: stageImages,
    heartbeat: heartbeatPing,
    unstage: unstageSession,
  });

  // handoutsBody builds the generate request body: the source + (when there are
  // images) the staged session id, so images aren't re-sent each generate.
  async function handoutsBody(source: string): Promise<FormData> {
    const fd = new FormData();
    fd.append("source", source);
    fd.append("filename", handoutsCtx?.title || "handouts");
    if (handoutsCtx?.page) fd.append("page", handoutsCtx.page);
    const sid = await handoutSession.ensure(source);
    if (sid) fd.append("session", sid);
    return fd;
  }

  // Revive the staged session when the user returns to a backgrounded tab (its
  // heartbeats may have lapsed and the server reaped it).
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible" || !handoutsModal.isOpen || !handoutsCtx) return;
    if (!(await handoutSession.beat())) handoutSession.ensure(byId<HTMLTextAreaElement>("handoutsSource").value).catch(() => {});
  });


  // generateSplitFitZip runs chgksuite's split_fit on the current .hndt (pages each
  // handout to fit, one fitted PDF per question + an all-questions PDF) and hands
  // the user a zip of all the PDFs. Online-only (shells out server-side).
  async function generateSplitFitZip(): Promise<void> {
    if (!handoutsCtx) return;
    const msg = byId("handoutsMessage");
    if (!xySync.requireOnline(S.board.handouts.splitfitOffline(), msg)) return;
    const source = byId<HTMLTextAreaElement>("handoutsSource").value;
    if (!source.trim()) { msg.textContent = S.board.handouts.sourceEmpty(); return; }
    const btn = byId<HTMLButtonElement>("handoutsSplitFit");
    btn.disabled = true;
    msg.textContent = S.board.handouts.splitfitting();
    try {
      const fd = await handoutsBody(source);
      const res = await fetch("/api/handouts/split_fit", { method: "POST", credentials: "same-origin", body: fd });
      if (!res.ok) throw new Error((await res.text()).trim() || `HTTP ${res.status}`);
      downloadBlob(await res.blob(), handoutFileBase() + ".zip");
      msg.textContent = S.board.handouts.splitfitDone();
    } catch (err) {
      msg.textContent = S.board.handouts.splitfitFailed(errMsg(err));
    } finally {
      btn.disabled = false;
    }
  }

  // generatePack is split_fit followed by chgksuite's pack: each handout as many
  // times as the teams need, one PDF for the colour printer and one for the
  // other (a zip when there are both).
  let lastTeams = "";
  async function generatePack(): Promise<void> {
    if (!handoutsCtx) return;
    const msg = byId("handoutsMessage");
    if (!xySync.requireOnline(S.board.handouts.splitfitOffline(), msg)) return;
    const source = byId<HTMLTextAreaElement>("handoutsSource").value;
    if (!source.trim()) { msg.textContent = S.board.handouts.sourceEmpty(); return; }
    const teams = (prompt(S.board.handouts.packTeams(), lastTeams) || "").trim();
    if (!teams) return;
    lastTeams = teams;
    const btn = byId<HTMLButtonElement>("handoutsPack");
    btn.disabled = true;
    msg.textContent = S.board.handouts.packing();
    try {
      const fd = await handoutsBody(source);
      fd.append("teams", teams);
      const res = await fetch("/api/handouts/pack", { method: "POST", credentials: "same-origin", body: fd });
      if (!res.ok) throw new Error((await res.text()).trim() || `HTTP ${res.status}`);
      const zipped = (res.headers.get("Content-Type") || "").includes("zip");
      downloadBlob(await res.blob(), handoutFileBase() + (zipped ? "_print.zip" : "_print.pdf"));
      msg.textContent = S.board.handouts.packDone();
    } catch (err) {
      msg.textContent = S.board.handouts.packFailed(errMsg(err));
    } finally {
      btn.disabled = false;
    }
  }

  sourceEl.addEventListener("input", schedulePreview);
  // Cmd/Ctrl-Enter skips the wait.
  onCmdEnter(sourceEl, () => { void refreshPreview(); });
  onCmdEnter(fieldsEl, () => { void refreshPreview(); });
  byId("handoutsSplitFit").addEventListener("click", () => { void generateSplitFitZip(); });
  byId("handoutsPack").addEventListener("click", () => { void generatePack(); });
  byId("handoutsPage").addEventListener("click", () => {
    const ctx = handoutsCtx;
    if (ctx) handoutPage.open(ctx.scope, (json) => { ctx.page = json; void refreshPreview(); });
  });


  return {
    id: "handouts", menu: "list", icon: "file-text",
    label: (scope) => scope.grouped ? S.board.handouts.menuGroup() : S.board.handouts.title(),
    // Handouts are the exception, not the rule: a tour without one has nothing
    // for this panel to open, and the row would only say so after the click.
    // Only a ChGK tour has them: the generator keys a question's settings by
    // its number, every SI theme has a № 10, and a brain game counts anew in
    // every battle. The inline «[handout: …]» still reaches the .docx and the
    // .pdf; it is the PDF generation that is not modelled at this grain yet.
    offered: (scope) => scope.game === "chgk" && xyListExport.hndtOf(scope.cards).source.trim() !== "",
    open: openHandouts,
  };
}
