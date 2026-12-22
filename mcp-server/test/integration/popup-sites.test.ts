// The popup's Sites tab (extension/popup.js): modes, adding and removing
// entries, the one-click entry for the current tab, errors and focus. What the
// rules do is background.js's business (test/integration/site-rules.test.ts).

import { afterEach, describe, expect, test } from "bun:test";
import { localeText, PopupPage, type PopupOptions } from "../helpers/popup-dom.js";

const EN = localeText("en");
const tab = (url: string) => ({ activeTab: { id: 1, title: "x", url } });

let p: PopupPage | null = null;
afterEach(async () => {
  await p?.close();
  p = null;
});

async function openSites(opts: PopupOptions = {}): Promise<PopupPage> {
  p = await PopupPage.open(opts);
  await p.click("#navSites");
  return p;
}

const hosts = (x: PopupPage) => x.$$("#siteList .site-host").map((n) => n.textContent);
const checkedMode = (x: PopupPage) => x.$$("#siteModeSeg [role=radio]").filter((b) => b.getAttribute("aria-checked") === "true").map((b) => b.getAttribute("data-site-mode"));

async function submit(x: PopupPage, value: string): Promise<void> {
  x.$("#siteInput").value = value;
  x.$("#siteForm").dispatchEvent(new x.window.Event("submit", { bubbles: true, cancelable: true }));
  await x.settle();
}

describe("tabs", () => {
  test("three tabs: one selected and in the tab order, arrow keys wrap around", async () => {
    p = await PopupPage.open();
    const state = () => p!.$$(".tab-nav [role=tab]").map((b) => [b.id, b.getAttribute("aria-selected"), b.tabIndex]);
    const panes = () => ["#panePerms", "#paneSites", "#paneHistory"].filter((s) => p!.visible(s));
    expect(state()).toEqual([["navPerms", "true", 0], ["navSites", "false", -1], ["navHistory", "false", -1]]);
    p.$("#navPerms").focus();
    for (const [key, id, pane] of [
      ["ArrowRight", "navSites", "#paneSites"],
      ["ArrowRight", "navHistory", "#paneHistory"],
      ["ArrowRight", "navPerms", "#panePerms"],
      ["ArrowLeft", "navHistory", "#paneHistory"],
    ]) {
      await p.key(key);
      expect(p.document.activeElement.id).toBe(id);
      expect(panes()).toEqual([pane]);
      expect(state().filter((s) => s[1] === "true")).toEqual([[id, "true", 0]]);
    }
  });
});

describe("site rules", () => {
  test("no rules: the default mode, an explanation and no badge", async () => {
    const x = await openSites();
    expect(checkedMode(x)).toEqual(["block"]);
    expect(x.text("#siteDesc")).toBe(EN.sitesDescBlock);
    expect(x.text("#siteList")).toBe(EN.sitesEmptyBlock);
    expect(x.visible("#sitesBadge")).toBe(false);
    expect(x.visible("#siteCurrent")).toBe(false); // no page open
  });

  test("adding and removing entries keeps the focus in reach", async () => {
    const x = await openSites({ sites: { block: ["a.test", "b.test", "c.test"] } });
    expect(hosts(x)).toEqual(["c.test", "b.test", "a.test"]);
    expect(x.text("#sitesBadge")).toBe("3");

    await submit(x, "Bank.test");
    expect(x.sentOf("mcp-sites-set").at(-1)).toEqual({ type: "mcp-sites-set", add: "Bank.test" });
    expect(hosts(x)[0]).toBe("bank.test");
    expect(x.$("#siteInput").value).toBe("");
    expect(x.document.activeElement.id).toBe("siteInput");

    const remove = (host: string) => x.$$("#siteList .icon-btn").find((b) => b.getAttribute("aria-label") === `Remove ${host}`);
    await x.click(remove("b.test"));
    expect(hosts(x)).toEqual(["bank.test", "c.test", "a.test"]);
    expect(x.document.activeElement.getAttribute("aria-label")).toBe("Remove a.test");
    for (const h of ["a.test", "c.test", "bank.test"]) await x.click(remove(h));
    expect(x.document.activeElement.id).toBe("siteInput");
    expect(x.visible("#sitesBadge")).toBe(false);
  });

  test("a wrong entry is explained at the field and cleared by typing", async () => {
    const x = await openSites();
    expect(x.$("#siteInput").getAttribute("aria-invalid")).toBe("false");
    await submit(x, "not a site");
    expect(x.text("#siteErr")).toBe(EN.sitesErrInvalid);
    expect(x.$("#siteErr").getAttribute("aria-live")).toBe("polite");
    expect(x.$("#siteInput").getAttribute("aria-invalid")).toBe("true");
    expect(x.$("#siteInput").getAttribute("aria-describedby")).toBe("siteErr");
    expect(x.$("#siteInput").value).toBe("not a site"); // kept, to be corrected
    expect(x.document.activeElement.id).toBe("siteInput");
    x.$("#siteInput").dispatchEvent(new x.window.Event("input", { bubbles: true }));
    expect(x.text("#siteErr")).toBe("");
    expect(x.$("#siteInput").getAttribute("aria-invalid")).toBe("false");
    expect(x.$("#siteInput").hasAttribute("aria-describedby")).toBe(false);

    x.handlers["mcp-sites-set"] = () => ({ ok: false, error: "full", sites: { mode: "block", block: [], allow: [] } });
    await submit(x, "a.test");
    expect(x.text("#siteErr")).toBe(EN.sitesErrFull.replace("{n}", "500"));
    x.handlers["mcp-sites-set"] = () => undefined;
    await submit(x, "a.test");
    expect(x.text("#siteErr")).toBe(EN.sitesErrFailed);
  });

  test("modes: one list each; an empty allow list is flagged", async () => {
    const x = await openSites({ sites: { block: ["bank.test"] } });
    await x.click('[data-site-mode="allow"]');
    expect(x.sentOf("mcp-sites-set").at(-1)).toEqual({ type: "mcp-sites-set", mode: "allow" });
    expect(checkedMode(x)).toEqual(["allow"]);
    expect(x.text("#siteDesc")).toBe(EN.sitesDescAllow);
    expect(x.text("#siteList")).toBe(EN.sitesEmptyAllow);
    expect(x.$("#siteList .site-empty").classList.contains("warn")).toBe(true);
    expect([x.visible("#sitesBadge"), x.text("#sitesBadge")]).toEqual([true, "0"]);
    // The chosen mode again changes nothing; arrow keys only move the focus.
    const sent = x.sentOf("mcp-sites-set").length;
    await x.click('[data-site-mode="allow"]');
    await x.key("ArrowLeft");
    expect(x.document.activeElement.getAttribute("data-site-mode")).toBe("block");
    expect(x.sentOf("mcp-sites-set")).toHaveLength(sent);
    await x.click('[data-site-mode="block"]');
    expect(hosts(x)).toEqual(["bank.test"]);
  });

  test("the current tab's site is one click away until it is covered", async () => {
    const x = await openSites({ status: tab("https://www.shop.test/cart?id=1") });
    expect(x.text("#siteCurrent")).toBe("Block shop.test");
    await x.click("#siteCurrent");
    expect(hosts(x)).toEqual(["shop.test"]);
    expect(x.visible("#siteCurrent")).toBe(false);
    expect(x.document.activeElement.id).toBe("siteInput");

    await x.click('[data-site-mode="allow"]');
    expect(x.text("#siteCurrent")).toBe("Allow shop.test");
    for (const [url, label] of [
      ["https://mail.shop.test/", "Allow mail.shop.test"],
      ["http://localhost:3000/", "Allow localhost"],
      ["chrome://extensions/", null],
    ] as Array<[string, string | null]>) {
      x.status = { ...x.status, ...tab(url) };
      await x.advance(1100);
      expect({ url, label: x.visible("#siteCurrent") ? x.text("#siteCurrent") : null }).toEqual({ url, label });
    }
  });

  test("follows changes made elsewhere and the popup language", async () => {
    const x = await openSites();
    x.sites = { mode: "allow", block: [], allow: ["docs.test"] };
    await x.storageWrite({ mcpSites: x.sites });
    expect(hosts(x)).toEqual(["docs.test"]);
    expect(checkedMode(x)).toEqual(["allow"]);
    await x.click('.lang-item[data-val="tr"]');
    await x.until(() => x.text("#siteDesc") === localeText("tr").sitesDescAllow, "the Turkish explanation");
    expect(x.$("#siteList .icon-btn").getAttribute("aria-label")).toBe("docs.test sitesini kaldır");
  });
});
