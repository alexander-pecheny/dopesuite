// The behaviour qy's server-rendered pages share, driven by data attributes so
// the CSP needs no inline script:
//   - [data-confirm] on a form: ask before it is submitted.
//   - [data-attach] on a form: a save of another form while this one holds a
//     picked file that was never sent offers to attach it first.
//   - [data-autosave] on a form: post it whenever a control changes, without
//     leaving the page. The jury's likes and marks are saved this way, so a
//     long portion is never lost to a closed tab. The submit button is for a
//     browser without this script: here it shows only after a failed save.
//   - [data-none-liked] in such a form: the "liked nothing" toggle, hidden
//     while any like in its form is on.
//   - #toggle-all-details, the archive's button that opens every answer on a
//     results page. The old site wired it with an inline script, which the CMS
//     strips.
//   - leaving a page with an unsaved form asks first (unsaved.ts).
//   - [data-question]: a question card, drawn by chgksuite's renderer
//     (questions.ts).
//   - [data-fold]: a long block cut short under a fade until clicked
//     (fold.ts); after the cards, which it measures.
import S from "./i18nstrings.js";
import { formBody, progressText, statusText } from "./forms-model.js";

document.addEventListener("submit", (event) => {
  const form = event.target;
  const message = form instanceof HTMLElement ? form.getAttribute("data-confirm") : null;
  if (message && !window.confirm(message)) event.preventDefault();
});

// The forms submitted again once their picked file is attached; the check
// lets them through.
const attached = new WeakSet<HTMLFormElement>();

function pickedFile(except: HTMLFormElement): HTMLInputElement | undefined {
  return [...document.querySelectorAll<HTMLInputElement>("form[data-attach] input[type=file]")]
    .find((input) => input.form && input.form !== except && input.files?.length);
}

async function attachThenSubmit(input: HTMLInputElement, form: HTMLFormElement, submitter: HTMLElement | null): Promise<void> {
  const files = input.form as HTMLFormElement;
  try {
    const res = await fetch(files.action, { method: "POST", credentials: "same-origin", body: new FormData(files) });
    if (!res.ok) throw new Error(String(res.status));
  } catch {
    window.alert(S.forms.attachFailed());
    return;
  }
  input.value = "";
  attached.add(form);
  form.requestSubmit(submitter);
}

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (event.defaultPrevented || !(form instanceof HTMLFormElement) || attached.delete(form)) return;
  const input = pickedFile(form);
  if (!input) return;
  event.preventDefault();
  if (window.confirm(S.forms.unattachedFile(input.files![0].name))) void attachThenSubmit(input, form, event.submitter);
});

function showSubmit(form: HTMLFormElement, on: boolean): void {
  for (const b of form.querySelectorAll<HTMLButtonElement>("button[type=submit]")) b.hidden = !on;
}

function syncNoneLiked(form: HTMLFormElement): void {
  const toggle = form.querySelector<HTMLElement>("[data-none-liked]");
  if (!toggle) return;
  const anyLiked = form.querySelector("input[name=like]:checked") !== null;
  toggle.hidden = anyLiked;
  const box = toggle.querySelector("input");
  if (anyLiked && box) box.checked = false;
}

// The last save each form sent: an earlier one that answers after it must
// not overwrite what the page says.
const latest = new WeakMap<HTMLFormElement, number>();

async function save(form: HTMLFormElement): Promise<void> {
  const seq = (latest.get(form) ?? 0) + 1;
  latest.set(form, seq);
  const status = form.querySelector("[data-autosave-status]");
  if (status) status.textContent = S.forms.saving();
  let text: string;
  let ok = false;
  try {
    const res = await fetch(form.action, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      credentials: "same-origin",
      body: formBody(new FormData(form).entries()),
    });
    ok = res.ok;
    const body = await res.text();
    if (latest.get(form) !== seq) return;
    text = statusText(res.ok, body, S.forms.failed());
    const progress = ok ? progressText(body) : undefined;
    const counter = document.querySelector("[data-progress]");
    if (progress && counter) counter.textContent = progress;
  } catch {
    text = S.forms.failed();
  }
  if (status) status.textContent = text;
  showSubmit(form, !ok);
}

for (const form of document.querySelectorAll<HTMLFormElement>("form[data-autosave]")) showSubmit(form, false);

document.addEventListener("change", (event) => {
  const el = event.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return;
  const form = el.form;
  if (!form || !form.hasAttribute("data-autosave")) return;
  syncNoneLiked(form);
  void save(form);
});

// The button that opens every answer at once and closes them again: on the
// archive's results pages (#toggle-all-details, written into the page) and
// over the question cards of the jury's and the admins' pages
// (data-toggle-answers, hidden until here). Where the cards mark their
// answers (data-part=answer), only those open, not an admin's editor; an
// archive page marks none, and every disclosure on it is an answer. The
// label follows the answers as they are opened one by one too.
function answers(): HTMLDetailsElement[] {
  const marked = [...document.querySelectorAll<HTMLDetailsElement>("details[data-part=answer]")];
  return marked.length > 0 ? marked : [...document.querySelectorAll<HTMLDetailsElement>("details")];
}

const answerToggles = [...document.querySelectorAll<HTMLElement>("#toggle-all-details, [data-toggle-answers]")];

function syncAnswerToggles(): void {
  const all = answers();
  const open = all.length > 0 && all.every((d) => d.open);
  for (const t of answerToggles) t.textContent = open ? S.forms.hideAnswers() : S.forms.showAnswers();
}

for (const toggle of answerToggles) {
  toggle.classList.add("btn");
  toggle.hidden = false;
  toggle.addEventListener("click", () => {
    const all = answers();
    const open = all.some((d) => !d.open);
    for (const d of all) d.open = open;
    syncAnswerToggles();
  });
}
if (answerToggles.length > 0) document.addEventListener("toggle", syncAnswerToggles, true);
import "./nominate.js";
import "./questions.js";
import "./fold.js";
import "./unsaved.js";
