// files-plus pdf: exports a Markdown file as it reads in the preview to a PDF, for paper (always light).
// Run by the panel as `node pdf.mjs <job.json>`. Needs Node.js 22+ and Google Chrome (or Chromium, or
// $CHROME), driven headless; marked, mermaid and the bpmn-js viewer are fetched once into libDir.
//
// job.json: { libDir, out, title, markdown, base: "file:///folder/" | null, images: { "<src as written>": "file:///local/copy" } }
// Mermaid and BPMN blocks are drawn as vector pictures; images in `images` use the local copy, others
// resolve against `base` (or the web). Raw HTML is kept without scripts, frames and event handlers.
// Prints one JSON line: { ok: true, pages } or { error }.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LIBS, library, chrome, openTab } from "./chrome.mjs";

const job = JSON.parse(readFileSync(process.argv[2], "utf8"));
const finish = r => { process.stdout.write(JSON.stringify(r) + "\n"); process.exit(0); };

const CSS = `
@page { size: A4; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; color: #1f2328; background: #fff; font: 10.5pt/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
h1, h2, h3, h4, h5, h6 { margin: 1.4em 0 .5em; line-height: 1.25; font-weight: 600; break-after: avoid; }
h1 { font-size: 1.9em; padding-bottom: .25em; border-bottom: 1px solid #d1d9e0; }
h2 { font-size: 1.45em; padding-bottom: .2em; border-bottom: 1px solid #d1d9e0; }
h3 { font-size: 1.2em; } h4 { font-size: 1em; } h5, h6 { font-size: .9em; color: #59636e; }
body > :first-child { margin-top: 0; }
p, ul, ol, table, pre, blockquote, .diagram { margin: 0 0 .9em; }
ul, ol { padding-left: 1.8em; } li + li { margin-top: .2em; } li > p { margin: .3em 0; }
li:has(> input[type=checkbox]) { list-style: none; } li > input[type=checkbox] { margin: 0 .4em 0 -1.4em; }
a { color: #0969da; text-decoration: none; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; }
:not(pre) > code { padding: .15em .35em; border-radius: 4px; background: #eff1f3; }
pre { padding: .8em 1em; border-radius: 6px; background: #f6f8fa; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; }
blockquote { padding: 0 1em; color: #59636e; border-left: .25em solid #d1d9e0; }
table { border-collapse: collapse; display: block; max-width: 100%; overflow: hidden; }
th, td { padding: .35em .75em; border: 1px solid #d1d9e0; } th { font-weight: 600; background: #f6f8fa; }
tr { break-inside: avoid; }
hr { height: 1px; margin: 1.5em 0; border: 0; background: #d1d9e0; }
img { max-width: 100%; break-inside: avoid; }
.diagram { text-align: center; break-inside: avoid; }
.diagram svg { max-width: 100% !important; height: auto; }
.diagram-error { color: #cf222e; font-size: .9em; margin-bottom: .3em; }
`;

const PAGE = scripts => `<!doctype html><html><head><meta charset="utf-8"><style>${CSS}</style>
${scripts.map(s => `<script src="${s}"></script>`).join("\n")}
<script>
mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "default",
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" });
const dec = s => { try { return decodeURIComponent(s); } catch { return s; } };
let n = 0;
async function diagram(kind, source) {
  if (kind === "mermaid") return (await mermaid.render("pdfd" + (++n), source)).svg;
  const host = document.createElement("div");
  host.style.cssText = "position:absolute;left:-10000px;top:0;width:1200px;height:800px";
  document.body.appendChild(host);
  const viewer = new BpmnJS({ container: host });
  try {
    await viewer.importXML(source);
    const { svg } = await viewer.saveSVG();
    if (!/<g[\\s>]/.test(svg)) throw new Error("the diagram has no shapes (no BPMNDiagram section?)");
    return svg;
  } finally { viewer.destroy(); host.remove(); }
}
window.render = async (md, base, images, title) => {
  document.title = title;
  if (base) { const b = document.createElement("base"); b.href = base; document.head.appendChild(b); }
  md = md.replace(/^\\uFEFF?---\\r?\\n[\\s\\S]*?\\r?\\n(---|\\.\\.\\.)\\r?\\n/, ""); // YAML front matter
  const doc = new DOMParser().parseFromString(marked.parse(md, { gfm: true }), "text/html"); // inert: nothing runs here
  doc.querySelectorAll("script, iframe, frame, frameset, object, embed, base, meta, link").forEach(x => x.remove());
  for (const el of doc.querySelectorAll("*")) for (const a of [...el.attributes]) {
    if (/^on/i.test(a.name) || (/(href|src|action)$/i.test(a.name) && /^\\s*(javascript|vbscript):/i.test(a.value))) el.removeAttribute(a.name);
  }
  for (const img of doc.querySelectorAll("img[src]")) {
    const local = images[dec(img.getAttribute("src"))];
    if (local) img.setAttribute("src", local);
  }
  let errors = 0;
  for (const code of doc.querySelectorAll("pre > code.language-mermaid, pre > code.language-bpmn")) {
    const kind = code.className.includes("bpmn") ? "bpmn" : "mermaid", pre = code.parentElement, box = doc.createElement("div");
    try { box.className = "diagram"; box.innerHTML = await diagram(kind, code.textContent); pre.replaceWith(box); }
    catch (e) {
      errors++;
      document.querySelectorAll("body > [id^=dpdfd]").forEach(x => x.remove()); // mermaid's leftovers after an error
      box.className = "diagram-error";
      box.textContent = (kind === "bpmn" ? "BPMN" : "Mermaid") + " diagram: " + String(e?.message ?? e).split("\\n").slice(0, 3).join(" ").slice(0, 300);
      pre.before(box);
    }
  }
  document.body.replaceChildren(...[...doc.body.childNodes].map(x => document.importNode(x, true)));
  for (const svg of document.querySelectorAll(".diagram > svg")) { // natural size, at most the page's width
    const vb = svg.viewBox?.baseVal;
    if (vb?.width && vb?.height) { svg.setAttribute("width", vb.width); svg.setAttribute("height", vb.height); svg.style.width = ""; }
  }
  await Promise.race([
    Promise.all([...document.images].map(i => i.complete ? null : new Promise(r => { i.onload = i.onerror = r; }))),
    new Promise(r => setTimeout(r, 20000)),
  ]);
  await document.fonts.ready;
  return { errors, missing: [...document.images].filter(i => !i.naturalWidth).length };
};
</script></head><body></body></html>`;

const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const FOOTER = title => `<div style="width:100%;margin:0 16mm;display:flex;font:8px -apple-system,Helvetica,Arial,sans-serif;color:#8c959f">
<span style="flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${esc(title)}</span>
<span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`;

const timer = setTimeout(() => finish({ error: "Exporting took too long" }), 110_000);
let browser = null;
try {
  const libs = [];
  for (const lib of [LIBS.marked, LIBS.mermaid, LIBS.bpmn]) libs.push(pathToFileURL(await library(lib, job.libDir)).href);
  const page = join(job.libDir, "page-pdf.html");
  writeFileSync(page, PAGE(libs));
  browser = chrome("export to PDF");
  const s = await openTab(browser, pathToFileURL(page).href);
  const r = (await s("Runtime.evaluate", {
    expression: `render(${JSON.stringify(job.markdown)}, ${JSON.stringify(job.base ?? null)}, ${JSON.stringify(job.images ?? {})}, ${JSON.stringify(job.title ?? "")})`,
    awaitPromise: true, returnByValue: true,
  }));
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] ?? "Cannot render the Markdown");
  const { data } = await s("Page.printToPDF", {
    printBackground: true, preferCSSPageSize: true, displayHeaderFooter: true,
    headerTemplate: "<span></span>", footerTemplate: FOOTER(job.title ?? ""),
    marginTop: 0.6, marginBottom: 0.7, marginLeft: 0.63, marginRight: 0.63,
  });
  writeFileSync(job.out, Buffer.from(data, "base64"));
  clearTimeout(timer);
  await browser.quit();
  finish({ ok: true, ...r.result.value });
} catch (e) {
  clearTimeout(timer);
  await browser?.quit();
  finish({ error: String(e?.message ?? e) });
}
