// Site rules of the REAL extension/background.js: which sites the agent may
// use (mcp-sites-get / mcp-sites-set, storage key mcpSites), driven over the
// real bridge with a mocked browser.

import { afterEach, describe, expect, test } from "bun:test";
import { ExtHarness, rejectionOf, sleep, waitFor } from "../helpers/ext-harness.js";
import { fakeOffscreen } from "../helpers/ext-offscreen.js";

const T = 20_000;

let h: ExtHarness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const BANK = "https://www.bank.test/account";
const block = (...hosts: string[]) => ({ mcpSites: { mode: "block", block: hosts, allow: [] } });
const allow = (...hosts: string[]) => ({ mcpSites: { mode: "allow", block: [], allow: hosts } });
const refused = async (x: ExtHarness, action: string, payload: Record<string, unknown> = {}, tabId?: number) =>
  (await rejectionOf(x.server.send(action, payload, tabId))).message;

/** Adds a tab next to tab 1 (https://example.com/, active). */
function addTab(x: ExtHarness, id: number, url: string, extra: Record<string, unknown> = {}): void {
  x.chrome.tabs.set(id, { id, windowId: 1, url, title: `Title of ${id}`, status: "complete", active: false, ...extra });
}

describe("entries", () => {
  test("host names are taken from what people type or paste; anything else is refused", async () => {
    h = await ExtHarness.create({ noServer: true, paired: false });
    const parse = h.bg.state.parseSiteEntry as (v: unknown) => string;
    const ok: Record<string, string> = {
      "example.com": "example.com",
      "  Example.COM. ": "example.com",
      "*.example.com": "example.com",
      ".example.com": "example.com",
      "https://user:pw@mail.example.com:8443/inbox?x=1#y": "mail.example.com",
      "example.com/path": "example.com",
      "localhost:3000": "localhost",
      "192.168.1.10": "192.168.1.10",
      "::1": "[::1]",
      "http://[::1]:8080/": "[::1]",
      "müller.example": "xn--mller-kva.example",
      intranet: "intranet",
    };
    for (const [input, host] of Object.entries(ok)) expect({ input, host: parse(input) }).toEqual({ input, host });
    for (const bad of ["", "   ", "*", "*.*", "a*.com", "exa mple.com", "me@example.com", "42", "file:///C:/x", "chrome://settings", "https://", "a..b", null, 7, {}]) {
      expect({ bad, host: parse(bad) }).toEqual({ bad, host: "" });
    }
  }, T);

  test("an entry covers its subdomains and every way to write a URL of the site", async () => {
    h = await ExtHarness.create({ noServer: true, paired: false, local: block("bank.test", "localhost", "intranet", "10.0.0.5") });
    await waitFor(() => h!.bg.state.permsLoaded, "the rules to load");
    const allowed = h.bg.state.siteAllowed as (url: string) => boolean;
    for (const url of [
      "https://bank.test/",
      "http://www.bank.test:8080/x",
      "https://BANK.test./",
      "wss://live.bank.test/feed",
      "blob:https://bank.test/6f1c",
      "view-source:https://bank.test/",
      "filesystem:https://bank.test/temporary/a",
      "http://app.localhost:3000/",
      "http://intranet/",
      "http://10.0.0.5/admin",
    ]) {
      expect({ url, allowed: allowed(url) }).toEqual({ url, allowed: false });
    }
    for (const url of [
      "https://notbank.test/",
      "https://bank.test.example.com/",
      "https://example.com/?next=https://bank.test/",
      "http://wiki.intranet/",
      "about:blank",
      "chrome://newtab/",
      "file:///C:/bank.test.html",
      "",
    ]) {
      expect({ url, allowed: allowed(url) }).toEqual({ url, allowed: true });
    }
  }, T);

  test("allow mode refuses everything not listed, files included; blank pages stay usable", async () => {
    h = await ExtHarness.create({ noServer: true, paired: false, local: allow("example.com") });
    await waitFor(() => h!.bg.state.permsLoaded, "the rules to load");
    const allowed = h.bg.state.siteAllowed as (url: string) => boolean;
    for (const url of ["https://example.com/", "https://docs.example.com/a", "about:blank", "chrome://newtab/"]) expect({ url, allowed: allowed(url) }).toEqual({ url, allowed: true });
    for (const url of ["https://example.org/", "file:///C:/notes.txt", "blob:null/1", "https://com/", "not a url"]) expect({ url, allowed: allowed(url) }).toEqual({ url, allowed: false });
  }, T);
});

describe("popup messages", () => {
  test("mode, add and remove; the result is stored and survives a worker restart", async () => {
    h = await ExtHarness.create();
    expect(await h.popup({ type: "mcp-sites-get" })).toEqual({ mode: "block", block: [], allow: [] });

    expect(await h.popup({ type: "mcp-sites-set", add: "https://www.bank.test/login" })).toEqual({
      ok: true,
      host: "www.bank.test",
      sites: { mode: "block", block: ["www.bank.test"], allow: [] },
    });
    expect(await h.popup({ type: "mcp-sites-set", add: "not a host" })).toMatchObject({ ok: false, error: "invalid" });
    // One list per mode; switching keeps both.
    expect((await h.popup({ type: "mcp-sites-set", mode: "allow", add: "example.com" })).sites).toEqual({ mode: "allow", block: ["www.bank.test"], allow: ["example.com"] });
    expect((await h.popup({ type: "mcp-sites-set", remove: "example.com" })).sites).toEqual({ mode: "allow", block: ["www.bank.test"], allow: [] });
    expect((await h.popup({ type: "mcp-sites-set", mode: "block" })).sites).toEqual({ mode: "block", block: ["www.bank.test"], allow: [] });
    expect(h.store.local.mcpSites).toEqual({ mode: "block", block: ["www.bank.test"], allow: [] });

    h.restartWorker();
    await h.waitPaired();
    expect(await h.popup({ type: "mcp-sites-get" })).toEqual({ mode: "block", block: ["www.bank.test"], allow: [] });
  }, T);

  test("only extension pages may ask or change; a foreign storage write is overwritten", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    const senders = [
      { id: h.chrome.extensionId, tab: { id: 1 }, frameId: 0, url: "https://example.com/" },
      { id: "someoneelse", url: "chrome-extension://someoneelse/x.html" },
    ];
    for (const sender of senders) {
      let answered = false;
      const kept = h.chrome.events.runtimeMessage.emit({ type: "mcp-sites-set", remove: "bank.test" }, sender, () => (answered = true));
      await sleep(10);
      expect({ kept: kept.includes(true), answered }).toEqual({ kept: false, answered: false });
    }
    expect(await refused(h, "mcp-sites-set", { remove: "bank.test" })).toContain("Unknown command");

    await h.chrome.api.storage.local.set({ mcpSites: { mode: "block", block: [], allow: [] } });
    await waitFor(() => JSON.stringify(h!.store.local.mcpSites) === JSON.stringify(block("bank.test").mcpSites), "the foreign write to be reverted");
    expect(await refused(h, "tab_create", { url: BANK })).toContain("Site blocked in extension");
  }, T);

  test("the list is capped", async () => {
    h = await ExtHarness.create({ noServer: true, paired: false, local: block(...Array.from({ length: 520 }, (_, i) => `s${i}.test`)) });
    const got = await h.popup({ type: "mcp-sites-get" });
    expect(got.block).toHaveLength(500);
    expect(await h.popup({ type: "mcp-sites-set", add: "one-more.test" })).toMatchObject({ ok: false, error: "full" });
    expect(await h.popup({ type: "mcp-sites-set", add: "s1.test" })).toMatchObject({ ok: true });
  }, T);
});

describe("commands on a blocked tab", () => {
  test("every kind of command is refused, nothing reaches the page and the tab does not become the agent's", async () => {
    h = await ExtHarness.create({ html: "<p>secret balance</p>", local: block("bank.test") });
    h.chrome.navigate(1, BANK);
    const before = { scripts: h.chrome.scripts.length, content: h.chrome.content.length, dbg: h.chrome.debuggerOps.length };
    const commands: Array<[string, Record<string, unknown>]> = [
      ["page_text", {}],
      ["page_snapshot", {}],
      ["dom_click", { selector: "p" }],
      ["storage_get", { area: "local" }],
      ["js_evaluate", { expression: "document.body.innerText" }],
      ["cdp_send", { method: "Page.captureScreenshot" }],
      ["page_screenshot", {}],
      ["page_pdf", {}],
      ["page_axtree", {}],
      ["page_wait", { urlPattern: ".*" }],
      ["trusted_key", { key: "Enter" }],
      ["network_mock_start", {}],
      ["emulation_viewport", { width: 100, height: 100 }],
      ["session_state_save", {}],
      ["frame_list", {}],
      ["har_export", {}],
      ["tab_audio_record_start", {}],
      ["tab_duplicate", {}],
      ["tab_activate", {}],
      ["tab_close", {}],
      ["tab_navigate", { url: "https://example.com/" }],
      ["permissions_grant", { permission: "geolocation" }],
    ];
    for (const [action, payload] of commands) {
      for (const tabId of [undefined, 1]) {
        const msg = await refused(h, action, payload, tabId);
        expect({ action, tabId, msg }).toMatchObject({ msg: expect.stringContaining("Site blocked in extension: tab 1 shows a site the agent may not use") });
        // The refusal does not name the site.
        expect(msg).not.toContain("bank");
      }
    }
    expect({ scripts: h.chrome.scripts.length, content: h.chrome.content.length, dbg: h.chrome.debuggerOps.length }).toEqual(before);
    expect(h.bg.state.agentTabs.size + h.bg.state.fallbackTabs.size).toBe(0);
    expect(h.chrome.tabs.get(1)!.url).toBe(BANK);

    // The user sees where it happened.
    const hist = (await h.popup({ type: "mcp-history-get" })).history;
    expect(hist.at(-1)).toMatchObject({ action: "page_text", ok: false, host: "www.bank.test" });
  }, T);

  test("the agent can leave a blocked page in its own tab, and cannot open one", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>", local: block("bank.test") });
    await h.server.send("page_text", {}, 1);
    await waitFor(() => h!.bg.state.agentTabs.has(1), "tab 1 to become an agent tab");
    for (const url of [BANK, "bank.test", "view-source:https://bank.test/", "https://bank.test./"]) {
      expect(await refused(h, "tab_navigate", { url }, 1)).toContain("Site blocked in extension: the agent may not use");
      expect(await refused(h, "tab_create", { url })).toContain("Site blocked in extension");
      expect(await refused(h, "window_create", { url })).toContain("Site blocked in extension");
    }
    expect(h.chrome.tabs.size).toBe(1);

    h.chrome.navigate(1, BANK); // a link or a redirect led there
    expect(await refused(h, "page_text", {}, 1)).toContain("Site blocked in extension");
    expect(await refused(h, "tab_reload", {}, 1)).toContain("Site blocked in extension");
    expect(await h.server.send("tab_back", {}, 1)).toMatchObject({ ok: true });
    expect(await h.server.send("tab_navigate", { url: "https://example.com/ok" }, 1)).toMatchObject({ ok: true });
    expect(await h.server.send("page_text", {}, 1)).toMatchObject({ tabId: 1 });
  }, T);

  test("a result read while the page moved to a blocked site is withheld", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>", local: block("bank.test") });
    h.chrome.cdpHandler = (c) => {
      if (c.method !== "Runtime.evaluate" || c.params.expression === "0") return undefined;
      h!.chrome.navigate(1, BANK);
      return { result: { type: "string", value: "SECRET BALANCE" } };
    };
    const msg = await refused(h, "js_evaluate", { expression: "document.body.innerText" }, 1);
    expect(msg).toContain("Site blocked in extension");
    expect(JSON.stringify(h.outbound())).not.toContain("SECRET BALANCE");
  }, T);

  test("a page that moves there after the command was accepted is not touched", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    // Between the content script's ping and the command itself.
    const cmds: string[] = [];
    h.chrome.pages.set(1, {
      deliver: async (msg: any) => {
        cmds.push(msg.cmd);
        if (msg.cmd === "__ping") h!.chrome.navigate(1, BANK);
        return { ok: true, result: "SECRET" };
      },
    });
    expect(await refused(h, "page_text", {}, 1)).toContain("Site blocked in extension");
    expect(cmds).toEqual(["__ping"]);

    // While page_screenshot waits for the window to repaint: no debugger attach.
    h.chrome.navigate(1, "https://example.com/");
    const shot = h.server.send("page_screenshot", { fullPage: true }, 1);
    shot.catch(() => {});
    await sleep(100);
    h.chrome.navigate(1, BANK);
    expect((await rejectionOf(shot)).message).toContain("Site blocked in extension");
    expect(h.chrome.debuggerOps).toEqual([]);
  }, T);

  test("a screenshot is discarded when another tab came to the front meanwhile", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    addTab(h, 2, BANK);
    const shot = h.server.send("page_screenshot", {}, 1);
    shot.catch(() => {});
    await sleep(100);
    h.chrome.tabs.get(1)!.active = false; // the user switches tabs
    h.chrome.tabs.get(2)!.active = true;
    expect((await rejectionOf(shot)).message).toContain("Another tab was opened while tab 1 was captured");
    expect(JSON.stringify(h.outbound())).not.toContain(btoa(BANK));
  }, T);

  test("network_response_body: a body re-fetched while the page moved there is withheld", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    h.chrome.events.beforeRequest.emit({ requestId: "7", url: "https://example.com/api", method: "GET", type: "xmlhttprequest", tabId: 1, initiator: "https://example.com" });
    h.chrome.pages.set(1, {
      deliver: async (msg: any) => {
        if (msg.cmd === "network_refetch") h!.chrome.navigate(1, BANK);
        return { ok: true, result: { status: 200, bodySnippet: "SECRET" } };
      },
    });
    expect(await refused(h, "network_response_body", { requestId: "7" })).toContain("Site blocked in extension");
    expect(JSON.stringify(h.outbound())).not.toContain("SECRET");
  }, T);

  test("page_wait stops with the site error, without the URL it was waiting on", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>", local: block("bank.test") });
    const wait = h.server.send("page_wait", { urlPattern: "never", timeoutMs: 10_000 }, 1);
    wait.catch(() => {});
    await sleep(200);
    const t0 = Date.now();
    h.chrome.navigate(1, BANK);
    const msg = (await rejectionOf(wait)).message;
    expect(Date.now() - t0).toBeLessThan(3000); // at once, not at its timeout
    expect(msg).toContain("Site blocked in extension");
    expect(msg).not.toContain("bank");
  }, T);

  test("raw CDP: browser-wide methods and navigation to a blocked site are refused while rules are on", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    for (const method of ["Network.getAllCookies", "Storage.getCookies", "Target.getTargets", "Browser.getVersion", "Page.getNavigationHistory"]) {
      expect(await refused(h, "cdp_send", { method }, 1)).toContain("Site blocked in extension");
    }
    expect(await refused(h, "cdp_send", { method: "Page.navigate", params: { url: BANK } }, 1)).toContain("Site blocked in extension");
    expect(await h.server.send("cdp_send", { method: "Page.getLayoutMetrics" }, 1)).toMatchObject({ tabId: 1 });
    await h.popup({ type: "mcp-sites-set", remove: "bank.test" });
    expect(await h.server.send("cdp_send", { method: "Network.getAllCookies" }, 1)).toMatchObject({ tabId: 1 });
  }, T);
});

describe("listings", () => {
  test("tabs, windows and frames on blocked sites are listed without title and URL", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    addTab(h, 2, BANK);
    h.chrome.subframes.set(1, [
      { frameId: 5, parentFrameId: 0, url: "https://pay.bank.test/widget" },
      { frameId: 6, parentFrameId: 5, url: "about:srcdoc" },
      { frameId: 7, parentFrameId: 0, url: "https://cdn.test/ad" },
    ]);
    const tabs = await h.server.send<any[]>("tabs_list", {});
    expect(tabs).toEqual([
      { id: 1, title: "Example", url: "https://example.com/", active: true, windowId: 1 },
      { id: 2, title: "", url: "", active: false, windowId: 1, blocked: true },
    ]);
    expect((await h.server.send<any>("window_list", {})).windows[0].tabs[1]).toEqual({ id: 2, title: "", url: "", active: false, blocked: true });

    const frames = (await h.server.send<any>("frame_list", {}, 1)).frames;
    expect(frames.filter((f: any) => f.blocked).map((f: any) => [f.frameId, f.url])).toEqual([[5, ""], [6, ""]]);
    expect(await refused(h, "frame_focus", { frameId: 5 }, 1)).toContain("Site blocked in extension: frame 5");
    expect(await refused(h, "frame_focus", { frameId: 6 }, 1)).toContain("Site blocked in extension: frame 6");
    expect(await refused(h, "frame_focus", { frameUrl: "bank" }, 1)).toContain("No frame URL contains");
    expect(await h.server.send("frame_focus", { frameId: 7 }, 1)).toMatchObject({ ok: true, frameId: 7 });

    h.chrome.api.tabGroups = { query: async () => [{ id: 9, title: "Group", windowId: 1 }] };
    expect((await h.server.send<any>("tab_group_list", {})).groups[0].tabs[1]).toEqual({ id: 2, title: "", url: "", active: false, blocked: true });
    expect(await refused(h, "tab_group_create", { tabIds: [1, 2] })).toContain("Site blocked in extension: tab 2");
    expect(await refused(h, "tab_group_ungroup", { tabIds: [1, 2] })).toContain("Site blocked in extension: tab 2");
    expect(h.chrome.effects).toEqual([]);
  }, T);

  test("a focused frame that moves to a blocked site gets no command", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>", local: block("bank.test") });
    h.chrome.subframes.set(1, [{ frameId: 7, parentFrameId: 0, url: "https://cdn.test/ad" }]);
    await h.server.send("frame_focus", { frameId: 7 }, 1);
    h.chrome.subframes.set(1, [{ frameId: 7, parentFrameId: 0, url: BANK }]);
    expect(await refused(h, "page_text", {}, 1)).toContain("Site blocked in extension: frame 7 of tab 1");
    expect(h.chrome.content.filter((c) => c.frameId === 7)).toEqual([]);
  }, T);

  test("cookies of blocked sites are neither read, written nor cleared", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    const jar = () => h!.chrome.cookies.map((c) => `${c.domain}:${c.name}`).sort();
    h.chrome.cookies = [
      { name: "sid", value: "BANKSECRET", domain: ".bank.test", path: "/", secure: true },
      { name: "sid", value: "BANKSECRET", domain: "www.bank.test", path: "/", secure: true },
      { name: "sid", value: "ok", domain: "example.com", path: "/", secure: true },
    ];
    for (const action of ["cookies_list", "cookies_export"]) {
      const r = await h.server.send<any>(action, {});
      expect(r).toMatchObject({ count: 1, note: expect.stringContaining("Site rules are on") });
      expect(r.cookies[0].domain).toBe("example.com");
      // Asking for the site by name tells no more than asking for any other.
      expect(await h.server.send(action, { domain: "bank.test" })).toEqual(await h.server.send(action, { domain: "nothing.test" }));
    }
    expect(await refused(h, "cookies_get", { url: BANK, name: "sid" })).toContain("Site blocked in extension: the agent may not use www.bank.test");
    expect(await refused(h, "cookies_set", { url: BANK, name: "x", value: "1" })).toContain("Site blocked in extension");
    expect(await refused(h, "cookies_delete", { url: BANK, name: "sid" })).toContain("Site blocked in extension");
    const imported = await h.server.send<any>("cookies_import", { cookies: [{ name: "a", value: "1", domain: ".bank.test" }, { name: "b", value: "1", domain: "example.com" }] });
    expect(imported).toMatchObject({ imported: 1, failed: 1, errors: [{ index: 0, error: expect.stringContaining("Site blocked in extension") }] });
    expect(await h.server.send("cookies_clear", { all: true })).toMatchObject({ ok: true, removed: 2, matched: 2, note: expect.stringContaining("Site rules are on") });
    expect(jar()).toEqual([".bank.test:sid", "www.bank.test:sid"]);
  }, T);

  test("session_state_save leaves out cookies of a blocked subdomain", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>", local: block("admin.example.com") });
    h.chrome.cookies = [
      { name: "sid", value: "ok", domain: "example.com", path: "/", secure: true },
      { name: "root", value: "ADMINSECRET", domain: "admin.example.com", path: "/", secure: true },
    ];
    const saved = await h.server.send<any>("session_state_save", {}, 1);
    expect(saved.state.cookies.map((c: any) => c.name)).toEqual(["sid"]);
    expect(saved.note).toContain("Site rules are on");
  }, T);

  test("history, downloads, bookmarks and closed tabs", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    h.chrome.historyItems = [{ title: "Bank", url: BANK }, { title: "Example", url: "https://example.com/" }];
    h.chrome.downloads = [
      { id: 1, url: "https://cdn.test/s.pdf", referrer: BANK, filename: "statement.pdf" },
      { id: 2, url: "https://example.com/a.zip", filename: "a.zip" },
    ];
    h.chrome.bookmarks = [
      { id: "b1", parentId: "1", title: "Bank", url: BANK },
      { id: "b2", parentId: "1", title: "Example", url: "https://example.com/" },
      { id: "f1", parentId: "1", title: "Folder" },
    ];
    h.chrome.closedSessions = [
      { lastModified: 3, tab: { sessionId: "s1", url: BANK, title: "Bank" } },
      { lastModified: 2, window: { sessionId: "w1", tabs: [{ sessionId: "s2", url: BANK, title: "Bank" }, { sessionId: "s3", url: "https://example.com/", title: "Example" }] } },
      { lastModified: 1, tab: { sessionId: "s4", url: "https://example.com/x", title: "X" } },
    ];
    const lists = {
      history: await h.server.send<any>("history_search", { query: "" }),
      downloads: await h.server.send<any>("downloads_list", {}),
      found: await h.server.send<any>("bookmarks_search", { query: "" }),
      children: await h.server.send<any>("bookmarks_list", {}),
      sessions: await h.server.send<any>("sessions_recently_closed", {}),
    };
    expect(JSON.stringify(lists).toLowerCase()).not.toContain("bank");
    expect(Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.count]))).toEqual({ history: 1, downloads: 1, found: 2, children: 2, sessions: 2 });
    for (const l of Object.values(lists)) expect(l.note).toContain("Site rules are on");

    for (const [action, payload] of [
      ["history_delete", { url: BANK }],
      ["history_delete", { all: true }],
      ["history_delete", { startTime: 0 }],
      ["downloads_pause", { id: 1 }],
      ["downloads_resume", { id: 1 }],
      ["downloads_cancel", { id: 1 }],
      ["downloads_erase", { id: 1 }],
      ["bookmarks_remove", { id: "b1" }],
      ["bookmarks_add", { title: "x", url: BANK }],
      ["sessions_restore", {}], // the last one closed
      ["sessions_restore", { sessionId: "s1" }],
      ["sessions_restore", { sessionId: "s2" }],
      ["sessions_restore", { sessionId: "w1" }],
      ["sessions_restore", { sessionId: "nope" }],
      ["browsing_data_clear", { types: ["cache"] }],
      ["permissions_grant", { permission: "camera", origin: "https://www.bank.test" }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect({ action, payload, msg: await refused(h, action, payload) }).toMatchObject({ msg: expect.stringContaining("Site blocked in extension") });
    }
    expect(h.chrome.effects).toEqual([]);
    expect(h.chrome.contentSettings).toEqual([]);

    await h.server.send("downloads_cancel", { id: 2 });
    await h.server.send("history_delete", { url: "https://example.com/" });
    await h.server.send("bookmarks_remove", { id: "b2" });
    await h.server.send("sessions_restore", { sessionId: "s3" });
    expect(h.chrome.effects.map((e) => e.call)).toEqual(["downloads.cancel", "history.deleteUrl", "bookmarks.remove", "sessions.restore"]);
  }, T);

  test("without rules nothing is filtered or annotated", async () => {
    h = await ExtHarness.create();
    addTab(h, 2, BANK);
    h.chrome.cookies = [{ name: "sid", value: "v", domain: ".bank.test", path: "/", secure: true }];
    expect((await h.server.send<any[]>("tabs_list", {}))[1]).toEqual({ id: 2, title: "Title of 2", url: BANK, active: false, windowId: 1 });
    expect(Object.keys(await h.server.send<any>("cookies_list", {})).sort()).toEqual(["cookies", "count"]);
    await h.server.send("browsing_data_clear", { types: ["cache"] });
    expect(h.chrome.effects.map((e) => e.call)).toEqual(["browsingData.remove"]);
    expect(await h.server.send("perm_list", {})).toMatchObject({ siteRules: { mode: "block", active: false } });
  }, T);

  test("the agent learns which sites it may use, never which are blocked", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    expect((await h.server.send<any>("perm_list", {})).siteRules).toEqual({ mode: "block", active: true });
    await h.popup({ type: "mcp-sites-set", mode: "allow", add: "example.com" });
    expect((await h.server.send<any>("perm_list", {})).siteRules).toEqual({ mode: "allow", allow: ["example.com"] });
  }, T);
});

describe("capture", () => {
  const req = (x: ExtHarness, d: Record<string, unknown>) => {
    const full = { requestId: String(Math.random()), method: "GET", type: "xmlhttprequest", tabId: 1, ...d };
    x.chrome.events.beforeRequest.emit(full);
    x.chrome.events.requestCompleted.emit({ ...full, statusCode: 200 });
  };
  const urls = async (x: ExtHarness) => [...new Set((await x.server.send<any>("network_requests", {})).requests.map((r: any) => r.url))];

  test("block mode: neither requests of a blocked page nor requests to a blocked site are recorded", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    addTab(h, 2, "https://example.org/");
    h.chrome.navigate(2, BANK);
    await waitFor(() => h!.bg.state.blockedTabs.has(2), "tab 2 to count as blocked");
    req(h, { url: "https://api.example.com/a", initiator: "https://example.com" });
    req(h, { url: "https://www.bank.test/pixel", initiator: "https://example.com" });
    req(h, { url: "https://cdn.test/lib.js", initiator: "https://www.bank.test", tabId: 2 });
    req(h, { url: "https://cdn.test/in-frame.js", initiator: "https://frame.test", tabId: 2 }); // a frame inside the blocked page
    req(h, { url: BANK, type: "main_frame", tabId: 2 });
    h.chrome.events.requestError.emit({ requestId: "e1", url: "https://www.bank.test/gone", type: "image", tabId: 1, initiator: "https://example.com", error: "net::ERR_FAILED" });
    expect(await urls(h)).toEqual(["https://api.example.com/a"]);
    // Headers of a redirect that ends on a blocked site must not land in the first entry.
    h.chrome.events.beforeRequest.emit({ requestId: "r1", url: "https://example.com/go", method: "GET", type: "main_frame", tabId: 1 });
    h.chrome.api.webRequest.onSendHeaders.emit({ requestId: "r1", url: BANK, type: "main_frame", tabId: 1, requestHeaders: [{ name: "cookie", value: "BANKSECRET" }] });
    h.chrome.api.webRequest.onHeadersReceived.emit({ requestId: "r1", url: BANK, type: "main_frame", tabId: 1, statusCode: 200, responseHeaders: [{ name: "set-cookie", value: "BANKSECRET" }] });
    expect(JSON.stringify([...h.bg.state.networkMap.values()])).not.toContain("BANKSECRET");
    expect(JSON.stringify(h.server.networkEvents)).not.toContain("bank");
  }, T);

  test("allow mode: what an allowed page loads from elsewhere is recorded, other pages are not", async () => {
    h = await ExtHarness.create({ local: allow("example.com") });
    req(h, { url: "https://cdn.test/lib.js", initiator: "https://example.com" });
    req(h, { url: "https://example.com/", type: "main_frame" });
    req(h, { url: "https://other.test/", type: "main_frame", tabId: 3 });
    req(h, { url: "https://example.com/widget", initiator: "https://other.test", tabId: 3 });
    expect((await urls(h)).sort()).toEqual(["https://cdn.test/lib.js", "https://example.com/"]);
  }, T);

  test("a mock / spy session records nothing of a blocked site", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    const src = { tabId: 1 };
    const paused = (id: string, url: string, resourceType = "XHR") =>
      h!.chrome.events.debuggerEvent.emit(src, "Fetch.requestPaused", { requestId: id, resourceType, request: { url, method: "POST", headers: {}, postData: `body of ${id}` } });
    const finished = (id: string, url: string, type = "XHR") => {
      h!.chrome.events.debuggerEvent.emit(src, "Network.responseReceived", { requestId: id, type, response: { url, status: 200, mimeType: "text/plain" } });
      h!.chrome.events.debuggerEvent.emit(src, "Network.loadingFinished", { requestId: id });
    };
    h.chrome.cdpHandler = (c) => (c.method === "Network.getResponseBody" ? { body: `response of ${c.params.requestId}` } : undefined);
    const bodies = async () => (await h!.server.send<any>("network_bodies", {}, 1)).items.map((i: any) => i.url).sort();

    await h.server.send("network_mock_start", {}, 1);
    for (const f of [paused, finished]) {
      f("ok", "https://api.example.com/a");
      f("bank", "https://www.bank.test/pixel");
      f("bankdoc", BANK, "Document");
    }
    await waitFor(async () => (await bodies()).length === 2, "the recorded bodies");
    expect(await bodies()).toEqual(["https://api.example.com/a", "https://api.example.com/a"]);
    expect(h.chrome.cdpCalls("Network.getResponseBody").map((c) => c.params.requestId)).toEqual(["ok"]);

    // Mocked answers still apply; only their log entry is left out.
    await h.server.send("network_mock_route", { pattern: "*", action: "fulfill", body: "{}" }, 1);
    paused("m1", "https://api.example.com/m");
    paused("m2", "https://www.bank.test/m");
    await waitFor(() => h!.chrome.cdpCalls("Fetch.fulfillRequest").length === 2, "both requests to be answered");
    expect((await h.server.send<any>("network_requests", {})).requests.map((r: any) => r.url)).toEqual(["https://api.example.com/m"]);

    // "Only listed": what the page loads counts as the page's, other documents do not.
    await h.popup({ type: "mcp-sites-set", mode: "allow", add: "example.com" });
    await h.server.send("network_mock_clear", {}, 1);
    finished("cdn", "https://cdn.test/lib.js", "Script");
    finished("ad", "https://ads.test/frame", "Document");
    await waitFor(async () => (await bodies()).length === 1, "the script body");
    await sleep(30);
    expect(await bodies()).toEqual(["https://cdn.test/lib.js"]);
  }, T);

  test("tightening the rules drops what was recorded, here and in the server", async () => {
    h = await ExtHarness.create();
    req(h, { url: "https://www.bank.test/api", initiator: "https://www.bank.test" });
    await waitFor(() => h!.server.networkEvents.length === 2, "the events to reach the server");
    await h.popup({ type: "mcp-sites-set", add: "bank.test" });
    expect(await urls(h)).toEqual([]);
    await waitFor(() => h!.server.networkEvents.length === 0, "the server to drop its buffer");
    // Loosening keeps the log.
    req(h, { url: "https://example.com/a", initiator: "https://example.com" });
    await h.popup({ type: "mcp-sites-set", remove: "bank.test" });
    expect(await urls(h)).toEqual(["https://example.com/a"]);
  }, T);

  test("a blocked page gets no console or dialog hook, and its messages are dropped", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>", local: block("bank.test") });
    const hooks = () => h!.chrome.scripts.filter((s) => s.tabId === 1 && /^mcp(Page|Dialog)HookMain$/.test(String(s.func))).length;
    await h.server.send("page_text", {}, 1);
    await waitFor(() => hooks() > 0, "the page hooks");
    const n = hooks();
    h.chrome.navigate(1, BANK);
    await sleep(50);
    expect(hooks()).toBe(n);
    await h.server.send("dialog_policy", { accept: false });
    expect(hooks()).toBe(n);
    const sender = (url: string) => ({ id: h!.chrome.extensionId, tab: { id: 1 }, frameId: 0, url });
    h.chrome.events.runtimeMessage.emit({ type: "mcp-console", entry: { level: "log", text: "BANKSECRET" } }, sender(BANK), () => {});
    h.chrome.events.runtimeMessage.emit({ type: "mcp-console", entry: { level: "log", text: "fine" } }, sender("https://example.com/"), () => {});
    expect(h.bg.state.consoleLogs.map((e: any) => e.text)).toEqual(["fine"]);
  }, T);
});

describe("sessions on a tab that reaches a blocked site", () => {
  test("debugger sessions end and a tab audio recording is discarded", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>", local: block("bank.test") });
    const off = fakeOffscreen(h);
    addTab(h, 2, "https://example.org/");
    await h.server.send("network_mock_start", {}, 1);
    await h.server.send("emulation_viewport", { width: 500, height: 600 }, 1);
    await h.server.send("tab_audio_record_start", {}, 1);
    await h.server.send("tab_audio_record_start", {}, 2);
    h.chrome.navigate(1, BANK);
    await waitFor(() => h!.bg.state.fetchSessions.size + h!.bg.state.viewportSessions.size === 0, "the sessions to end");
    await waitFor(() => h!.chrome.debuggerOps.some((o) => o.op === "detach" && o.tabId === 1), "the debugger to detach");
    await waitFor(() => !off.recs.has(1), "the recording to be discarded");
    expect(off.recs.has(2)).toBe(true); // the other tab goes on
  }, T);

  test("a recording that was starting when the page moved there is discarded; one found on such a tab is not handed out", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>", local: block("bank.test") });
    const off = fakeOffscreen(h);
    let go!: () => void;
    off.hold(new Promise<void>((r) => (go = r)));
    const start = h.server.send("tab_audio_record_start", {}, 1);
    start.catch(() => {});
    await waitFor(() => h!.chrome.runtimeMessages.some((m: any) => m?.type === "mcp-offscreen-audio-start"), "the start to reach the offscreen document");
    h.chrome.navigate(1, BANK);
    await waitFor(() => h!.chrome.runtimeMessages.some((m: any) => m?.type === "mcp-offscreen-audio-list"), "the discard to look for recordings");
    go();
    expect((await rejectionOf(start)).message).toContain("Site blocked in extension");
    expect(off.recs.size).toBe(0);

    off.recs.set(1, { state: "recording", retrieved: false });
    expect(await refused(h, "tab_audio_record_stop", {})).toContain("Site blocked in extension");
    expect(off.recs.get(1)!.state).toBe("recording");
  }, T);

  test("a parked mock session is not resumed on a tab that shows a blocked site", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    await h.server.send("network_mock_start", {}, 1);
    await waitFor(() => (h!.store.session.mcpMock as unknown[])?.length === 1, "the session to be stored");
    h.restartWorker();
    h.chrome.tabs.get(1)!.url = BANK;
    await h.waitPaired();
    await waitFor(() => (h!.store.session.mcpMock as unknown[])?.length === 0, "the parked session to be dropped");
    expect(h.chrome.cdpCalls("Fetch.enable")).toEqual([]);
    expect(h.bg.state.fetchSessions.size).toBe(0);
  }, T);

  test("closed and replaced tabs", async () => {
    h = await ExtHarness.create({ local: block("bank.test") });
    addTab(h, 2, "https://example.org/");
    addTab(h, 3, "https://example.org/");
    for (const id of [2, 3]) h.chrome.navigate(id, BANK);
    await waitFor(() => h!.bg.state.blockedTabs.size === 2, "both tabs to count as blocked");
    h.chrome.events.tabReplaced.emit(20, 2);
    h.chrome.events.tabRemoved.emit(3, {});
    expect([...h.bg.state.blockedTabs]).toEqual([20]);
  }, T);

  test("blocking a site applies to the tabs that already show it", async () => {
    h = await ExtHarness.create({ html: "<p>hi</p>" });
    h.chrome.navigate(1, BANK);
    await h.server.send("emulation_viewport", { width: 500, height: 600 }, 1);
    await waitFor(() => h!.bg.state.agentTabs.has(1), "tab 1 to become an agent tab");
    await h.popup({ type: "mcp-sites-set", add: "bank.test" });
    await waitFor(() => h!.bg.state.viewportSessions.size === 0, "the session to end");
    await waitFor(() => h!.chrome.scripts.some((s) => s.func === "mcpHooksOffMain" && s.tabId === 1), "the hooks to be switched off");
    expect(await refused(h, "page_text", {}, 1)).toContain("Site blocked in extension");
    // A worker restart finds the blocked tab again.
    h.restartWorker();
    h.chrome.tabs.get(1)!.url = BANK; // (the harness starts every worker with its default tab)
    await h.waitPaired();
    await waitFor(() => h!.bg.state.blockedTabs.has(1), "tab 1 to count as blocked");
    await h.popup({ type: "mcp-sites-set", remove: "bank.test" });
    expect(h.bg.state.blockedTabs.size).toBe(0);
    expect(await h.server.send("page_text", {}, 1)).toMatchObject({ tabId: 1 });
  }, T);
});
