// console_get's includeEarlier in the tool layer: an extension that does not
// know the option, and failures that must not turn into the local buffer.
import { afterEach, describe, expect, test } from "bun:test";
import { startUnitServer, type UnitServer } from "../helpers/unit-mcp.js";

let unit: UnitServer | null = null;
afterEach(async () => {
  await unit?.close();
  unit = null;
});

async function call(responder: (cmd: { payload: unknown }) => unknown, args: Record<string, unknown>) {
  unit = await startUnitServer();
  unit.bridge.responder = responder;
  unit.bridge.consoleEvents.push({ level: "log", text: "buffered", tabId: 1 });
  const r: any = await unit.client.callTool({ name: "console_get", arguments: args });
  return { isError: !!r.isError, text: String(r.content[0].text), sent: unit.bridge.callsOf("console_get")[0].payload };
}

describe("console_get includeEarlier", () => {
  test("is forwarded, and a supporting extension's answer is returned as is", async () => {
    const r = await call(() => ({ count: 0, logs: [], tabId: 1, includesEarlier: true }), { tabId: 1, includeEarlier: true });
    expect(r.sent).toMatchObject({ tabId: 1, includeEarlier: true });
    expect(JSON.parse(r.text)).toEqual({ count: 0, logs: [], tabId: 1, includesEarlier: true });
  });

  test("an older extension ignores the option: the result says so", async () => {
    const r = await call(() => ({ count: 0, logs: [] }), { includeEarlier: true });
    expect(JSON.parse(r.text).warning).toContain("Update the extension");
  });

  test("a failure is reported, not replaced by the server's buffer", async () => {
    const boom = () => {
      throw new Error("Chrome refused to attach the debugger");
    };
    const r = await call(boom, { includeEarlier: true });
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining("refused to attach") });
    await unit!.close();
    // Without the option the buffer still answers.
    expect(JSON.parse((await call(boom, {})).text)).toMatchObject({ source: "bridge-buffer", count: 1 });
  });
});
