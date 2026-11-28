// Where the results of a renumbered team go (ADR-0038, roster/results.go).
// A write that changes numbers a Game holds results for is refused with 409
// and the Games' titles, until the host says: the results stay with the
// numbers typed from the blanks, or go with the teams to their new numbers.
// The page asks here and sends the write again with ?results=.

import S from "./i18nstrings.js";

export type ResultsMode = "numbers" | "teams";

// The status a renumbering is refused with while it needs the answer.
const ASKS = 409;

// resultsChoiceOf reads a refusal that asks for the choice: the Games' titles,
// or null for any other answer.
export function resultsChoiceOf(status: number, text: string): string[] | null {
  if (status !== ASKS) return null;
  try {
    const body = JSON.parse(text) as {resultsChoice?: unknown};
    return Array.isArray(body.resultsChoice) ? body.resultsChoice.map(String) : null;
  } catch {
    return null;
  }
}

// answerButton closes the dialog with its answer.
function answerButton(dialog: HTMLDialogElement, text: string, primary: boolean, pick: () => void): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = primary ? "btn btn-primary" : "btn";
  node.textContent = text;
  node.addEventListener("click", () => {
    pick();
    dialog.close();
  });
  return node;
}

// askResults asks the host where the results go; null is a cancel.
export function askResults(games: string[]): Promise<ResultsMode | null> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "modal-dialog";
    const body = document.createElement("div");
    body.className = "u-col u-gap-md";
    const title = document.createElement("h2");
    title.textContent = S.entrants.results.title();
    const note = document.createElement("p");
    note.textContent = S.entrants.results.games(games.join(", "));
    const actions = document.createElement("div");
    actions.className = "modal-actions u-wrap";
    let answer: ResultsMode | null = null;
    actions.append(
      answerButton(dialog, S.entrants.results.cancel(), false, () => { answer = null; }),
      answerButton(dialog, S.entrants.results.teams(), false, () => { answer = "teams"; }),
      answerButton(dialog, S.entrants.results.numbers(), true, () => { answer = "numbers"; }),
    );
    body.append(title, note, actions);
    dialog.appendChild(body);
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

// withResults adds the answer to a URL.
export function withResults(url: string, mode: ResultsMode): string {
  return `${url}${url.includes("?") ? "&" : "?"}results=${mode}`;
}
