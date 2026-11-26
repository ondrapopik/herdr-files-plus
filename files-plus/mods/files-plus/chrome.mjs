// files-plus: what diagrams.mjs and pdf.mjs share: pinned libraries from jsDelivr and headless Chrome
// driven over --remote-debugging-pipe. Node.js 22+, no packages.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const LIBS = {
  mermaid: { name: "mermaid-12.2.0.min.js", url: "https://cdn.jsdelivr.net/npm/mermaid@12.2.0/dist/mermaid.min.js",
    sha256: "a8a6a6f805b074a8261a2825c86f99c8054acb3b35f50bb7e24a4f9f2c3c3b9f" },
  bpmn: { name: "bpmn-viewer-18.31.1.min.js", url: "https://cdn.jsdelivr.net/npm/bpmn-js@18.31.1/dist/bpmn-viewer.production.min.js",
    sha256: "3e86176f1be59ab1d7fb052d4bf458b93af598e7e80f2c7742ad37da98bf4733" },
  marked: { name: "marked-15.0.12.min.js", url: "https://cdn.jsdelivr.net/npm/marked@15.0.12/marked.min.js",
    sha256: "3e7e7d7feb3e5d58cb6c804f68ab5c24cc7e5eb6270fd6e5cbb9124739217d0c" },
};

const CHROMES = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/snap/bin/chromium", "/usr/bin/microsoft-edge",
].filter(Boolean);

// The library's file in `dir`, downloaded once and checked by SHA-256.
export async function library(lib, dir) {
  const file = join(dir, lib.name);
  if (existsSync(file)) return file;
  mkdirSync(dir, { recursive: true });
  const res = await fetch(lib.url);
  if (!res.ok) throw new Error(`Cannot download ${lib.url} (${res.status})`);
  const body = Buffer.from(await res.arrayBuffer());
  if (createHash("sha256").update(body).digest("hex") !== lib.sha256) throw new Error(`${lib.name} did not match its checksum`);
  writeFileSync(file + ".part", body);
  renameSync(file + ".part", file);
  return file;
}

// Starts headless Chrome; returns { send(method, params, sessionId), once(event, sessionId), quit() }.
export function chrome(why = "draw diagrams") {
  const bin = CHROMES.find(p => existsSync(p));
  if (!bin) throw new Error(`Install Google Chrome or Chromium to ${why}`);
  const profile = mkdtempSync(join(tmpdir(), "files-plus-chrome-"));
  const proc = spawn(bin, ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--hide-scrollbars", "--mute-audio", "about:blank"],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  let next = 0, buf = "";
  const waiting = new Map(), listeners = [];
  proc.stdio[4].on("data", chunk => {
    buf += chunk.toString("utf8");
    let i;
    while ((i = buf.indexOf("\0")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (msg.id && waiting.has(msg.id)) {
        const w = waiting.get(msg.id); waiting.delete(msg.id);
        msg.error ? w.reject(new Error(msg.error.message)) : w.resolve(msg.result);
      } else for (const l of listeners) l(msg);
    }
  });
  const exited = new Promise(r => proc.on("exit", r));
  proc.on("exit", () => { for (const w of waiting.values()) w.reject(new Error("Chrome quit")); waiting.clear(); });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { resolve, reject });
    proc.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
  });
  const once = (method, sessionId) => new Promise(r => listeners.push(function l(m) {
    if (m.method === method && m.sessionId === sessionId) { listeners.splice(listeners.indexOf(l), 1); r(m.params); }
  }));
  const quit = async () => {
    try { await Promise.race([send("Browser.close"), new Promise(r => setTimeout(r, 2000))]); } catch { /* gone */ }
    proc.kill(); await Promise.race([exited, new Promise(r => setTimeout(r, 2000))]);
    rmSync(profile, { recursive: true, force: true });
  };
  return { send, once, quit };
}

// A new tab attached in flat mode with `url` loaded; returns s(method, params) for that tab.
export async function openTab(browser, url, metrics) {
  const { send, once } = browser;
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const s = (method, params) => send(method, params, sessionId);
  await s("Page.enable");
  if (metrics) await s("Emulation.setDeviceMetricsOverride", metrics);
  const loaded = once("Page.loadEventFired", sessionId);
  await s("Page.navigate", { url });
  await loaded;
  return s;
}
