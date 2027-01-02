import { referenceInText } from "@shared/document-reference";
import { allowedSearchField, approvedSearchText } from "@shared/audit-search";
import { activeTab, armSelection, clearGesture, clearSelection, controlTrace, markGesture, tabFor } from "./interface-timestamps";
import type { InterfaceTrace } from "@shared/interface-timestamps";
import { dailySessionDayKey } from "@shared/daily-session";
import type { SystemUsageRecordInput } from "@shared/system-usage";

type UsageInputEvent = SystemUsageRecordInput["events"][number];
export type UsageCaptions = { page: (path: string) => string; search: string; filter: string; button: string; dialog: string; unknownPage?: string };
export function cleanUsagePath(value: string): string | null {
  const path = value.split(/[?#]/, 1)[0];
  return /^\/[A-Za-z0-9_/-]*$/.test(path) && !path.startsWith("//") && path.length <= 220 ? path : null;
}
export function cleanUsageTitle(value: string | null | undefined): string {
  return String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}
export function usageDocumentReference(value: string | null | undefined): string | undefined {
  return value?.match(referenceInText)?.[0]?.toUpperCase().slice(0, 120);
}
type UsageIntentContext = { owner: symbol; get: () => { at: number; now: number; path: string | null; available: boolean } };
let currentIntent: UsageIntentContext | null = null;
/** Metadata only; a recent trusted UI gesture accompanies a verified server action. */
export function systemUsageRequestHeaders(): Record<string, string> {
  const value = currentIntent?.get();
  if (!value || !value.available || !value.path || value.path === "/login" || value.at > value.now || value.now - value.at > 15_000) return {};
  return { "x-system-usage-intent": "1", "x-system-usage-page": value.path };
}
export type UsageTrackingOptions = {
  document: Document; window: Window; send: (input: SystemUsageRecordInput) => Promise<{ enabled?: boolean } | void>;
  timestamps?: boolean;
  searchTextEnabled?: boolean;
  captions: UsageCaptions; initialPath: string; now?: () => number; uuid?: () => string;
};
/** Form values are excluded except for explicitly enabled, allowlisted search terms. */
export function attachSystemUsageTracking(options: UsageTrackingOptions): { navigate: (path: string) => void; stop: () => void } {
  const doc = options.document, win = options.window, now = options.now || Date.now;
  const startedDay = dailySessionDayKey(now());
  const timestamps = options.timestamps === true;
  let path = cleanUsagePath(options.initialPath), stopped = false, disabled = false, pending = false;
  let pageRecorded = false, lastIntent = -Infinity, cooldownUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let events: UsageInputEvent[] = [];
  const lastRecorded = new Map<string, number>();
  const dialogs = new WeakSet<Element>();
  const uuid = options.uuid || (() => {
    if (win.crypto?.randomUUID) return win.crypto.randomUUID();
    const bytes = win.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes).map(value => value.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  });
  const available = () => !stopped && !disabled && doc.visibilityState === "visible" && win.navigator.onLine !== false
    && dailySessionDayKey(now()) === startedDay;
  const active = () => available() && now() >= cooldownUntil;
  const intentOwner = Symbol("authenticated-usage-tracker");
  currentIntent = { owner: intentOwner, get: () => ({ at: lastIntent, now: now(), path, available: available() }) };
  const dropPending = () => { events = []; if (timer) win.clearTimeout(timer as unknown as number); timer = undefined; if (searchTimer) win.clearTimeout(searchTimer as unknown as number); searchTimer = undefined; };
  const schedule = () => {
    if (timer || pending || !events.length || !active()) return;
    timer = win.setTimeout(() => { timer = undefined; void flush(); }, 500) as unknown as ReturnType<typeof setTimeout>;
  };
  const flush = async () => {
    if (pending || !active()) { if (!active()) dropPending(); return; }
    const batch = events.splice(0, 20);
    if (!batch.length) return;
    pending = true;
    try {
      const result = await options.send({ events: batch });
      if (!stopped && result?.enabled === false) { disabled = true; dropPending(); }
    } catch {
      // A monitoring outage never blocks a business action and old events are not replayed after login.
      cooldownUntil = now() + 30_000;
      dropPending();
    } finally { pending = false; if (!stopped) schedule(); }
  };
  const headingReference = (root: ParentNode = doc) => {
    const heading = root.querySelector('[data-slot="dialog-title"], [data-slot="alert-dialog-title"], main h1, main h2');
    return usageDocumentReference(heading?.textContent);
  };
  const record = (kind: UsageInputEvent["kind"], title: string, reference?: string, dedupe = 1500, trace?: InterfaceTrace) => {
    if (!active() || !path || path === "/login") return;
    const normalized = cleanUsageTitle(title), key = `${kind}|${path}|${normalized}|${reference || ""}` +
      (trace ? `|${trace.action}|${trace.tab || ""}|${trace.target || ""}|${trace.targetId || ""}` : "");
    if (now() - (lastRecorded.get(key) ?? -Infinity) < dedupe) return;
    if (lastRecorded.size >= 100) lastRecorded.clear();
    lastRecorded.set(key, now());
    try {
      const event: UsageInputEvent = { eventId: uuid(), kind, path, title: normalized, ...(reference ? { reference } : {}) };
      if (timestamps && (trace || kind !== "interaction")) {
        event.trace = trace ?? { action: kind === "page" ? "page" : "dialog", eventMs: now() };
      }
      if (events.length >= 60) events.shift();
      events.push(event); schedule();
      return event.eventId;
    } catch { /* Missing browser crypto disables this event without touching the page. */ }
  };
  const recordPage = () => {
    if (!pageRecorded && active() && path && path !== "/login") {
      const caption = options.captions.page(path);
      const heading = caption === options.captions.unknownPage ? cleanUsageTitle(doc.querySelector("main h1, main h2")?.textContent) : "";
      record("page", heading || caption, headingReference(), 0); pageRecorded = true;
    }
  };
  const beginIntent = (event: Event) => {
    if (!event.isTrusted || !available() || path === "/login") return false;
    if (timestamps) clearGesture(intentOwner);
    lastIntent = now(); recordPage(); return true;
  };
  const visibleDialog = (element: Element) => element.getAttribute("data-state") !== "closed" && element.getAttribute("aria-hidden") !== "true" && !(element as HTMLElement).hidden;
  const inspectDialogs = () => {
    if (!active()) return;
    for (const dialog of Array.from(doc.querySelectorAll('[role="dialog"], [role="alertdialog"]'))) {
      if (!visibleDialog(dialog)) { dialogs.delete(dialog); continue; }
      if (dialogs.has(dialog) || now() - lastIntent > 5000) continue;
      const titleNode = dialog.querySelector('[data-slot="dialog-title"], [data-slot="alert-dialog-title"]');
      const labelledId = dialog.getAttribute("aria-labelledby")?.split(/\s+/)[0];
      const title = cleanUsageTitle(titleNode?.textContent || (labelledId ? doc.getElementById(labelledId)?.textContent : ""));
      // Wait for a real title instead of copying arbitrary dialog/form text.
      if (!title) continue;
      dialogs.add(dialog); record("dialog", title || options.captions.dialog, usageDocumentReference(title), 0);
    }
  };
  // A custom select may commit on pointer-up without a native change or click.
  const prepareChoice = (event: Event) => {
    if (!timestamps || !event.isTrusted || !active() || path === "/login") return;
    const source = event.target as Element | null;
    if (!source?.closest) return;
    const row = source.closest('tr[data-audit-target="work_item"]');
    if (!row && !source.closest('[role="option"], [role="combobox"], [role="checkbox"], [data-audit-filter]')) return;
    armSelection(intentOwner, win, event, kind => {
      if (!active() || !beginIntent(event)) return;
      if (kind === "row") {
        if (!row || row !== source) return;
        const ref = usageDocumentReference(row.getAttribute("data-audit-reference"));
        record("interaction", options.captions.button, ref, 0, controlTrace(row, doc, now()));
      } else {
        record("interaction", options.captions.filter, undefined, 0,
          { action: "filter", eventMs: now(), tab: activeTab(source, doc) });
      }
    });
  };
  const click = (event: Event) => {
    prepareChoice(event);
    if (!event.isTrusted || !available()) return;
    const target = event.target as Element | null;
    if (!target?.closest || !beginIntent(event)) return;
    win.setTimeout(inspectDialogs, 0);
    const selector = 'button, a[href], [role="button"], input[type="submit"], input[type="button"]';
    const control = target.closest(timestamps ? selector + ', [data-audit-action], [role="tab"]' : selector);
    if (!control || control.getAttribute("disabled") !== null || control.getAttribute("aria-disabled") === "true") return;
    if (!beginIntent(event)) return;
    if (timestamps && !control.matches(selector + ', [role="tab"]') &&
        target.closest('input, textarea, select, [contenteditable="true"], [role="checkbox"], [data-audit-ignore]')) return;
    const label = !timestamps ? control.getAttribute("aria-label") || control.textContent
      : control.getAttribute("role") !== "combobox" && control.matches(selector + ', [role="tab"]')
        ? control.getAttribute("aria-label") || control.textContent?.trim() || control.getAttribute("title") ||
          (control.getAttribute("aria-labelledby") || "").split(/\s+/).slice(0, 3)
            .map(id => id ? doc.getElementById(id)?.textContent : "").filter(Boolean).join(" ") ||
          control.querySelector?.("svg title")?.textContent
        : undefined;
    const title = cleanUsageTitle(label);
    const dialog = control.closest('[role="dialog"], [role="alertdialog"]');
    const trace = timestamps ? controlTrace(control, doc, now()) : undefined;
    const reference = trace?.target ? usageDocumentReference(control.getAttribute("data-audit-reference")) : headingReference(dialog || doc);
    const eventId = record("interaction", `${options.captions.button}${title ? `: ${title}` : ""}`, reference,
      trace && trace.action !== "tab" ? 0 : 1500, trace);
    if (trace && eventId && trace.action !== "tab") markGesture(intentOwner, eventId, win, active);
  };
  const input = (event: Event) => {
    if (!event.isTrusted || !active()) return;
    const control = event.target as HTMLInputElement | null;
    if (!control?.getAttribute || control.tagName?.toLowerCase() !== "input" || control.type === "password") return;
    const description = `${control.getAttribute("aria-label") || ""} ${control.getAttribute("placeholder") || ""}`;
    const field = control.getAttribute("data-audit-search");
    if (!field && control.type !== "search" && !/search|بحث|تلاش/i.test(description)) return;
    if (!beginIntent(event)) return;
    if (searchTimer) win.clearTimeout(searchTimer as unknown as number);
    const trace: InterfaceTrace | undefined = timestamps ? { action: "search", eventMs: now(), tab: activeTab(control, doc) } : undefined;
    const origin = path;
    searchTimer = win.setTimeout(() => {
      searchTimer = undefined;
      if (!active() || (trace && origin !== path)) return;
      // Never touch a value on unmarked controls. Do not keep it in a dedupe key or a title.
      if (trace && options.searchTextEnabled === true && origin && field &&
          allowedSearchField(origin, field) && control.isConnected !== false &&
          control.getAttribute("data-audit-search") === field && ["search", "text"].includes(control.type) &&
          !control.closest('[data-audit-ignore], [contenteditable="true"]') &&
          !/password|one-time-code|cc-|username|email|tel/i.test(control.autocomplete || "")) {
        try {
          const text = approvedSearchText(control.value);
          if (text) trace.search = { field, text };
        } catch { /* Keep the activity even when the term is unavailable. */ }
      }
      record("interaction", options.captions.search, headingReference(), trace ? 0 : 5000, trace);
    }, 700) as unknown as ReturnType<typeof setTimeout>;
  };
  const change = (event: Event) => {
    if (!event.isTrusted || !active()) return;
    const control = event.target as HTMLInputElement | HTMLSelectElement | null;
    if (!control?.getAttribute) return;
    const tag = control.tagName.toLowerCase(), type = control.getAttribute("type");
    if (tag !== "select" && !(tag === "input" && ["date", "checkbox", "radio"].includes(type || ""))) return;
    if (!beginIntent(event)) return;
    const trace: InterfaceTrace | undefined = timestamps ? {
      action: control.closest("[data-audit-filter]") ? "filter" : "controlChange", eventMs: now(), tab: activeTab(control, doc),
    } : undefined;
    record("interaction", options.captions.filter, headingReference(), trace ? 0 : 1500, trace);
  };
  const keyboard = (event: Event) => {
    // Update intent time only: never inspect the key, typed content or a field value.
    const target = event.target as HTMLInputElement | null;
    if (target?.getAttribute?.("type") === "password") return;
    if (!beginIntent(event) || !timestamps) return;
    prepareChoice(event);
    const initialPath = path, eventMs = now();
    const tab = target?.closest?.('[role="tab"]');
    if (!tab) return;
    const previous = doc.activeElement;
    win.setTimeout(() => {
      const current = doc.activeElement;
      if (!active() || initialPath !== path || !current || current === previous ||
          current.getAttribute("role") !== "tab" || current.getAttribute("aria-selected") !== "true") return;
      const selected = tabFor(current);
      if (!selected) return;
      const label = cleanUsageTitle(current.getAttribute("aria-label") || current.textContent);
      record("interaction", `${options.captions.button}${label ? `: ${label}` : ""}`, headingReference(), 1500,
        { action: "tab", eventMs, tab: selected });
    }, 0);
  };
  const paused = () => { if (doc.visibilityState !== "visible" || win.navigator.onLine === false) { lastIntent = -Infinity; if (timestamps) clearGesture(intentOwner); dropPending(); } };
  if (timestamps) doc.addEventListener("pointerup", prepareChoice, true);
  doc.addEventListener("click", click, true); doc.addEventListener("input", input, true); doc.addEventListener("change", change, true); doc.addEventListener("keydown", keyboard, true);
  doc.addEventListener("visibilitychange", paused); win.addEventListener("offline", paused);
  const Observer = (win as Window & { MutationObserver?: typeof MutationObserver }).MutationObserver;
  const observer = Observer ? new Observer(inspectDialogs) : undefined;
  if (observer && doc.body) observer.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state", "aria-hidden", "hidden"] });
  return {
    navigate(value: string) {
      const next = cleanUsagePath(value);
      if (next === path) return;
      if (timestamps && searchTimer) {
        win.clearTimeout(searchTimer as unknown as number);
        searchTimer = undefined;
      }
      path = next; pageRecorded = false;
      if (now() - lastIntent <= 5000) recordPage();
    },
    stop() {
      stopped = true; if (timestamps) clearGesture(intentOwner); if (currentIntent?.owner === intentOwner) currentIntent = null;
      dropPending(); lastRecorded.clear(); observer?.disconnect();
      if (timestamps) { clearSelection(intentOwner); doc.removeEventListener("pointerup", prepareChoice, true); }
      doc.removeEventListener("click", click, true); doc.removeEventListener("input", input, true); doc.removeEventListener("change", change, true); doc.removeEventListener("keydown", keyboard, true);
      doc.removeEventListener("visibilitychange", paused); win.removeEventListener("offline", paused);
    },
  };
}
