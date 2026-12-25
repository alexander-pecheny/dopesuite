// dom.js — a real DOM (happy-dom) for the editor's tests, and the moves a
// person makes in it: a caret put somewhere, a key, a paste.
import { Window } from "happy-dom";

const GLOBALS = ["document", "Node", "Text", "Element", "HTMLElement", "Range", "DOMParser", "InputEvent", "Event"];

export function installDOM() {
  const w = new Window({ url: "http://localhost/" });
  for (const k of GLOBALS) globalThis[k] = w[k];
  globalThis.window = w;
  // happy-dom has no editing commands; the tests stay off the paths that use them.
  w.document.execCommand = () => false;
  w.document.queryCommandState = () => false;
  return w;
}

// json is a Syntax whose source is the pieces themselves, so that a test reads
// back exactly what the editor holds.
// Plain text that is not such pieces is read as it is.
export const json = {
  parse(s) {
    try { return JSON.parse(s); } catch { return s ? [t(s)] : []; }
  },
  write: (p) => JSON.stringify(p),
};

export const t = (text, ...marks) => ({ text, marks });

// textNode finds the text node that holds words, the nth one if there are more.
export function textNode(root, words, nth = 0) {
  const found = [];
  const walk = (n) => { if (n.nodeType === 3) { if (n.data.includes(words)) found.push(n); } else n.childNodes.forEach(walk); };
  walk(root);
  if (!found[nth]) throw new Error(`no text "${words}" in ${root.innerHTML}`);
  return found[nth];
}

export function select(node, offset, endNode = node, endOffset = offset) {
  const r = node.ownerDocument.createRange();
  r.setStart(node, offset);
  r.setEnd(endNode, endOffset);
  const sel = node.ownerDocument.getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

// caretIn puts the caret into the text "before|after" as written with a bar.
export function caretIn(root, marked, nth = 0) {
  const at = marked.indexOf("|");
  const words = marked.replace("|", "");
  const n = textNode(root, words, nth);
  select(n, n.data.indexOf(words) + at);
}

// press sends what a key asks of the editor, and says whether the editor took it.
export function press(box, inputType) {
  const e = new InputEvent("beforeinput", { inputType, cancelable: true, bubbles: true });
  box.dispatchEvent(e);
  return e.defaultPrevented;
}

export function paste(box, data) {
  const e = new Event("paste", { cancelable: true, bubbles: true });
  e.clipboardData = { getData: (type) => data[type] ?? "" };
  box.dispatchEvent(e);
}

// caretText is the document's text with a bar at the caret.
export function caretText(box) {
  const r = box.ownerDocument.getSelection().getRangeAt(0);
  const mark = box.ownerDocument.createTextNode("|");
  const copy = r.cloneRange();
  copy.collapse(true);
  copy.insertNode(mark);
  const html = box.innerHTML;
  mark.remove();
  return html;
}
