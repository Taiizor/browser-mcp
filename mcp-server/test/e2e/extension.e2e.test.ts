// The extension in a real, headless Chromium with the real server: what mocks
// cannot show (permissions of a fresh profile, trusted input, a worker that
// really dies, the offscreen document, the toolbar popup, site isolation).
//
// Run with `bun run test:e2e` after `bun run browser:install`. A plain
// `bun test` skips this file when no browser is installed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { E2eBrowser, findBrowser, sleep, until } from "../helpers/e2e-browser.js";

const executable = findBrowser();
if (!executable && process.env.BROWSER_MCP_E2E === "1") {
  throw new Error("no browser to test with: run `bun run browser:install` in mcp-server/ or set BROWSER_MCP_E2E_BROWSER");
}

const T = 60_000;

describe.skipIf(!executable)("extension in a real browser", () => {
  let b: E2eBrowser;
  let site: ReturnType<typeof Bun.serve>;
  const shop = (p = "/") => `http://shop.localhost:${site.port}${p}`;
  const bank = (p = "/") => `http://bank.localhost:${site.port}${p}`;
  const html = (body: string, headers: Record<string, string> = {}) => new Response(`<!doctype html>${body}`, { headers: { "content-type": "text/html", ...headers } });

  beforeAll(async () => {
    site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.hostname === "bank.localhost") return html("<title>My bank</title><p>SECRET BALANCE</p>", { "set-cookie": "sid=BANKSECRET; Path=/" });
        if (url.pathname === "/noisy") {
          return html(
            `<title>Noisy</title><script>
               console.log("while loading", { items: [1, 2], when: new Date(0) });
               console.warn("second");
               setTimeout(() => { throw new Error("boom"); }, 0);
             </script><img src="/missing.png"><iframe srcdoc="<script>console.log('in a frame')</script>"></iframe>
             <button id="more" onclick="console.log('after loading')">more</button>`
          );
        }
        if (url.pathname === "/missing.png") return new Response("", { status: 404 });
        if (url.pathname.startsWith("/steps/")) {
          return html(
            `<title>Steps</title><a id="next" href="${Number(url.pathname.slice(7)) + 1}">next</a> <a id="dead" href="http://127.0.0.1:1/">dead</a>
             <button id="route" onclick="history.pushState({}, '', '?route=' + history.length)">route</button>`
          );
        }
        if (url.pathname === "/framed") return html(`<title>Framed</title><h1>Around it</h1><iframe src="${bank("/widget")}"></iframe>`);
        return html(
          `<title>Shop</title>
           <button id="buy" onclick="this.textContent = 'trusted: ' + event.isTrusted; console.log('bought')">Buy</button>
           <input id="name" oninput="document.title = this.value">
           <a id="to-bank" href="${bank()}">bank</a>`,
          { "set-cookie": "cart=42; Path=/" }
        );
      },
    });
    b = await E2eBrowser.launch(executable!);
  }, T);

  afterAll(async () => {
    await b?.close();
    site?.stop(true);
  }, T);

  const text = async (args: Record<string, unknown> = {}) => (await b.mcp.call("page_text", args)).text;
  /** Opens a page of the shop in the active tab and waits for it (never the URL the tab already shows). */
  let visit = 0;
  const open = async (p = "/") => {
    const url = shop(`${p}?visit=${++visit}`);
    await b.tool("tab_navigate", { url });
    await b.tool("page_wait", { url, readyState: "complete", timeoutMs: 10_000 });
  };
  const activeTab = async () => (await b.tool<any[]>("tab_list")).find((t) => t.active)!;

  test("a fresh profile pairs on its own and starts with the Standard profile", async () => {
    const status = await b.tool("browser_status");
    expect(status).toMatchObject({ connected: true, pairedInstalls: 1 });
    const names = await b.mcp.listNames();
    expect(names).toContain("dom_click");
    for (const off of ["js_evaluate", "cookies_list", "storage_get", "clipboard_read", "history_search", "browsing_data_clear", "session_state_save"]) expect(names).not.toContain(off);
    expect(await b.toolError("cookies_list")).toContain("Permission disabled in extension: cookies_list");

    const popup = await b.openPopup();
    expect(await b.evaluate(popup, "document.querySelector('#profileSeg [aria-checked=true]').dataset.profile")).toBe("standard");
    await b.evaluate(popup, "setTimeout(() => window.close(), 0)");
  }, T);

  test("page tools work on a real page; trusted input is trusted", async () => {
    await open();
    expect((await b.mcp.call("page_snapshot")).text).toContain("Buy");
    await b.tool("dom_click", { selector: "#buy" });
    expect(await text()).toContain("trusted: false");
    await b.tool("trusted_click", { selector: "#buy" });
    expect(await text()).toContain("trusted: true");
    await b.tool("trusted_type", { selector: "#name", text: "Ada" });
    await until(async () => (await activeTab()).title === "Ada", "the typed text to reach the page");
    const shot = await b.mcp.call("page_screenshot");
    expect(shot.raw.content.some((c: any) => c.type === "image" && c.data.length > 1000)).toBe(true);
    await until(async () => (await b.tool("network_requests", { filter: shop() })).count > 0, "the page request to be recorded");
  }, T);

  test("network_bodies hides the Cookie header while cookies are switched off", async () => {
    const sent = async () => {
      const { items } = await b.tool("network_bodies", { filter: shop(), kind: "request" });
      return items.flatMap((i: any) => Object.entries(i.headers).filter(([k]) => k.toLowerCase() === "cookie").map(([, v]) => v));
    };
    const allowCookies = (on: boolean) => b.inWorker(`setDisabled(new Set([...disabledActions].filter((a) => a !== "cookies_list").concat(${on ? "[]" : '["cookies_list"]'})), true)`);
    await open(); // sets the cookie
    await b.tool("network_mock_start");
    await open();
    await until(async () => (await sent()).length > 0, "a request with a cookie");
    expect(new Set(await sent())).toEqual(new Set(["(hidden: cookies_list is switched off)"]));
    await allowCookies(true);
    expect(await sent()).toContain("cart=42");
    await allowCookies(false);
    expect(JSON.stringify(await sent())).not.toContain("cart=42");
    await b.tool("network_mock_stop");
  }, T);

  test("console output of an agent tab is captured, also after a navigation", async () => {
    const { id } = await activeTab();
    await b.tool("page_text", { tabId: id }); // an explicit tabId makes it an agent tab
    for (const _document of ["this one", "the next one"]) {
      await b.tool("console_clear");
      // The hook reaches a document shortly after it was committed, so a line logged while the
      // page is still loading can be missed: log until one arrives.
      await until(async () => {
        await b.tool("dom_click", { selector: "#buy", tabId: id });
        return (await b.tool("console_get", { tabId: id })).logs.some((l: any) => l.text.includes("bought"));
      }, "the console entry");
      await open();
    }
  }, T);

  test("includeEarlier: what a page logged while it loaded, also in a tab the agent never touched", async () => {
    const { targetId } = await b.cdp.send("Target.createTarget", { url: shop("/noisy") });
    const tab = await until(async () => (await b.tool<any[]>("tab_list")).find((t) => t.title === "Noisy"), "the user's tab");
    await sleep(500);
    expect((await b.tool("console_get", { tabId: tab.id })).count).toBe(0);

    const read = async () => (await b.tool("console_get", { tabId: tab.id, includeEarlier: true })).logs as Array<{ level: string; text: string }>;
    const first = await read();
    expect(first.filter((l) => l.level !== "error")).toMatchObject([
      { level: "log", text: expect.stringMatching(/^while loading \{"items":\[1,2\],"when":".*1970/) },
      { level: "warn", text: "second" },
    ]); // (nothing from the iframe)
    expect(first.some((l) => l.level === "error" && l.text.startsWith("Uncaught Error: boom"))).toBe(true);
    expect(first.some((l) => l.level === "error" && l.text.includes("/missing.png"))).toBe(true);
    expect(await b.inWorker(`agentTabs.has(${tab.id})`)).toBe(false);

    // Now with the page hook in place as well: every line once.
    await b.tool("page_text", { tabId: tab.id });
    await until(async () => {
      await b.tool("dom_click", { selector: "#more", tabId: tab.id });
      return (await b.tool("console_get", { tabId: tab.id })).count > 0;
    }, "the hook to record");
    const clicks = (l: { text: string }) => l.text === "after loading";
    const [hook, all] = [(await b.tool("console_get", { tabId: tab.id })).logs, await read()];
    expect(all.filter((l) => l.text.startsWith("while loading"))).toHaveLength(1);
    expect(all.filter(clicks).length).toBeGreaterThanOrEqual(hook.filter(clicks).length);
    expect((await read()).length).toBe(all.length);
    await b.cdp.send("Target.closeTarget", { targetId });
  }, T);

  test("tab_back and tab_forward take one step, also over pages without real input", async () => {
    // Chrome's own buttons skip every page the agent left by a script click or tab_navigate.
    const { id } = await b.tool("tab_create", { url: shop("/steps/1") });
    const at = async (path: string) => {
      await until(async () => {
        const t = (await b.tool<any[]>("tab_list")).find((x) => x.id === id);
        return t?.url === shop(path) && (await b.inWorker(`chrome.tabs.get(${id}).then((t) => t.status)`)) === "complete";
      }, `the tab to show ${path}`);
    };
    await at("/steps/1");
    expect(await b.toolError("tab_back", { tabId: id })).toContain("Nothing to go back to");
    await b.tool("dom_click", { selector: "#next", tabId: id });
    await at("/steps/2");
    await b.tool("tab_navigate", { url: shop("/steps/3"), tabId: id });
    await at("/steps/3");
    for (const n of [3, 4]) {
      await b.tool("dom_click", { selector: "#route", tabId: id }); // the routes of a web app
      await at(`/steps/3?route=${n}`);
    }
    for (const [tool, path] of [
      ["tab_back", "/steps/3?route=3"],
      ["tab_back", "/steps/3"],
      ["tab_back", "/steps/2"],
      ["tab_back", "/steps/1"],
      ["tab_forward", "/steps/2"],
      ["tab_forward", "/steps/3"],
    ]) {
      await b.tool(tool, { tabId: id });
      await at(path);
    }

    // No script runs on an error page.
    await b.tool("dom_click", { selector: "#dead", tabId: id });
    await until(async () => (await b.toolError("page_text", { tabId: id }).catch(() => "")).includes("error page"), "the error page");
    await b.tool("tab_back", { tabId: id });
    await at("/steps/3");
    expect(await b.inWorker(`dbgTabs.get(${id}).attached`)).toBe(false);
    await b.tool("tab_close", { tabId: id });
  }, T);

  test("the offscreen document can be created and answers", async () => {
    // (Stopping without a recording needs it and touches neither audio nor the clipboard.)
    expect(await b.toolError("tab_audio_record_stop")).toContain("No active tab audio recording");
  }, T);

  test("the service worker dies and comes back with its state", async () => {
    const { id } = await activeTab();
    await b.inWorker("changeSites({ add: 'kept.example' })");
    await b.killWorker();
    // Any browser event wakes a new worker; it reconnects without pairing again.
    const { targetId } = await b.cdp.send("Target.createTarget", { url: shop("/wake") });
    await until(() => b.inWorker("paired"), "the new worker to reconnect", 40_000);
    await b.cdp.send("Target.closeTarget", { targetId });
    expect(b.bridge.status().pairedInstalls).toBe(1);
    expect(await b.inWorker(`stateReady.then(() => [sitesPayload().block, agentTabs.has(${id})])`)).toEqual([["kept.example"], true]);
    expect(await b.mcp.listNames()).not.toContain("js_evaluate");
    expect(await text({ tabId: id })).toContain("Buy");
    await b.inWorker("changeSites({ remove: 'kept.example' })");
  }, T);

  describe("site rules", () => {
    test("the user blocks a site in the popup", async () => {
      const popup = await b.openPopup();
      await b.evaluate(popup, "document.querySelector('#navSites').click()");
      await b.evaluate(popup, "document.querySelector('#siteInput').focus()");
      await b.cdp.send("Input.insertText", { text: bank("/login") }, popup); // a pasted URL
      await b.evaluate(popup, "document.querySelector('#siteAdd').click()");
      await until(() => b.evaluate(popup, "document.querySelector('#siteList .site-host')?.textContent === 'bank.localhost'"), "the entry to be listed");
      await b.evaluate(popup, "setTimeout(() => window.close(), 0)");
      expect(await b.inWorker("chrome.storage.local.get('mcpSites')")).toEqual({ mcpSites: { mode: "block", block: ["bank.localhost"], allow: [] } });
    }, T);

    test("the agent can neither open nor read it, also not in the user's own tab", async () => {
      expect(await b.toolError("tab_create", { url: bank() })).toContain("Site blocked in extension");
      const { targetId } = await b.cdp.send("Target.createTarget", { url: bank() });
      const listed = await until(async () => (await b.tool<any[]>("tab_list")).find((t) => t.blocked), "the blocked tab to be listed");
      expect(listed).toMatchObject({ title: "", url: "" });
      for (const [tool, args] of [["page_text", {}], ["page_screenshot", {}], ["trusted_key", { key: "Enter" }], ["tab_close", {}]] as Array<[string, object]>) {
        const err = await b.toolError(tool, { ...args, tabId: listed.id });
        expect(err).toContain("Site blocked in extension");
        expect(err).not.toContain("bank");
      }
      await b.cdp.send("Target.closeTarget", { targetId });
      await until(async () => !(await b.tool<any[]>("tab_list")).some((t) => t.blocked), "the user's tab to close");
    }, T);

    test("a link leads there: nothing can be read, the agent can go back", async () => {
      await open();
      const { id } = await activeTab();
      // No script and no debugger there, so only Chrome's own button: it skips a page without real input.
      await b.tool("dom_click", { selector: "#to-bank", tabId: id });
      await until(() => b.inWorker(`blockedTabs.has(${id})`), "the blocked page to commit");
      expect(await b.toolError("tab_forward", { tabId: id })).toContain("Site blocked in extension");
      await b.tool("tab_navigate", { url: shop(), tabId: id });
      await until(async () => !(await b.inWorker(`blockedTabs.has(${id})`)), "the tab to leave");
      await open();
      await b.tool("trusted_click", { selector: "#to-bank", tabId: id });
      await until(() => b.inWorker(`blockedTabs.has(${id})`), "the blocked page to commit");
      expect(await b.toolError("page_text", { tabId: id })).toContain("Site blocked in extension");
      await b.tool("tab_back", { tabId: id });
      await until(async () => !(await b.tool<any[]>("tab_list")).find((t) => t.id === id)?.blocked, "the tab to be back");
      expect(await text({ tabId: id })).toContain("Buy");
    }, T);

    test("a frame of the blocked site inside an allowed page stays out of reach", async () => {
      await open("/framed");
      const { frames } = await until(async () => {
        const r = await b.tool("frame_list");
        return r.frames.length === 2 && r.frames.some((f: any) => f.blocked) && r;
      }, "the frame to load");
      const inner = frames.find((f: any) => f.frameId !== 0);
      expect(inner).toMatchObject({ url: "", blocked: true });
      expect(await b.toolError("frame_focus", { frameId: inner.frameId })).toContain("Site blocked in extension");
      expect(await text()).toContain("Around it");
      expect((await b.mcp.call("page_snapshot")).text).not.toContain("SECRET");
      await sleep(300);
      expect(JSON.stringify(await b.tool("network_requests", { limit: 500 }))).not.toContain("bank.localhost");
    }, T);

    test("cookies, history and code results leave it out even with every switch on", async () => {
      await b.inWorker("setDisabled(new Set(), true)");
      await until(async () => (await b.mcp.listNames()).includes("cookies_list"), "the tools to be listed");
      expect(await b.inWorker("chrome.cookies.getAll({ domain: 'bank.localhost' }).then((c) => c.length)")).toBeGreaterThan(0);
      const cookies = await b.tool("cookies_list");
      expect(cookies.cookies.map((c: any) => c.name)).toContain("cart");
      expect(JSON.stringify(cookies)).not.toContain("BANKSECRET");
      expect(await b.toolError("cookies_get", { url: bank(), name: "sid" })).toContain("Site blocked in extension");
      expect(JSON.stringify(await b.tool("history_search", { query: "" }))).not.toContain("bank.localhost");

      await open();
      const err = await b.toolError("js_evaluate", { expression: `location.href = ${JSON.stringify(bank())}; await new Promise((r) => setTimeout(r, 5000)); document.body.innerText` });
      expect(err).not.toContain("SECRET BALANCE");
      await until(async () => (await activeTab()).blocked, "the page to move to the blocked site");
      expect(await b.toolError("js_evaluate", { expression: "document.body.innerText" })).toContain("Site blocked in extension");
    }, T);
  });
});
