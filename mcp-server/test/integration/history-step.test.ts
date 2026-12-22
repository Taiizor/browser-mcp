// tab_back / tab_forward of the REAL extension/background.js: one step of the
// page's own history, the debugger where no script runs, the toolbar buttons
// where neither is possible. How Chrome steps is shown by
// test/e2e/extension.e2e.test.ts.

import { afterEach, describe, expect, test } from "bun:test";
import { ExtHarness, rejectionOf, sleep } from "../helpers/ext-harness.js";

const T = 20_000;
const URL_A = "https://example.com/a";

let h: ExtHarness;
afterEach(async () => {
  await h?.close();
});

const isStep = (d: any) => d.func?.name === "historyStepInPage";
const steps = () => h.chrome.scripts.filter((s) => s.func === "historyStepInPage");
const toolbar = () => h.chrome.effects.map((e) => e.call);

/** Answers the injected step; other scripts (page hooks) get the default reply. */
function page(answer: (delta: number, details: any) => unknown): void {
  h.chrome.scriptHandler = (d) => (isStep(d) ? answer(d.args[0], d) : undefined);
}
const reply = (result: unknown) => [{ frameId: 0, result }];
const refuse = (msg = "Frame with ID 0 is showing error page") => {
  throw new Error(msg);
};
const before = (tabId = 1, frameId = 0) => h.chrome.events.navBefore.emit({ tabId, frameId, url: URL_A });

/** The debugger's view of the tab's history. */
function entries(currentIndex: number, ids: number[]): void {
  h.chrome.cdpHandler = (c) => (c.method === "Page.getNavigationHistory" ? { currentIndex, entries: ids.map((id) => ({ id, url: URL_A })) } : undefined);
}
const jumps = () => h.chrome.cdpCalls("Page.navigateToHistoryEntry", 1).map((c) => c.params.entryId);

const expectNoListeners = () => {
  const { navBefore, navHistoryState, navFragment } = h.chrome.events;
  expect([navBefore, navHistoryState, navFragment].map((e) => e.listeners.length)).toEqual([0, 0, 0]);
};

describe("in the page", () => {
  test("one step back and forward, without the debugger and the toolbar buttons", async () => {
    h = await ExtHarness.create();
    page(() => {
      setTimeout(before, 5);
      return reply({ sure: false, length: 3 });
    });
    expect(await h.server.send("tab_back", {}, 1)).toEqual({ ok: true, id: 1 });
    expect(await h.server.send("tab_forward", {})).toEqual({ ok: true, id: 1 }); // the active tab
    expect(steps().map((s) => [s.tabId, s.args![0], s.world])).toEqual([[1, -1, undefined], [1, 1, undefined]]);
    expect(h.chrome.debuggerOps).toEqual([]);
    expect(toolbar()).toEqual([]);
    expectNoListeners();
  }, T);

  test("a step inside a document counts, in the page and in a frame", async () => {
    h = await ExtHarness.create();
    const { navHistoryState, navFragment } = h.chrome.events;
    for (const emit of [
      () => navHistoryState.emit({ tabId: 1, frameId: 0, url: URL_A, transitionQualifiers: ["forward_back"] }),
      () => navFragment.emit({ tabId: 1, frameId: 0, url: URL_A, transitionQualifiers: ["forward_back"] }),
      () => navHistoryState.emit({ tabId: 1, frameId: 7, url: URL_A, transitionQualifiers: [] }),
      () => navFragment.emit({ tabId: 1, frameId: 7, url: URL_A, transitionQualifiers: [] }),
      () => before(1, 7),
    ]) {
      page(() => {
        setTimeout(emit, 5);
        return reply({ sure: false, length: 2 });
      });
      expect(await h.server.send("tab_back", {}, 1)).toMatchObject({ ok: true });
    }
  }, T);

  test("the page knows that there is an entry: no start has to be seen", async () => {
    h = await ExtHarness.create();
    page(() => reply({ sure: true, length: 2 }));
    expect(await h.server.send("tab_back", {}, 1)).toMatchObject({ ok: true });
  }, T);

  test("the end of the history is an error, whatever else moves meanwhile", async () => {
    h = await ExtHarness.create();
    page(() => reply({ sure: false, length: 1 }));
    const t0 = Date.now();
    expect((await rejectionOf(h.server.send("tab_back", {}, 1))).message).toEndWith("Nothing to go back to: the tab shows the first page of its history");
    expect(Date.now() - t0).toBeLessThan(1000); // known at once

    page(() => {
      setTimeout(() => {
        before(2); // another tab
        h.chrome.events.navHistoryState.emit({ tabId: 1, frameId: 0, url: URL_A, transitionQualifiers: [] }); // replaceState
      }, 5);
      return reply({ sure: false, length: 3 });
    });
    expect((await rejectionOf(h.server.send("tab_forward", {}, 1))).message).toContain("Nothing to go forward to: the tab shows the last page of its history (or ");
    expect(toolbar()).toEqual([]);
    expect(h.chrome.debuggerOps).toEqual([]);
    expectNoListeners();
  }, T);

  test("the answer got lost with the document: the step was taken, no second one", async () => {
    h = await ExtHarness.create();
    entries(1, [11, 12]);
    page(() => {
      before();
      refuse("Frame with ID 0 was removed.");
    });
    expect(await h.server.send("tab_back", {}, 1)).toMatchObject({ ok: true });
    expect(h.chrome.debuggerOps).toEqual([]);
    expect(toolbar()).toEqual([]);
  }, T);
});

describe("where no script runs", () => {
  test("an error page: the debugger takes the step and lets go of the tab", async () => {
    h = await ExtHarness.create();
    page(() => refuse());
    entries(1, [11, 12, 13]);
    expect(await h.server.send("tab_back", {}, 1)).toEqual({ ok: true, id: 1 });
    expect(await h.server.send("tab_forward", {}, 1)).toEqual({ ok: true, id: 1 });
    expect(jumps()).toEqual([11, 13]);
    expect(h.chrome.debuggerOps.map((o) => o.op)).toEqual(["attach", "detach", "attach", "detach"]);

    entries(0, [11]);
    expect((await rejectionOf(h.server.send("tab_back", {}, 1))).message).toContain("Nothing to go back to");
    expect((await rejectionOf(h.server.send("tab_forward", {}, 1))).message).toContain("Nothing to go forward to");
    expect(jumps()).toHaveLength(2);
    expect(toolbar()).toEqual([]);
  }, T);

  test("a page that does not answer: the debugger takes the step, the late script none", async () => {
    h = await ExtHarness.create();
    let details: any;
    page((_delta, d) => {
      details = d;
      setTimeout(() => before(1, 7), 5); // a frame that navigates on its own is no step
      return new Promise(() => {});
    });
    entries(1, [11, 12]);
    expect(await h.server.send("tab_back", {}, 1)).toMatchObject({ ok: true });
    expect(jumps()).toEqual([11]);
    // (It would throw here if it touched the history: there is no page.)
    expect(details.func(...details.args)).toBeNull();
  }, T);

  test("a page closed to the debugger too: the toolbar buttons, and what to do when they skip", async () => {
    h = await ExtHarness.create();
    page(() => refuse("Cannot access a chrome:// URL"));
    h.chrome.api.debugger.attach = async () => {
      throw new Error("Cannot access a chrome:// URL");
    };
    expect(await h.server.send("tab_back", {}, 1)).toMatchObject({ ok: true });
    expect(await h.server.send("tab_forward", {}, 1)).toMatchObject({ ok: true });
    expect(toolbar()).toEqual(["tabs.goBack", "tabs.goForward"]);

    h.chrome.api.tabs.goBack = async () => {
      throw new Error("Cannot find a next page in history.");
    };
    expect((await rejectionOf(h.server.send("tab_back", {}, 1))).message).toMatch(/cannot go back from this page.*Use tab_navigate instead/);
    h.chrome.api.tabs.goBack = async () => {
      throw new Error("Tabs cannot be edited right now");
    };
    expect((await rejectionOf(h.server.send("tab_back", {}, 1))).message).toContain("Tabs cannot be edited right now");
  }, T);

  test("the debugger fails after it attached: that error, and no other attempt", async () => {
    h = await ExtHarness.create();
    page(() => refuse());
    h.chrome.cdpHandler = (c) => {
      if (c.method === "Page.getNavigationHistory") throw new Error("Detached while handling command.");
      return undefined;
    };
    expect((await rejectionOf(h.server.send("tab_back", {}, 1))).message).toContain("Detached while handling command");
    expect(toolbar()).toEqual([]);
  }, T);
});

test("a blocked page gets no script and no debugger", async () => {
  h = await ExtHarness.create({ local: { mcpSites: { mode: "block", block: ["bank.test"], allow: [] } } });
  page(() => reply({ sure: true, length: 2 }));
  await h.server.send("tab_back", {}, 1);
  const seen = { scripts: h.chrome.scripts.length, steps: steps().length };
  h.chrome.navigate(1, "https://www.bank.test/account");
  await sleep(50);
  expect(await h.server.send("tab_back", {}, 1)).toMatchObject({ ok: true });
  expect(toolbar()).toEqual(["tabs.goBack"]);
  expect((await rejectionOf(h.server.send("tab_forward", {}, 1))).message).toContain("Site blocked in extension");

  h.chrome.api.tabs.goBack = async () => {
    throw new Error("Cannot find a next page in history.");
  };
  const { message } = await rejectionOf(h.server.send("tab_back", {}, 1));
  expect(message).toContain("Use tab_navigate instead");
  expect(message).not.toContain("bank");
  expect({ scripts: h.chrome.scripts.length, steps: steps().length }).toEqual(seen);
  expect(h.chrome.debuggerOps).toEqual([]);
}, T);
