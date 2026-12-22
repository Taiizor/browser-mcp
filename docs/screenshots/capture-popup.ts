// Captures the popup screenshots of the docs (popup-*.png: 360x550 CSS px at 2x)
// and, on Windows, builds the store screenshots from them
// (generate-store-shots.ps1).
//
// Usage, from mcp-server/:
//   bun run browser:install     # once: Chrome for Testing (see CONTRIBUTING.md)
//   bun run docs:screenshots
//
// It opens the real extension/popup.html in a headless browser with a throwaway
// profile; only the background worker's answers are replaced by the demo data
// below. Clock, time zone, locale and animations are fixed and a file is only
// replaced when its picture changed, so an unchanged popup gives unchanged files. Fonts come from the system: run it on Windows to keep
// the look of the existing images.

import fs from "node:fs";
import path from "node:path";
import { E2eBrowser, findBrowser, sleep, until } from "../../mcp-server/test/helpers/e2e-browser.js";
import { EXTENSION_DIR, parsePermCats } from "../../mcp-server/test/helpers/unit-source-scan.js";

const HERE = import.meta.dir;
const VERSION: string = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, "manifest.json"), "utf8")).version;

// ---------- demo data (the mcp-* answers of extension/background.js) ----------
const HIGH_RISK = ["power", "cookies", "storage", "sessions", "clipboard", "browsing_data", "system"];
const cats = parsePermCats();
const standardOff = cats.filter((c) => HIGH_RISK.includes(c.id)).flatMap((c) => c.actions);

const NOW = Date.UTC(2026, 0, 15, 10, 25, 0);
const ago = (seconds: number) => NOW - seconds * 1000;

const entry = (id: number, secondsAgo: number, action: string, host: string, detail: string, durationMs: number, error: string | null = null) => ({
  id: String(id),
  time: ago(secondsAgo),
  action,
  host,
  detail,
  durationMs,
  ok: error === null,
  error,
  tabId: host ? 11 : null,
});

interface Demo {
  status: Record<string, unknown>;
  perms: { cats: typeof cats; disabled: string[]; requires: object; agentDisabled: string[] };
  sites: { mode: "block" | "allow"; block: string[]; allow: string[] };
  history: ReturnType<typeof entry>[];
}

const demo: Demo = {
  status: {
    bridgeConnected: true,
    port: 8765,
    activeTab: { id: 11, title: "GitHub", url: "https://github.com/" },
    extensionId: "hdhibkihdkndmfecegdnbpebolhokkbh", // the Edge Add-ons id
    paired: true,
    lastClose: null,
    pairState: "paired",
    serverVersion: VERSION,
    serverProtocol: 3,
    serverPid: 4242,
    hasKey: true,
    running: [
      { id: "9", action: "page_snapshot", tabId: 11, host: "github.com", startedAt: ago(4) },
      { id: "8", action: "page_wait", tabId: 12, host: "docs.anthropic.com", startedAt: ago(9) },
    ],
    agentTabs: [
      { id: 11, windowId: 1, title: "GitHub", host: "github.com", active: true },
      { id: 12, windowId: 1, title: "Documentation", host: "docs.anthropic.com", active: false },
    ],
  },
  perms: { cats, disabled: standardOff, requires: {}, agentDisabled: [] },
  sites: { mode: "block", block: [], allow: [] },
  history: [
    entry(7, 11, "dom_click", "github.com", "button[data-testid=star]", 84),
    entry(6, 23, "dom_type", "github.com", "#search-input · 18 chars", 412),
    entry(5, 32, "page_snapshot", "github.com", "", 236),
    entry(4, 61, "tab_navigate", "docs.anthropic.com", "github.com", 1290),
    entry(3, 86, "dom_click", "docs.anthropic.com", "text=Accept cookies", 15012, "Element not found: text=Accept cookies"),
    entry(2, 108, "page_text", "docs.anthropic.com", "", 97),
    entry(1, 115, "tabs_list", "", "", 6),
  ],
};

/** Runs in the popup before its own scripts. */
const answers = (d: Demo) => `(() => {
  const demo = ${JSON.stringify(d)};
  const replies = { "mcp-status": demo.status, "mcp-perms-get": demo.perms, "mcp-sites-get": demo.sites, "mcp-history-get": { history: demo.history } };
  Date.now = () => ${NOW};
  chrome.runtime.sendMessage = async (msg) => replies[msg && msg.type] || { ok: true };
})()`;

// ---------- capture ----------
interface Popup {
  click(selector: string): Promise<void>;
  evaluate(expression: string): Promise<unknown>;
}

/**
 * Whether two PNGs show the same picture. Now and then Chrome rounds the blending
 * of translucent layers (dialog backdrop, menu shadow) differently in a few
 * pixels; such a file must not count as changed. A real change either moves some
 * pixel by a lot (text, icons) or many pixels at all (a colour).
 */
function samePicture(a: string, b: string): Promise<boolean> {
  const pixels = async (base64: string) => {
    const img = new Image();
    img.src = `data:image/png;base64,${base64}`;
    await img.decode();
    const ctx = new OffscreenCanvas(img.width, img.height).getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, img.width, img.height).data;
  };
  return Promise.all([pixels(a), pixels(b)]).then(([x, y]) => {
    if (x.length !== y.length) return false;
    let differing = 0;
    for (let i = 0; i < x.length; i++) {
      const d = Math.abs(x[i] - y[i]);
      if (d > 48) return false;
      if (d > 0) differing++;
    }
    return differing < x.length * 0.001;
  });
}

async function capture(b: E2eBrowser, name: string, d: Demo, act?: (p: Popup) => Promise<void>): Promise<void> {
  const { targetId } = await b.cdp.send("Target.createTarget", { url: "about:blank" });
  const session = await b.attach(targetId);
  const cdp = (method: string, params: Record<string, unknown> = {}) => b.cdp.send(method, params, session);
  await cdp("Page.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 360, height: 550, deviceScaleFactor: 2, mobile: false });
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await cdp("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await cdp("Emulation.setLocaleOverride", { locale: "en-GB" }); // 24-hour times
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: answers(d) });
  await cdp("Page.navigate", { url: `chrome-extension://${b.extensionId}/popup.html` });
  // (Evaluating fails while the page is being replaced.)
  await until(() => b.evaluate(session, "document.querySelectorAll('#cats .cat').length > 0").catch(() => false), "the popup to render");
  await act?.({
    evaluate: (expression) => b.evaluate(session, expression),
    // Real input: a scripted click would draw keyboard focus rings.
    click: async (selector) => {
      const at = await b.evaluate<{ x: number; y: number }>(
        session,
        `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`
      );
      for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 548 }); // no hover state, no tooltip
    },
  });
  await sleep(500);
  const { data } = await cdp("Page.captureScreenshot", { format: "png" });
  const file = path.join(HERE, `${name}.png`);
  const before = fs.existsSync(file) ? fs.readFileSync(file, "base64") : "";
  // (Runs in the browser, which can decode PNGs.)
  const same = before !== "" && (await b.evaluate(session, `(${samePicture})(${JSON.stringify(before)}, ${JSON.stringify(data)})`));
  if (!same) fs.writeFileSync(file, Buffer.from(data, "base64"));
  await b.cdp.send("Target.closeTarget", { targetId });
  console.log(`${same ? "unchanged" : "saved"} ${name}.png`);
}

const executable = findBrowser();
if (!executable) {
  console.error("no browser to capture with: run `bun run browser:install` in mcp-server/ or set BROWSER_MCP_E2E_BROWSER");
  process.exit(1);
}

const b = await E2eBrowser.launch(executable);
try {
  await b.inWorker("chrome.storage.local.set({ mcpLang: 'en' })");
  await capture(b, "popup-permissions", demo);
  await capture(b, "popup-history", demo, (p) => p.click("#navHistory"));
  await capture(b, "popup-sites", { ...demo, sites: { mode: "block", block: ["payroll.example.com", "mail.example.com", "bank.example.com"], allow: [] } }, (p) =>
    p.click("#navSites")
  );
  await capture(b, "popup-settings", demo, (p) => p.click("#menuBtn"));
  await capture(b, "popup-confirm", demo, (p) => p.click('[data-profile="full"]'));
  await capture(b, "popup-notice", {
    ...demo,
    status: { ...demo.status, bridgeConnected: false, paired: false, pairState: "repair-offered", lastClose: { code: 4100, reason: "pair-declined" }, running: [] },
  });
  await capture(b, "popup-agent-off", { ...demo, perms: { ...demo.perms, disabled: [...standardOff, "dom_upload"], agentDisabled: ["dom_upload"] } }, async (p) => {
    await p.evaluate("(() => { const q = document.querySelector('#q'); q.value = 'dom_upload'; q.dispatchEvent(new Event('input', { bubbles: true })); })()");
  });
} finally {
  await b.close();
}

if (process.platform === "win32") {
  const store = Bun.spawnSync(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(HERE, "generate-store-shots.ps1")], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  process.exit(store.exitCode);
}
console.log("store screenshots not rebuilt: generate-store-shots.ps1 needs Windows");
process.exit(0);
