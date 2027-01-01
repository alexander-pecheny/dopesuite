// The pure half of forms.ts: what a self-saving form sends and what its status
// line says about the answer.

export function formBody(entries: Iterable<[string, FormDataEntryValue]>): string {
  const params = new URLSearchParams();
  for (const [name, value] of entries) {
    if (typeof value === "string") params.append(name, value);
  }
  return params.toString();
}

// statusText reads the server's answer: the status it names when the save
// went through, or the words of a refusal, which the server wrote for the
// person who caused it.
export function statusText(ok: boolean, body: string, failed: string): string {
  if (!ok) return body.trim() || failed;
  return field(body, "status") ?? failed;
}

// progressText is the count of marked questions a saved form of marks
// answers with, if it does.
export function progressText(body: string): string | undefined {
  return field(body, "progress");
}

function field(body: string, name: string): string | undefined {
  try {
    const value = (JSON.parse(body) as Record<string, unknown>)[name];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}
