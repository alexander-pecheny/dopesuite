// unsavedtext.ts keeps what is typed into a card but not yet saved, so that it
// survives the page being closed. It is encrypted with the board key and stays
// on this device.
import { xyCrypto } from "./crypto.js";
import type { DataKey } from "./crypto.js";
import { xySync } from "./sync.js";

const KEEP_EVERY_MS = 500;

export interface UnsavedText {
  desc: string;
  meta: string | null;
  // The saved text the edit started from. It differs from the card's when the
  // card was changed elsewhere in the meantime.
  base: string;
}

export function createUnsavedText(getDK: () => DataKey) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waiting: (() => Promise<void>) | null = null;
  let kept = false;
  // Writes run one after another, so a drop cannot be overtaken by a keep.
  let writes: Promise<void> = Promise.resolve();

  function flush(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    if (waiting) writes = writes.then(waiting).catch(() => {});
    waiting = null;
  }

  function keep(cardId: number, text: UnsavedText): void {
    kept = true;
    waiting = async () => xySync.putUnsaved(cardId, await xyCrypto.encField(getDK(), JSON.stringify(text)));
    timer ??= setTimeout(flush, KEEP_EVERY_MS);
  }

  function drop(cardId: number): void {
    if (!kept) return;
    kept = false;
    waiting = () => xySync.putUnsaved(cardId, null);
    flush();
  }

  async function read(cardId: number): Promise<UnsavedText | null> {
    await writes;
    try {
      const sealed = await xySync.getUnsaved(cardId);
      if (!sealed) return null;
      const text = JSON.parse(await xyCrypto.decField(getDK(), sealed)) as UnsavedText;
      kept = true;
      return text;
    } catch (_) { return null; }
  }

  return { keep, drop, flush, read };
}
