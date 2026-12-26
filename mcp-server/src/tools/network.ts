// Network observation and conditions (permission category "network").
import { z } from "zod";
import {
  assertNotKnownDisabled,
  bufferFallbackWarning,
  DESTRUCTIVE_IDEMPOTENT,
  errMessage,
  isPermissionError,
  limitParam,
  READ_ONLY,
  READ_PAGE,
  STATE_SET,
  TabId,
  TabIdAllTabs,
  textResult,
  type ToolKit,
} from "../tool-kit.js";
import { checkSavePath, writeOutputFile } from "./media.js";

export function registerNetworkTools(kit: ToolKit): void {
  kit.define({
    name: "network_requests",
    title: "List network requests",
    description: "List captured HTTP network requests with optional filters. Falls back to this server's local event buffer, with a warning, when the extension is unreachable.",
    category: "network",
    inputSchema: {
      filter: z.string().optional().describe("URL substring filter"),
      type: z.string().optional().describe("Resource type: document, xhr, fetch, image, script..."),
      failedOnly: z.boolean().optional().describe("Only return failed requests (status >= 400 or network error)"),
      minStatus: z.number().int().min(100).max(599).optional().describe("Minimum HTTP status code (e.g. 400 for errors)"),
      limit: limitParam(5000, "Max number of requests to return (default 200)"),
      tabId: TabIdAllTabs,
    },
    annotations: READ_ONLY,
    capHint: 'narrow it with filter, type, failedOnly, minStatus, tabId or limit, or write the traffic of a tab to a file of your choice with har_export {"savePath": "<absolute .har path>"}',
    handler: async ({ filter, type, failedOnly, minStatus, limit, tabId }, ctx) => {
      try {
        const r = await ctx.send("network_requests", { filter, type, failedOnly, minStatus, limit, tabId });
        return textResult(r);
      } catch (e) {
        if (isPermissionError(e)) throw e;
        assertNotKnownDisabled(ctx.bridge, "network_requests");
        let arr = ctx.bridge.networkEvents as Array<Record<string, unknown>>;
        if (tabId !== undefined) arr = arr.filter((x) => x?.tabId === tabId);
        if (filter) arr = arr.filter((x) => String(x?.url ?? "").includes(filter));
        if (type) arr = arr.filter((x) => x?.type === type);
        if (failedOnly) arr = arr.filter((x) => (typeof x?.statusCode === "number" && x.statusCode >= 400) || x?.phase === "error");
        if (minStatus !== undefined) arr = arr.filter((x) => typeof x?.statusCode === "number" && x.statusCode >= minStatus);
        arr = arr.slice(-(limit ?? 200));
        return textResult({ source: "bridge-buffer", warning: bufferFallbackWarning(e), count: arr.length, requests: arr });
      }
    },
  });

  kit.define({
    name: "network_clear",
    title: "Clear network log",
    description: "Clear captured network logs (extension + local buffer).",
    category: "network",
    inputSchema: {},
    annotations: DESTRUCTIVE_IDEMPOTENT,
    handler: async (_args, ctx) => {
      try {
        const r = await ctx.send("network_clear", {});
        ctx.bridge.networkEvents.length = 0;
        return textResult(r);
      } catch (e) {
        // Mirror console_clear: a disabled switch must surface, not report ok.
        if (isPermissionError(e)) throw e;
        assertNotKnownDisabled(ctx.bridge, "network_clear");
        ctx.bridge.networkEvents.length = 0;
        return textResult({
          ok: true,
          source: "bridge-buffer",
          warning: `Extension unreachable (${errMessage(e)}): only this server's local buffer was cleared.`,
        });
      }
    },
  });

  kit.define({
    name: "network_response_body",
    title: "Fetch response body",
    description: "Re-fetch a recorded GET request's body in page context (webRequest exposes no bodies; the request is sent again, non-GET entries are refused). For exact bodies use network_mock_start + network_bodies. Needs a requestId from network_requests.",
    category: "network",
    inputSchema: {
      requestId: z.string().describe("requestId from network_requests"),
      tabId: TabId,
    },
    annotations: READ_PAGE,
    handler: async ({ requestId, tabId }, ctx) => {
      const r = await ctx.send("network_response_body", { requestId }, tabId, 30000);
      return textResult(r);
    },
  });

  kit.define({
    name: "network_throttle",
    title: "Throttle network",
    description: "Emulate network conditions (slow 3G, fast 3G, offline, custom) via CDP. The override stays active (debugger kept attached) until profile 'online' clears it.",
    category: "network",
    inputSchema: {
      profile: z.enum(["online", "slow3g", "fast3g", "offline", "custom"]).describe("Throttling profile ('online' removes throttling)"),
      latency: z.number().nonnegative().max(600000).optional().describe("Custom latency in ms (only for profile: custom)"),
      downloadThroughput: z.number().min(-1).optional().describe("Custom download throughput in bytes/s, -1 = unlimited (only for profile: custom)"),
      uploadThroughput: z.number().min(-1).optional().describe("Custom upload throughput in bytes/s, -1 = unlimited (only for profile: custom)"),
      tabId: TabId,
    },
    annotations: STATE_SET,
    handler: async ({ profile, latency, downloadThroughput, uploadThroughput, tabId }, ctx) => {
      const r = await ctx.send("network_throttle", { profile, latency, downloadThroughput, uploadThroughput }, tabId);
      return textResult(r);
    },
  });

  kit.define({
    name: "network_set_headers",
    title: "Set request headers",
    description: "Set extra HTTP request headers attached to all requests in the tab. They stay active (debugger kept attached) until cleared by passing an empty object {}.",
    category: "network",
    inputSchema: {
      headers: z.record(z.string(), z.string()).describe("Key-value header dictionary (e.g. Authorization, User-Agent); {} clears"),
      tabId: TabId,
    },
    annotations: STATE_SET,
    handler: async ({ headers, tabId }, ctx) => {
      const r = await ctx.send("network_set_headers", { headers }, tabId);
      return textResult(r);
    },
  });

  kit.define({
    name: "network_bodies",
    title: "Captured request bodies",
    description:
      "Spy-captured request/response bodies (POST data, response snippets). Requires network_mock_start first (no routes needed). The Cookie header is hidden while the cookies_list switch is off. " +
      "With savePath the complete result is written to that .json file and only a summary is returned.",
    category: "network",
    inputSchema: {
      filter: z.string().optional().describe("URL substring filter"),
      kind: z.enum(["request", "response"]).optional().describe("Only requests (with POST bodies) or only responses"),
      limit: limitParam(1000, "Max entries (default 50)"),
      tabId: TabId,
      savePath: z
        .string()
        .optional()
        .describe("Absolute .json path to write the complete result to (it can hold cookies, tokens and form data: keep it private). An existing file is only replaced with overwrite:true."),
      overwrite: z.boolean().optional().describe("Replace an existing file at savePath (default false)"),
    },
    // The browser is only read, but savePath writes a file (overwrite:true replaces one).
    annotations: DESTRUCTIVE_IDEMPOTENT,
    capHint: "narrow it with filter, kind or limit, or call it again with savePath (an absolute .json path) to write the whole result to a file of your choice",
    handler: async ({ tabId, savePath, overwrite, ...payload }, ctx) => {
      // Validate before reading: a bad path must not cost a round trip.
      const target = savePath ? checkSavePath(savePath, [".json"], overwrite === true) : null;
      const r = await ctx.send<{ tabId?: number; count?: number; items?: unknown[] }>("network_bodies", payload, tabId);
      if (!target || !Array.isArray(r?.items)) return textResult(r);
      const data = Buffer.from(JSON.stringify(r), "utf8");
      writeOutputFile(target.file, data, target.overwrite, 0o600);
      return textResult({ ok: true, savedTo: target.file, sizeBytes: data.length, tabId: r.tabId, count: r.items.length });
    },
  });

  kit.define({
    name: "har_export",
    title: "Export HAR",
    description:
      "Export captured traffic for a tab as HAR 1.2 (headers included, no bodies). " +
      "With savePath the complete HAR is written to that file and only a summary is returned.",
    category: "network",
    inputSchema: {
      tabId: TabId,
      limit: limitParam(5000, "Max entries (default 300)"),
      savePath: z
        .string()
        .optional()
        .describe("Absolute .har or .json path to write the complete HAR to (URLs and headers can hold tokens: keep it private). An existing file is only replaced with overwrite:true."),
      overwrite: z.boolean().optional().describe("Replace an existing file at savePath (default false)"),
    },
    // The browser is only read, but savePath writes a file (overwrite:true replaces one).
    annotations: DESTRUCTIVE_IDEMPOTENT,
    capHint: "lower limit, or call it again with savePath (an absolute .har path) to write the whole HAR to a file of your choice",
    handler: async ({ tabId, limit, savePath, overwrite }, ctx) => {
      const target = savePath ? checkSavePath(savePath, [".har", ".json"], overwrite === true) : null;
      const r = await ctx.send<{ tabId?: number; log?: { entries?: unknown[] } }>("har_export", { limit: limit ?? 300 }, tabId, 60000);
      if (!target || !Array.isArray(r?.log?.entries)) return textResult(r);
      // A HAR file holds the log object alone, without the tool's tabId.
      const data = Buffer.from(JSON.stringify({ log: r.log }), "utf8");
      writeOutputFile(target.file, data, target.overwrite, 0o600);
      return textResult({ ok: true, savedTo: target.file, sizeBytes: data.length, tabId: r.tabId, entries: r.log.entries.length });
    },
  });
}
