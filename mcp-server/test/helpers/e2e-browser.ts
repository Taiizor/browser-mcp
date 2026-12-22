// A real Chromium with the real extension for the e2e tests: a headless Chrome
// for Testing with a throwaway profile, driven over CDP, whose extension dials
// a real ExtensionBridge on a free port. Nothing touches the developer's own
// browser, config directory, clipboard or the default bridge port.
//
// Branded Chrome ignores --load-extension, so the tests need Chrome for Testing
// (or Chromium): `bun run browser:install` puts one into mcp-server/.browsers,
// BROWSER_MCP_E2E_BROWSER names another executable.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExtensionBridge } from "../../src/bridge.js";
import { connectMcp, type McpHandle } from "./ext-mcp.js";

const MCP_ROOT = path.resolve(import.meta.dir, "../..");
const EXTENSION_DIR = path.resolve(MCP_ROOT, "../extension");

/** The executable to test with, or null when none is installed. */
export function findBrowser(): string | null {
  const named = process.env.BROWSER_MCP_E2E_BROWSER;
  if (named) {
    if (!fs.existsSync(named)) throw new Error(`BROWSER_MCP_E2E_BROWSER does not exist: ${named}`);
    return named;
  }
  const root = path.join(MCP_ROOT, ".browsers", "chrome");
  const inside = {
    win32: "chrome-win*/chrome.exe",
    darwin: "chrome-mac-*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    linux: "chrome-linux*/chrome",
  }[process.platform as string];
  if (!inside || !fs.existsSync(root)) return null;
  const found = [...new Bun.Glob(`*/${inside}`).scanSync({ cwd: root, absolute: true })];
  return found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? null;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Polls get() until it returns something truthy, and returns that. */
export async function until<T>(get: () => T | Promise<T>, what: string, timeoutMs = 15_000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  for (;;) {
    const v = await get();
    if (v) return v as NonNullable<T>;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

export interface Target {
  targetId: string;
  type: string;
  url: string;
}

/** Minimal CDP client on the browser endpoint (flat sessions). */
class Cdp {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data));
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(`CDP: ${m.error.message}`));
      else p.resolve(m.result);
    });
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("CDP: connection closed"));
      this.pending.clear();
    });
  }

  static async connect(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`cannot connect to ${url}`)), { once: true });
    });
    return new Cdp(ws);
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

export class E2eBrowser {
  private readonly closers: Array<() => unknown> = [];
  readonly serverLog: string[] = [];
  bridge!: ExtensionBridge;
  mcp!: McpHandle;
  cdp!: Cdp;
  /** Id of the extension under test (Chrome brings service workers of its own component extensions). */
  extensionId = "";
  private worker: { targetId: string; sessionId: string } | null = null;

  private constructor(private readonly root: string) {}

  /** Starts the bridge and the browser; resolves once the extension has paired. */
  static async launch(executable: string): Promise<E2eBrowser> {
    const b = new E2eBrowser(fs.mkdtempSync(path.join(os.tmpdir(), "bmcp-e2e-")));
    try {
      await b.start(executable);
    } catch (e) {
      const log = b.serverLog.slice(-20).join("\n");
      await b.close();
      throw new Error(`${e instanceof Error ? e.message : e}\nserver log:\n${log}`);
    }
    return b;
  }

  private async start(executable: string): Promise<void> {
    const dir = (name: string) => {
      const d = path.join(this.root, name);
      fs.mkdirSync(d);
      return d;
    };
    this.bridge = new ExtensionBridge(0, {
      configDir: dir("config"),
      env: {},
      autoLaunch: false,
      exitOnAddrInUse: false,
      log: (l) => this.serverLog.push(l),
    });
    this.closers.push(() => this.bridge.close());
    await this.bridge.ready();

    // The extension as shipped, except for the port it dials first.
    const ext = path.join(this.root, "extension");
    fs.cpSync(EXTENSION_DIR, ext, { recursive: true });
    const bg = path.join(ext, "background.js");
    const src = fs.readFileSync(bg, "utf8");
    const line = "let currentPort = 8765;";
    if (src.split(line).length !== 2) throw new Error(`background.js no longer contains "${line}" once: teach e2e-browser.ts the new form`);
    fs.writeFileSync(bg, src.replace(line, `let currentPort = ${this.bridge.port};`));

    const profile = dir("profile");
    const proc = Bun.spawn(
      [
        executable,
        "--headless=new",
        `--user-data-dir=${profile}`,
        `--disable-extensions-except=${ext}`,
        `--load-extension=${ext}`,
        "--remote-debugging-port=0",
        "--window-size=1280,900",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--mute-audio",
        // CI runners (containers, AppArmor) do not allow Chrome's own sandbox.
        ...(process.platform === "linux" ? ["--no-sandbox"] : []),
        "about:blank",
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" }
    );
    this.closers.push(async () => {
      proc.kill();
      await Promise.race([proc.exited, sleep(5000)]);
    });
    const portFile = path.join(profile, "DevToolsActivePort");
    const [port, wsPath] = await until(
      () => {
        if (proc.exitCode !== null) throw new Error(`the browser exited with code ${proc.exitCode}`);
        const lines = fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8").trim().split("\n") : [];
        return lines.length === 2 ? lines : null;
      },
      "the browser to open its DevTools port",
      30_000
    );
    this.cdp = await Cdp.connect(`ws://127.0.0.1:${port}${wsPath}`);
    this.closers.push(async () => {
      await Promise.race([this.cdp.send("Browser.close").catch(() => {}), sleep(3000)]);
      this.cdp.close();
    });
    await until(() => this.bridge.connected, "the extension to pair with the server", 30_000);
    const keys = JSON.parse(fs.readFileSync(path.join(this.root, "config", "extension-keys.json"), "utf8")) as { installs: Array<{ extensionId: string }> };
    this.extensionId = keys.installs[0].extensionId;
    this.mcp = await connectMcp(this.bridge, { toolsets: ["all"], saveDir: dir("saved") });
    this.closers.push(() => this.mcp.close());
  }

  /** Calls an MCP tool that must succeed and returns its JSON result. */
  async tool<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const r = await this.mcp.call(name, args);
    if (r.isError) throw new Error(`${name}: ${r.text}`);
    return r.json<T>();
  }

  /** Calls an MCP tool that must fail and returns the error text. */
  async toolError(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const r = await this.mcp.call(name, args);
    if (!r.isError) throw new Error(`${name} was expected to fail but returned ${r.text.slice(0, 300)}`);
    return r.text;
  }

  async targets(): Promise<Target[]> {
    return (await this.cdp.send<{ targetInfos: Target[] }>("Target.getTargets")).targetInfos;
  }

  /** The extension's service worker target, while the worker runs. */
  async workerTarget(): Promise<Target | undefined> {
    return (await this.targets()).find((t) => t.type === "service_worker" && t.url === `chrome-extension://${this.extensionId}/background.js`);
  }

  async attach(targetId: string): Promise<string> {
    return (await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  }

  async evaluate<T = any>(sessionId: string, expression: string): Promise<T> {
    const r = await this.cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value as T;
  }

  /** Evaluates an expression in the service worker (its top-level functions are in scope). */
  async inWorker<T = any>(expression: string): Promise<T> {
    const t = await until(() => this.workerTarget(), "the service worker");
    if (this.worker?.targetId !== t.targetId) this.worker = { targetId: t.targetId, sessionId: await this.attach(t.targetId) };
    return this.evaluate<T>(this.worker.sessionId, expression);
  }

  /** Ends the service worker, as Chrome does when it is idle. */
  async killWorker(): Promise<void> {
    const t = await until(() => this.workerTarget(), "the service worker");
    await this.cdp.send("Target.closeTarget", { targetId: t.targetId });
    if (this.worker) await this.cdp.send("Target.detachFromTarget", { sessionId: this.worker.sessionId }).catch(() => {});
    this.worker = null;
    await until(async () => (await this.workerTarget())?.targetId !== t.targetId, "the service worker to stop");
  }

  /** Opens the toolbar popup and resolves a CDP session on it. */
  async openPopup(): Promise<string> {
    await this.inWorker("chrome.action.openPopup()");
    const t = await until(async () => (await this.targets()).find((x) => x.url === `chrome-extension://${this.extensionId}/popup.html`), "the popup");
    const sessionId = await this.attach(t.targetId);
    await until(() => this.evaluate(sessionId, "document.querySelectorAll('#cats .cat').length > 0"), "the popup to render");
    return sessionId;
  }

  async close(): Promise<void> {
    for (const c of this.closers.splice(0).reverse()) {
      try {
        await c();
      } catch {}
    }
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}
