// har_export / network_bodies with savePath: captured traffic holds credentials,
// so it reaches the disk only in a file the caller names (the output cap never
// spills it, see output-cap.test.ts).
import { afterAll, afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { firstJson, startUnitServer, texts, type UnitServer } from "../helpers/unit-mcp.js";
import { cleanupTempDirs, makeTempDir } from "../helpers/unit-temp.js";

afterAll(cleanupTempDirs);

let unit: UnitServer | undefined;
afterEach(async () => {
  await unit?.close();
  unit = undefined;
});

const SECRET = "Bearer secret-token";
const log = {
  version: "1.2",
  creator: { name: "test", version: "0" },
  entries: Array.from({ length: 60 }, (_, i) => ({
    request: { method: "GET", url: `https://shop.test/api?i=${i}`, headers: [{ name: "authorization", value: SECRET }] },
  })),
};
const items = Array.from({ length: 60 }, (_, i) => ({ url: `https://shop.test/login?i=${i}`, kind: "request", headers: { Cookie: SECRET }, postData: "password=hunter2" }));

const cases = [
  { tool: "har_export", ext: ".har", args: { limit: 100 }, payload: { limit: 100 }, result: { tabId: 4, log }, onDisk: { log }, summary: { entries: 60 } },
  { tool: "network_bodies", ext: ".json", args: { filter: "login" }, payload: { filter: "login" }, result: { tabId: 4, count: 60, items }, onDisk: { tabId: 4, count: 60, items }, summary: { count: 60 } },
];

for (const c of cases) {
  test(`${c.tool}: savePath writes the complete result and returns a summary without values`, async () => {
    const spilled: string[] = [];
    unit = await startUnitServer({
      server: {
        toolsets: ["all"],
        maxOutputChars: 2000,
        saveOutput: (_d, name) => {
          spilled.push(name);
          return "/must/not/be/used";
        },
      },
    });
    unit.bridge.responder = () => c.result;
    const file = path.join(makeTempDir("network"), "nested", `traffic${c.ext}`);
    const res = await unit.call(c.tool, { ...c.args, tabId: 4, savePath: file });
    expect(res.isError).toBeFalsy();
    expect(firstJson(res)).toEqual({ ok: true, savedTo: file, sizeBytes: fs.statSync(file).size, tabId: 4, ...c.summary });
    expect(texts(res).join("")).not.toContain("secret-token");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(c.onDisk);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // savePath / overwrite stay in the server.
    expect(unit.bridge.callsOf(c.tool).map((x) => [x.payload, x.tabId])).toEqual([[c.payload, 4]]);

    // Bad paths and existing files are refused before the extension is asked.
    for (const [args, message] of [
      [{ savePath: file }, "File already exists"],
      [{ savePath: `relative${c.ext}` }, "must be an absolute path"],
      [{ savePath: path.join(path.dirname(file), "traffic.txt") }, "must end with one of"],
    ] as Array<[Record<string, unknown>, string]>) {
      const refused = await unit.call(c.tool, args);
      expect({ args, isError: refused.isError, has: texts(refused)[0].includes(message) }).toEqual({ args, isError: true, has: true });
    }
    expect(unit.bridge.callsOf(c.tool)).toHaveLength(1);
    expect((await unit.call(c.tool, { savePath: file, overwrite: true })).isError).toBeFalsy();
    expect(spilled).toEqual([]);
  });
}
