// The questions a renumbering asks (ADR-0038, roster/results.go). A write
// that changes the numbers of Games following this one is refused with 409
// and their titles (followersChoice) until the host says whether they keep
// their numbers; one that changes numbers a Game holds results for, with
// the other Games' titles (resultsChoice), until the host says whether the
// results stay with the numbers typed from the blanks or go with the teams.
// The page asks here and sends the write again with the answer.

import S from "./i18nstrings.js";

// The status a renumbering is refused with while it needs an answer.
const ASKS = 409;

// Asked is a refusal that asks: the followers whose numbers change, or the
// other Games whose results move.
export interface Asked {
  followers?: string[];
  results?: string[];
}

// askedOf reads a refusal that asks, or null for any other answer.
export function askedOf(status: number, text: string): Asked | null {
  if (status !== ASKS) return null;
  try {
    const body = JSON.parse(text) as {followersChoice?: unknown; resultsChoice?: unknown};
    if (Array.isArray(body.followersChoice)) return {followers: body.followersChoice.map(String)};
    if (Array.isArray(body.resultsChoice)) return {results: body.resultsChoice.map(String)};
  } catch {
    return null;
  }
  return null;
}

interface Option {
  text: string;
  param: string | null;
}

// choose shows a question with its options as full-width buttons, one under
// another, the first the suggested one; it answers the option's parameter,
// null for a cancel.
function choose(title: string, note: string, options: Option[]): Promise<string | null> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "modal-dialog";
    const body = document.createElement("div");
    body.className = "u-col u-gap-md";
    const head = document.createElement("h2");
    head.textContent = title;
    body.appendChild(head);
    if (note) {
      const line = document.createElement("p");
      line.textContent = note;
      body.appendChild(line);
    }
    const actions = document.createElement("div");
    actions.className = "u-col u-gap-sm";
    let answer: string | null = null;
    options.forEach((option, i) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = i === 0 ? "btn btn-primary" : "btn";
      button.textContent = option.text;
      button.addEventListener("click", () => {
        answer = option.param;
        dialog.close();
      });
      actions.appendChild(button);
    });
    body.appendChild(actions);
    dialog.appendChild(body);
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

// answer asks the host what a refusal asks, and answers the query parameter
// to send the write again with, or null for a cancel.
export function answer(asked: Asked): Promise<string | null> {
  if (asked.followers) {
    return choose(S.entrants.followers.title(), S.entrants.followers.games(asked.followers.join(", ")), [
      {text: S.entrants.followers.keep(), param: "followers=keep"},
      {text: S.entrants.followers.follow(), param: "followers=follow"},
      {text: S.entrants.followers.cancel(), param: null},
    ]);
  }
  const others = asked.results || [];
  return choose(S.entrants.results.title(), others.length ? S.entrants.results.others(others.join(", ")) : "", [
    {text: S.entrants.results.numbers(), param: "results=numbers"},
    {text: S.entrants.results.teams(), param: "results=teams"},
    {text: S.entrants.results.cancel(), param: null},
  ]);
}

// withParams adds the answers to a URL.
export function withParams(url: string, params: string[]): string {
  if (!params.length) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${params.join("&")}`;
}
