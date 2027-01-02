import superjson from "superjson";
import { isDocumentSave, saveKeyHeader } from "../../../shared/document-save";

type Operation = { type: string; path: string; input: unknown };
type Intent = { slot: string; key: string };

// No form data in storage. Only unresolved saves in this tab keep their key.
// A new successful submission of identical content must get a fresh identity.
export function createSaveKeys() {
  const pending = new Map<string, string>();
  const intents = new WeakMap<Operation, Intent>();
  async function capture(op: Operation) {
    if (op.type !== "mutation" || !isDocumentSave(op.path)) return "-";
    const bytes = new TextEncoder().encode(superjson.stringify([op.path, op.input]));
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const slot = "cmms:save:" + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
    let key = pending.get(slot);
    try { key ??= sessionStorage.getItem(slot) ?? undefined; } catch { /* private tab */ }
    key ??= crypto.randomUUID();
    pending.set(slot, key);
    try { sessionStorage.setItem(slot, key); } catch { /* keep the in-memory key */ }
    intents.set(op, { slot, key });
    return key;
  }
  return {
    async headers(ops: readonly Operation[]): Promise<Record<string, string>> {
      if (!ops.some(op => op.type === "mutation" && isDocumentSave(op.path))) return {};
      return { [saveKeyHeader]: (await Promise.all(ops.map(capture))).join(",") };
    },
    complete(op: Operation) {
      const intent = intents.get(op);
      if (!intent) return;
      const { slot, key } = intent;
      if (pending.get(slot) === key) pending.delete(slot);
      try { if (sessionStorage.getItem(slot) === key) sessionStorage.removeItem(slot); } catch { /* private tab */ }
      intents.delete(op);
    },
  };
}
