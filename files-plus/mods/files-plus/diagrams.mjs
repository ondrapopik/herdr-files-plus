// files-plus diagrams: renders Mermaid and BPMN blocks of a Markdown preview to PNG files.
// Run by the panel as `node diagrams.mjs <job.json>`. It needs Node.js 22+ and Google Chrome
// (or Chromium, or $CHROME), driven headless over --remote-debugging-pipe; nothing is installed.
//
// job.json: { dir, dark, items: [{ id, kind: "mermaid" | "bpmn", source }] }
// Each item becomes <dir>/<id>-<w>x<h>.png (w, h in CSS px; the PNG has 2× the pixels), reused
// while it exists. Prints one JSON line: { results: [{ id, file, w, h } | { id, error }] }.
//
// The libraries are fetched once into <dir>/lib/ from jsDelivr, pinned and checked by SHA-256:
// mermaid (MIT, mermaid.js.org) and bpmn-js (bpmn.io license, bpmn.io).
import { mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LIBS, library, chrome, openTab } from "./chrome.mjs";

const MAX_PX = 8000; // the longer side of a PNG at most, in pixels

const job = JSON.parse(readFileSync(process.argv[2], "utf8"));
const results = [];
const done = () => { process.stdout.write(JSON.stringify({ results }) + "\n"); process.exit(0); };
const fail = message => { for (const it of job.items) if (!results.some(r => r.id === it.id)) results.push({ id: it.id, error: message }); done(); };

// Already rendered: reuse, and touch it so the sweep keeps it.
mkdirSync(job.dir, { recursive: true });
const existing = readdirSync(job.dir);
const todo = [];
for (const it of job.items) {
  const name = existing.find(f => f.startsWith(`${it.id}-`) && f.endsWith(".png"));
  const m = name?.match(/-(\d+)x(\d+)\.png$/);
  if (m) {
    const file = join(job.dir, name), now = new Date();
    try { utimesSync(file, now, now); } catch { /* keep going */ }
    results.push({ id: it.id, file, w: Number(m[1]), h: Number(m[2]) });
  } else todo.push(it);
}
if (!todo.length) done();

// The page: draws one diagram into #out at its natural size, returns its CSS box.
const PAGE = (scripts, dark) => `<!doctype html><meta charset="utf-8">
<style>html,body{margin:0;background:transparent}#out{display:inline-block;padding:8px}
#out.bpmn{background:#fff;border-radius:6px;padding:12px}#out svg{display:block;max-width:none!important}</style>
${scripts.map(s => `<script src="${s}"></script>`).join("\n")}
<div id="out"></div>
<script>
mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: ${dark ? '"dark"' : '"default"'},
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" });
let n = 0;
window.draw = async (kind, source) => {
  const out = document.getElementById("out");
  out.className = kind; out.innerHTML = "";
  try {
    if (kind === "mermaid") {
      const { svg } = await mermaid.render("d" + (++n), source);
      out.innerHTML = svg;
      const el = out.querySelector("svg"), vb = el.viewBox?.baseVal;
      if (vb && vb.width && vb.height) { el.setAttribute("width", vb.width); el.setAttribute("height", vb.height); el.style.width = vb.width + "px"; }
    } else {
      const host = document.createElement("div");
      host.style.cssText = "position:absolute;left:-10000px;top:0;width:1200px;height:800px";
      document.body.appendChild(host);
      const viewer = new BpmnJS({ container: host });
      try {
        const { warnings } = await viewer.importXML(source);
        const { svg } = await viewer.saveSVG();
        out.innerHTML = svg;
        if (!out.querySelector("svg g")) throw new Error("the diagram has no shapes (no BPMNDiagram section?)");
      } finally { viewer.destroy(); host.remove(); }
    }
    await document.fonts.ready;
    const r = out.getBoundingClientRect();
    return { w: Math.ceil(r.width), h: Math.ceil(r.height) };
  } catch (e) {
    out.innerHTML = "";
    document.querySelectorAll("body > [id^=dd]").forEach(x => x.remove()); // mermaid's leftovers after an error
    return { error: String(e?.message ?? e).split("\\n").slice(0, 3).join(" ").slice(0, 300) };
  }
};
</script>`;

const timer = setTimeout(() => fail("Drawing took too long"), 110_000);
let browser = null;
try {
  const libs = [];
  for (const lib of [LIBS.mermaid, LIBS.bpmn]) libs.push(pathToFileURL(await library(lib, join(job.dir, "lib"))).href);
  const page = join(job.dir, "lib", `page-${job.dark ? "dark" : "light"}.html`);
  writeFileSync(page, PAGE(libs, job.dark));

  browser = chrome();
  const s = await openTab(browser, pathToFileURL(page).href, { width: 1600, height: 1000, deviceScaleFactor: 2, mobile: false });
  await s("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });

  for (const it of todo) {
    const r = (await s("Runtime.evaluate", {
      expression: `draw(${JSON.stringify(it.kind)}, ${JSON.stringify(it.source)})`, awaitPromise: true, returnByValue: true,
    })).result?.value;
    if (!r || r.error) { results.push({ id: it.id, error: r?.error ?? "Cannot draw this diagram" }); continue; }
    const scale = Math.min(2, MAX_PX / Math.max(r.w, r.h, 1));
    const shot = await s("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: r.w, height: r.h, scale: scale / 2 } });
    const file = join(job.dir, `${it.id}-${r.w}x${r.h}.png`);
    writeFileSync(file, Buffer.from(shot.data, "base64"));
    results.push({ id: it.id, file, w: r.w, h: r.h });
  }
} catch (e) {
  clearTimeout(timer);
  await browser?.quit();
  fail(String(e?.message ?? e));
}
clearTimeout(timer);
await browser?.quit();
done();
