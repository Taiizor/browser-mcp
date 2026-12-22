// A stand-in for extension/offscreen.html in the integration harness: it
// answers background.js's tab audio messages, without any audio.

import type { ExtHarness } from "./ext-harness.js";

/** A fake offscreen document: tab audio recordings by tab id. */
export function fakeOffscreen(x: ExtHarness) {
  const recs = new Map<number, { state: string; retrieved: boolean }>();
  const released: number[] = [];
  let holdStart: Promise<void> | null = null;
  x.chrome.api.offscreen = { hasDocument: async () => true, createDocument: async () => {} };
  x.chrome.api.tabCapture = { getMediaStreamId: async () => "stream-1" };
  x.chrome.runtimeHandler = async (msg) => {
    switch (msg?.type) {
      case "mcp-offscreen-audio-start":
        if (holdStart) await holdStart;
        recs.set(msg.tabId, { state: "recording", retrieved: false });
        return { ok: true, startedAt: Date.now(), mimeType: "audio/webm" };
      case "mcp-offscreen-audio-list":
        return {
          ok: true,
          tabIds: [...recs].filter(([, r]) => r.state === "recording" || !r.retrieved).map(([id]) => id),
          recordings: [...recs].map(([tabId, r]) => ({ tabId, ...r })),
        };
      case "mcp-offscreen-audio-stop": {
        const r = recs.get(msg.tabId);
        if (!r) return { ok: false, error: `No audio recording found for tab ${msg.tabId}.` };
        r.state = "finished";
        r.retrieved = true;
        return { ok: true, base64: "AAAA", mimeType: "audio/webm", durationMs: 50, sizeBytes: 3 };
      }
      case "mcp-offscreen-audio-release":
        released.push(msg.tabId);
        return { ok: true, released: recs.delete(msg.tabId) };
      default:
        return undefined;
    }
  };
  return {
    recs,
    released,
    hold(p: Promise<void> | null) {
      holdStart = p;
    },
  };
}
