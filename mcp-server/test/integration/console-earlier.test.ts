// console_get includeEarlier of the REAL extension/background.js: the messages
// Chrome stored for the open document, replayed over a mocked debugger and
// merged with what the page hook recorded. The replay itself is Chrome's (see
// test/e2e/extension.e2e.test.ts).

import { afterEach, describe, expect, test } from "bun:test";
import { ExtHarness, rejectionOf, waitFor } from "../helpers/ext-harness.js";

const T = 20_000;

let h: ExtHarness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const str = (value: string) => ({ type: "string", value });

interface Stored {
  method: string;
  params: Record<string, unknown>;
}
const called = (ts: number, type: string, args: unknown[], context = 1): Stored => ({ method: "Runtime.consoleAPICalled", params: { type, timestamp: ts, executionContextId: context, args } });
const thrown = (ts: number, description: string, context = 1): Stored => ({
  method: "Runtime.exceptionThrown",
  params: { timestamp: ts, exceptionDetails: { text: "Uncaught", executionContextId: context, exception: { type: "object", subtype: "error", description } } },
});
const logged = (ts: number, text: string, url?: string, level = "error"): Stored => ({ method: "Log.entryAdded", params: { entry: { source: "network", level, text, timestamp: ts, url } } });

/** Makes the mocked debugger replay `stored` when Runtime / Log are enabled, as Chrome does. */
function replay(x: ExtHarness, stored: Stored[], opts: { loaderIds?: string[]; tabId?: number } = {}): void {
  const tabId = opts.tabId ?? 1;
  const emit = (s: Stored) => x.chrome.events.debuggerEvent.emit({ tabId }, s.method, s.params);
  const enabled = new Set<string>();
  let trees = 0;
  x.chrome.cdpHandler = (c) => {
    const [domain, verb] = c.method.split(".");
    if (verb === "disable") enabled.delete(domain);
    if (verb === "enable" && !enabled.has(domain)) {
      enabled.add(domain);
      if (domain === "Runtime") {
        for (const [id, auxData] of [
          [1, { isDefault: true, frameId: "MAIN" }],
          [2, { isDefault: false, frameId: "MAIN" }], // a content script's world
          [3, { isDefault: true, frameId: "CHILD" }],
        ] as const) {
          emit({ method: "Runtime.executionContextCreated", params: { context: { id, auxData } } });
        }
      }
      for (const s of stored) if (s.method.startsWith(domain + ".")) emit(s);
    }
    if (c.method === "Page.getFrameTree") {
      const ids = opts.loaderIds ?? ["L1"];
      return { frameTree: { frame: { id: "MAIN", loaderId: ids[Math.min(trees++, ids.length - 1)], url: "https://example.com/page" } } };
    }
    if (c.method === "Runtime.callFunctionOn") return { result: { type: "string", value: `{"id":"${c.params.objectId}"}` } };
    return undefined;
  };
}

/** A line relayed by the page hook of an agent tab. */
function hooked(x: ExtHarness, text: string, tabId = 1, url = "https://example.com/"): void {
  x.chrome.events.runtimeMessage.emit({ type: "mcp-console", entry: { level: "log", text } }, { id: x.chrome.extensionId, tab: { id: tabId }, frameId: 0, url }, () => {});
}

describe("console_get includeEarlier", () => {
  test("returns the stored messages of the main frame in order, in the hook's format", async () => {
    h = await ExtHarness.create();
    replay(h, [
      called(1000.7, "log", [str("early"), { type: "number", value: 7 }, { type: "object", objectId: "o9", className: "Object", description: "Object" }]),
      called(1001, "warning", [{ type: "object", subtype: "null", value: null }, { type: "undefined" }, { type: "number", unserializableValue: "NaN", description: "NaN" }]),
      called(1002, "assert", [str("x > 0")]),
      called(1003, "log", [str("from a content script")], 2),
      called(1004, "log", [str("from an iframe")], 3),
      called(1005, "endGroup", [str("group")]),
      called(1006, "log", [str("a listener logs {\"__mcpConsole\":{}}")]),
      thrown(1007, "Error: boom\n    at https://example.com/app.js:1:1"),
      logged(1000.2, "Failed to load resource: 404", "https://example.com/missing.png"),
    ]);
    const r = await h.server.send<any>("console_get", { tabId: 1, includeEarlier: true });
    expect(r).toMatchObject({ count: 5, tabId: 1, includesEarlier: true });
    expect(r.logs.map((l: any) => [l.ts, l.level, l.text])).toEqual([
      [1000, "error", "Failed to load resource: 404 (https://example.com/missing.png)"],
      [1000, "log", 'early 7 {"id":"o9"}'],
      [1001, "warn", "null undefined NaN"],
      [1002, "error", "Assertion failed: x > 0"],
      [1007, "error", "Uncaught Error: boom\n    at https://example.com/app.js:1:1"],
    ]);
    expect(r.logs[1]).toEqual({ level: "log", text: 'early 7 {"id":"o9"}', url: "https://example.com/page", tabId: 1, frameId: 0, ts: 1000 });

    // The debugger is let go, nothing stays enabled, and naming the tab did not make it an agent tab.
    expect(h.chrome.debuggerOps.map((o) => o.op)).toEqual(["attach", "detach"]);
    expect(h.chrome.cdp.filter((c) => /\.(en|dis)able$/.test(c.method)).map((c) => c.method).slice(-2)).toEqual(["Runtime.disable", "Log.disable"]);
    expect(h.bg.state.agentTabs.size).toBe(0);
    // Asking again replays again; level and limit apply to the merged list.
    expect((await h.server.send<any>("console_get", { tabId: 1, includeEarlier: true, level: "error", limit: 2 })).logs.map((l: any) => l.ts)).toEqual([1002, 1007]);
    // Without the option nothing changes.
    expect(await h.server.send<any>("console_get", { tabId: 1 })).toEqual({ count: 0, logs: [], tabId: 1 });
  }, T);

  test("merges with what the hook recorded, without duplicates", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>" });
    await h.server.send("page_text", {}, 1);
    await waitFor(() => h!.bg.state.agentTabs.has(1), "tab 1 to become an agent tab");
    hooked(h, "previous page");
    hooked(h, "other tab", 1);
    h.bg.state.consoleLogs[1].tabId = 2;
    const start = Date.now() + 5;
    await Bun.sleep(10);
    hooked(h, "on this page"); // seen by the hook and stored by Chrome
    replay(h, [called(start, "log", [str("while loading")]), called(start + 1, "log", [str("on this page")])]);
    const texts = async (p: object) => (await h!.server.send<any>("console_get", { tabId: 1, ...p })).logs.map((l: any) => l.text);
    expect(await texts({ includeEarlier: true })).toEqual(["previous page", "while loading", "on this page"]);
    expect(await texts({})).toEqual(["previous page", "on this page"]);
    // console.clear() empties Chrome's store: the hook's entries are all there is.
    replay(h, []);
    expect(await texts({ includeEarlier: true })).toEqual(["previous page", "on this page"]);
  }, T);

  test("without tabId it reads the active tab, which stays a fallback tab", async () => {
    h = await ExtHarness.create();
    replay(h, [called(1000, "log", [str("early")])]);
    expect(await h.server.send<any>("console_get", { includeEarlier: true })).toMatchObject({ count: 1, tabId: 1 });
    expect([h.bg.state.agentTabs.has(1), h.bg.state.fallbackTabs.has(1)]).toEqual([false, true]);
    // The popup history names the page that was read.
    const hist = (await h.popup({ type: "mcp-history-get" })).history;
    expect(hist[0]).toMatchObject({ action: "console_get", host: "example.com" });
    await h.server.send("console_get", {});
    expect((await h.popup({ type: "mcp-history-get" })).history[0]).toMatchObject({ action: "console_get", host: "" });
  }, T);

  test("switches: console_get off refuses it, network_requests off leaves browser messages out", async () => {
    h = await ExtHarness.create();
    replay(h, [called(1000, "log", [str("early")]), logged(1001, "Failed to load resource", "https://example.com/x")]);
    await h.popup({ type: "mcp-perms-set", action: "network_requests", enabled: false });
    expect((await h.server.send<any>("console_get", { tabId: 1, includeEarlier: true })).logs.map((l: any) => l.text)).toEqual(["early"]);
    expect(h.chrome.cdpCalls("Log.enable")).toEqual([]);
    await h.popup({ type: "mcp-perms-set", action: "console_get", enabled: false });
    expect((await rejectionOf(h.server.send("console_get", { tabId: 1, includeEarlier: true }))).message).toContain("Permission disabled in extension: console_get");
  }, T);

  test("site rules: a blocked tab is refused and messages naming a blocked site are left out", async () => {
    h = await ExtHarness.create({ local: { mcpSites: { mode: "block", block: ["bank.test"], allow: [] } } });
    replay(h, [
      called(1000, "log", [str("early")]),
      logged(1001, "Failed to load resource", "https://www.bank.test/pixel"),
      logged(1002, "Refused to load 'https://www.bank.test/a.js' because of the Content Security Policy"),
      logged(1003, "Failed to load resource", "https://cdn.test/a.js"),
    ]);
    const r = await h.server.send<any>("console_get", { tabId: 1, includeEarlier: true });
    expect(r.logs.map((l: any) => l.ts)).toEqual([1000, 1003]);
    const ops = h.chrome.debuggerOps.length;
    h.chrome.navigate(1, "https://www.bank.test/");
    expect((await rejectionOf(h.server.send("console_get", { tabId: 1, includeEarlier: true }))).message).toContain("Site blocked in extension");
    expect((await rejectionOf(h.server.send("console_get", { includeEarlier: true }))).message).toContain("Site blocked in extension");
    expect(h.chrome.debuggerOps.length).toBe(ops);
  }, T);

  test("a page that navigates meanwhile is reported instead of a mixed list", async () => {
    h = await ExtHarness.create();
    replay(h, [called(1000, "log", [str("early")])], { loaderIds: ["L1", "L2"] });
    const listeners = h.chrome.events.debuggerEvent.listeners.length;
    expect((await rejectionOf(h.server.send("console_get", { tabId: 1, includeEarlier: true }))).message).toContain("navigated while its console was being read");
    expect(h.chrome.events.debuggerEvent.listeners.length).toBe(listeners); // the collector is gone
    expect(h.chrome.debuggerOps.at(-1)?.op).toBe("detach");
  }, T);
});
