// A lazy file browser for the focused pane's folder, with bounded read-only previews.
// files-plus: a click on an image opens it in the image-viewer-plus dialog, from this computer or another machine.
// files-plus: right-click a file or folder (or the empty area, or "+") to rename, create, or move to the Trash.
// files-plus: audio plays in a bar at the bottom (media.js); video opens in the system player.
// files-plus: copies from another machine show a progress bar at the bottom; Markdown opens as a rendered preview.
// files-plus: right-click → Download saves a file of another machine to ~/Downloads; files dropped on the panel are uploaded.
// files-plus: the Markdown preview shows its local images; a PDF shows its first page.
// files-plus: ⌕ (or ⌘K through keys.json: "cmd-k": "files-plus.search") searches the folder by file name or by content (search.js).
// files-plus: with a file open, ⌕ (or ⌘F / Ctrl+F) finds in it; the preview scrolls to the paragraph with the match.
// files-plus: PDF (in the header of a Markdown or diagram preview) prints the preview to ~/Downloads/<name>.pdf (pdf.mjs).
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, TextView, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, openOverlay, closeOverlay, props, notify, home, nextCommand, shared, setShared } from "herdr";
import { Buffer } from "buffer";
import { Player, AUDIO, VIDEO, HTML, openVideo, openInBrowser, sweepCache, newDownload, downloadView, download, upload, stageImage, pdfPreview, renderDiagrams, exportPdf } from "./media.js";
import { listAll, matchNames, grepContents, highlight, excerpt, MAX_LINES } from "./search.js";

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|tiff?)$/i;
const MARKDOWN = /\.(md|markdown|mdown|mkd)$/i;
// A diagram file opens as its picture, like Markdown in Preview (Source shows the text).
const DIAGRAM_FILE = /\.(bpmn|mmd|mermaid)$/i;
const PREVIEWABLE = /\.(md|markdown|mdown|mkd|bpmn|mmd|mermaid)$/i;
// The viewer window: the panel's preview on its own, in a big dialog (props { view, root, file, on }).
const VIEW_WIDTH = 900; // the reading column at most, in px
const VIEWER_OPEN = "files-plus.viewer"; // shared(): the open viewer window's id, null when closed
const PDF = /\.pdf$/i;
// ![alt](src "title"), also wrapped in a link [![alt](src)](href), or <img src="…">
const IMG = /\[?!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)(?:\]\([^)]*\))?|<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
const WEB = /^(https?:|data:|\/\/)/i;
const MAX_MD_IMAGES = 40;
const MAX_DIAGRAMS = 60;
// A dark theme draws Mermaid in its dark style (by the background's lightness, "#rrggbb").
const isDark = t => { const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(t?.background ?? "");
  return !m || (0.2126 * parseInt(m[1], 16) + 0.7152 * parseInt(m[2], 16) + 0.0722 * parseInt(m[3], 16)) < 128; };

// TextView draws no images, so the Markdown is split into text, local images and diagrams, in order.
// Images from the web stay in the text as their alt text. ```mermaid and ```bpmn blocks become
// { diagram, source }; other fenced code (also ```` blocks quoting a ``` block) stays text.
// Every part has `line`: the 0-based source line it starts on (for Find).
function mdParts(text) {
  const parts = [];
  let buf = [], fence = null, diagram = null, start = 0, n = -1;
  const flush = () => { if (buf.length) { parts.push({ text: buf.join("\n"), line: start }); buf = []; } start = n + 1; };
  for (const line of text.split("\n")) {
    n++;
    if (!buf.length && !diagram) start = n;
    if (fence) {
      const c = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (c && c[1][0] === fence[0] && c[1].length >= fence.length) {
        fence = null;
        if (diagram) { parts.push({ diagram: diagram.kind, source: diagram.lines.join("\n"), line: diagram.line }); diagram = null; continue; }
      }
      if (diagram) diagram.lines.push(line); else buf.push(line);
      continue;
    }
    const f = line.match(/^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/);
    if (f) {
      fence = f[1];
      const kind = f[2].toLowerCase();
      if (kind === "mermaid" || kind === "bpmn") { flush(); diagram = { kind, lines: [], line: n }; } else buf.push(line);
      continue;
    }
    if (!line.includes("![") && !/<img/i.test(line)) { buf.push(line); continue; }
    let last = 0, pending = "", any = false;
    for (const m of line.matchAll(IMG)) {
      const src = m[2] ?? m[3], alt = m[1] ?? m[0].match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
      pending += line.slice(last, m.index); last = m.index + m[0].length;
      if (WEB.test(src)) { pending += alt; continue; }
      if (pending.trim()) buf.push(pending);
      pending = ""; flush(); parts.push({ image: src, alt, line: n }); any = true;
    }
    pending += line.slice(last);
    if (!any || pending.trim()) buf.push(pending);
  }
  if (diagram) { start = diagram.line; buf.push("```" + diagram.kind, ...diagram.lines); } // never closed: show it as code
  flush();
  return parts;
}

// Text parts cut at blank lines outside code fences, so the preview can scroll to the paragraph with a match.
function splitBlocks(parts) {
  const out = [];
  for (const p of parts) {
    if (p.text === undefined) { out.push(p); continue; }
    let buf = [], start = p.line, fence = null;
    p.text.split("\n").forEach((l, k) => {
      if (fence) {
        const c = l.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
        if (c && c[1][0] === fence[0] && c[1].length >= fence.length) fence = null;
      } else {
        const o = l.match(/^ {0,3}(`{3,}|~{3,})/);
        if (o) fence = o[1];
        else if (!l.trim()) { if (buf.length) out.push({ text: buf.join("\n"), line: start }); buf = []; return; }
      }
      if (!buf.length) start = p.line + k;
      buf.push(l);
    });
    if (buf.length) out.push({ text: buf.join("\n"), line: start });
  }
  return out;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;

// File operations, here or on the space's machine. Each refuses to overwrite.
const OPS = {
  rename: '[ -e "$2" ] && { echo "${2##*/} already exists" >&2; exit 1; }; mv -- "$1" "$2"',
  file: '[ -e "$1" ] && { echo "${1##*/} already exists" >&2; exit 1; }; : > "$1"',
  folder: 'mkdir -- "$1"',
  trash: 'if [ "$(uname)" = Darwin ] && [ -x /usr/bin/trash ]; then /usr/bin/trash "$1"; ' +
    'elif command -v gio >/dev/null 2>&1; then gio trash -- "$1"; ' +
    'elif command -v trash-put >/dev/null 2>&1; then trash-put -- "$1"; ' +
    'else echo "No Trash on this machine (install gio or trash-cli)" >&2; exit 1; fi',
};
// Several entries at once: $1 the target folder, the rest the sources. Checks every name first.
const MANY = {
  copy: 'dst=$1; shift; for p; do n=${p##*/}; [ -e "$dst/$n" ] && { echo "$n already exists there" >&2; exit 1; }; done; ' +
    'for p; do case "$dst/" in "$p"/*) echo "Cannot copy ${p##*/} into itself" >&2; exit 1;; esac; cp -R -- "$p" "$dst/" || exit 1; done',
  move: 'dst=$1; shift; same=0; for p; do [ "${p%/*}" = "$dst" ] && same=$((same+1)); done; [ "$same" -eq $# ] && { echo "Already in this folder: pick another one" >&2; exit 1; }; ' +
    'for p; do n=${p##*/}; [ "${p%/*}" = "$dst" ] && continue; [ -e "$dst/$n" ] && { echo "$n already exists there" >&2; exit 1; }; done; ' +
    'for p; do [ "${p%/*}" = "$dst" ] && continue; case "$dst/" in "$p"/*) echo "Cannot move ${p##*/} into itself" >&2; exit 1;; esac; mv -- "$p" "$dst/" || exit 1; done',
};
// "mtime:size" of a file (GNU stat, else BSD/macOS stat)
const STAMP = 'stat -c %Y:%s -- "$1" 2>/dev/null || stat -f %m:%z "$1"';
// Writes base64 chunks ($3…) to $1 if its stamp is still $2; keeps the file's inode and permissions.
const WRITE = 'f=$1; want=$2; shift 2; ' +
  'now=$(stat -c %Y:%s -- "$f" 2>/dev/null || stat -f %m:%z "$f"); ' +
  '[ -n "$want" ] && [ "$now" != "$want" ] && { echo "The file changed on disk since it was opened" >&2; exit 3; }; ' +
  'tmp=$(mktemp) || exit 1; ' +
  'for c in "$@"; do printf %s "$c"; done | base64 -d > "$tmp" || { rm -f "$tmp"; echo "Cannot decode" >&2; exit 1; }; ' +
  'cat "$tmp" > "$f"; rc=$?; rm -f "$tmp"; exit $rc';
const parentOf = (path) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const bytes = n => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`
  : n < 1073741824 ? `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB` : `${(n / 1073741824).toFixed(1)} GB`;
// Today: 14:05; this year: 13 Nov; earlier: 13 Nov 2025.
const when = s => {
  const d = new Date(s * 1000), now = new Date(), hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === now.getFullYear() ? "" : ` ${d.getFullYear()}`}`;
};
const stamp = s => { const d = new Date(s * 1000); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; size=$_.Length; mtime=([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeSeconds(); dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows") return windowsDirectory();
  // kind\0name\0 per entry, then "#stat" and one "size mtime" line per entry from a single stat (GNU, else BSD).
  const script = 'd=$1; n=0; set --; for p in "$d"/* "$d"/.[!.]* "$d"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; set -- "$@" "$p"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$d" || exit 1; ' +
    'printf "#stat\\0"; [ $# -gt 0 ] || exit 0; s=$(stat -c "%s %Y" -- "$@" 2>/dev/null) || s=$(stat -f "%z %m" "$@" 2>/dev/null); printf "%s" "$s"; exit 0';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  let i = 0;
  for (; i + 1 < fields.length && fields[i] !== "#stat"; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  // Sizes and times only when stat answered for every entry (else they would be shifted).
  const stats = fields[i] === "#stat" ? (fields[i + 1] ?? "").trim().split("\n").filter(Boolean) : [];
  if (stats.length === out.length) stats.forEach((line, k) => {
    const [size, mtime] = line.trim().split(/\s+/).map(Number);
    if (Number.isFinite(size)) out[k].size = size;
    if (Number.isFinite(mtime)) out[k].mtime = mtime;
  });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {}; this.selected = new Set(); this.visible = [];
    this.player = new Player();
    this.transfer = null; this.queue = [];
    this.mdImages = new Map(); this.diagrams = new Map(); this.pdf = null;
    this.previewScroll = ScrollHandle.new(); this.find = null;
    const p = props() ?? {};
    if (p.view) {
      // The viewer: one file, read-only, no tree; links open in it, ← goes back.
      this.viewer = true; this.history = [];
      this.root = p.root; this.on = p.on ?? null; this.context = { key: "viewer", cwd: p.root, on: this.on };
      this.show(p.file, cx);
      // ⌘K reaches every shown copy: while this window is open the panel leaves it to the window.
      this.viewerId = `${Date.now()}-${Math.random()}`;
      setShared(VIEWER_OPEN, this.viewerId);
      this.commands(cx);
      return;
    }
    if (shared(VIEWER_OPEN)) setShared(VIEWER_OPEN, null); // left over when the app quit with the window open
    this.refresh(cx);
    cx.timer.every(10000, cx => this.refresh(cx));
    cx.timer.every(1000, cx => { this.player.tick(cx); if (this.transfer) cx.notify(); }); // only does work while a track plays or a copy runs
    cx.spawn(async () => { await sweepCache(); });
    this.commands(cx);
  }

  // "files-plus.search" (bound to ⌘K in keys.json): Find in the open file, else the folder search.
  commands(cx) {
    cx.spawn(async cx => {
      for (;;) {
        const c = await nextCommand();
        if (c !== "search") continue;
        if (!this.viewer && shared(VIEWER_OPEN)) continue;
        if (this.file) { if (this.code) this.openFind(cx); }
        else if (!this.viewer) this.openSearch(cx);
        cx.notify();
      }
    });
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try { while (this.context === context) { await watchFolder(root); if (this.current(context)) this.refresh(cx); } }
      catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    if (this.viewer) return this.context === context;
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
    // Selected entries of this folder that are gone (deleted, renamed outside) drop out of the selection.
    for (const p of [...this.selected]) if (parentOf(p) === path && !entries.some(e => e.name === baseOf(p))) this.selected.delete(p);
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file, draft: this.draft(), selected: this.selected, anchor: this.anchor });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.selected = new Set(saved?.selected); this.anchor = saved?.anchor ?? null; this.manyTrash = false; this.show(null); this.watched = null; this.error = null; this.limited = false;
      this.menu = null; this.edit = null; this.trashing = null; this.opError = null;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx, saved.draft);
      if (this.search) { this.search.list = null; this.search.result = null; this.runSearch(cx); }
    }
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {};
        if (top?.code === 0) {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, on }).catch(() => null);
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${top.stdout.trim()}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!this.current(context)) return;
        this.marks = marks; this.error = null; this.watch(cwd, cx);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; cx.notify(); }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // draft: unsaved edits kept from an earlier visit ({ path, text, original, stamp })
  // at: { line, query } from a content search: opens the source with the match selected
  show(path, cx, draft, at) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    this.original = null; this.stamp = null; this.editable = false; this.dirty = false;
    this.saving = false; this.saveError = null; this.saveNote = null; this.leaving = null;
    this.preview = Boolean(path) && PREVIEWABLE.test(path) && !at;
    this.pdf = null; this.mdImages = new Map(); this.diagrams = new Map();
    if (!path || !cx) return;
    if (PDF.test(path)) return this.loadPdf(path, cx);
    const context = this.context, root = this.root, on = this.on, abs = `${root}/${path}`;
    cx.spawn(async cx => {
      try {
        const [text, stamp] = await Promise.all([readTextFile(abs, { on }), exec("sh", ["-c", STAMP, "files", abs], { on }).catch(() => null)]);
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        const size = stamp?.code === 0 ? Number(stamp.stdout.trim().split(":")[1]) : NaN;
        // Editable only when we hold the whole file: readTextFile stops at 1 MiB, the view at 400k chars.
        this.editable = !this.viewer && text.length <= 400000 && Buffer.from(text, "utf8").length === size;
        this.stamp = stamp?.code === 0 ? stamp.stdout.trim() : null;
        this.original = text;
        const resume = draft?.path === path && draft.original === text ? draft.text : null;
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: !this.editable,
          value: resume ?? (text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text),
          font_family: settings().font_family, font_size: 12,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
        this.dirty = resume !== null && resume !== text;
        if (draft?.path === path && resume === null) this.saveNote = "The file changed on disk; your unsaved edits were dropped";
        const code = this.code;
        if (at) this.reveal(code, at, cx);
        this.loadMdImages(cx);
        code.on("change", (_e, cx) => {
          if (this.code !== code) return;
          const dirty = code.value() !== this.original;
          if (dirty !== this.dirty || this.saveNote) { this.dirty = dirty; this.saveNote = null; cx.notify(); }
        });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  draft() {
    return this.dirty && this.code ? { path: this.file, text: this.code.value(), original: this.original, stamp: this.stamp } : null;
  }

  save(cx) {
    if (!this.editable || !this.code || this.saving) return;
    const text = this.code.value(), path = this.file, code = this.code, context = this.context;
    const abs = `${this.root}/${path}`, on = this.on, original = this.original, stamp = this.stamp;
    this.saving = true; this.saveError = null; this.saveNote = null; cx.notify();
    cx.spawn(async cx => {
      try {
        if (!on) {
          await writeTextFile(abs, text, original); // refuses when the file changed on disk
        } else {
          const b64 = Buffer.from(text, "utf8").toString("base64"), chunks = [];
          for (let i = 0; i < b64.length; i += 65536) chunks.push(b64.slice(i, i + 65536));
          const r = await exec("sh", ["-c", WRITE, "files", abs, stamp ?? "", ...chunks], { on });
          if (r.code !== 0) throw new Error((r.stderr || "Save failed").trim());
        }
        const after = await exec("sh", ["-c", STAMP, "files", abs], { on }).catch(() => null);
        if (this.code !== code || !this.current(context)) return;
        this.original = text; this.stamp = after?.code === 0 ? after.stdout.trim() : null;
        this.dirty = code.value() !== text; this.saveNote = "Saved";
        if (this.leaving) { const next = this.leaving; this.leaving = null; next(cx); }
      } catch (e) {
        if (this.code !== code) return;
        const msg = String(e?.message ?? e);
        this.saveError = /stale|changed|match/i.test(msg) ? "Not saved: the file changed on disk since you opened it" : `Not saved: ${msg}`;
        this.leaving = null;
      } finally { if (this.code === code) this.saving = false; cx.notify(); }
    });
  }

  // Leave the open file, asking first when it has unsaved edits.
  leave(next, cx) {
    if (!this.dirty) { next(cx); return; }
    this.leaving = next; cx.notify();
  }

  // Opens an image in the viewer dialog instead of the text preview. The other images of the same
  // folder (in list order) go along as `files`, so ← and → in the viewer step through them.
  openImage(path) {
    const cut = path.lastIndexOf("/"), prefix = cut < 0 ? "" : path.slice(0, cut);
    const files = (this.entries.get(prefix) ?? []).filter(e => !e.dir && IMAGE.test(e.name))
      .map(e => `${this.root}/${prefix ? `${prefix}/` : ""}${e.name}`);
    openOverlay({ mod: "image-viewer-plus", kind: "dialog", width: 920, height: 0.85,
      props: { file: `${this.root}/${path}`, fileOn: this.on ?? null, files: files.length ? files : [`${this.root}/${path}`] } });
  }

  // ---- editing: a menu row under the right-clicked entry, an inline name field, a Trash confirmation

  openMenu(path, dir, cx) {
    this.menu = { path, dir }; this.edit = null; this.trashing = null; this.opError = null;
    cx.notify();
  }

  closeEditing(cx) {
    this.menu = null; this.edit = null; this.trashing = null;
    cx.notify();
  }

  // mode: "rename" (path is the entry), "file" / "folder" (created inside parent)
  startEdit(mode, path, dir, cx) {
    const parent = mode === "rename" ? parentOf(path) : dir ? path : parentOf(path);
    if (mode !== "rename" && parent && !this.folders.has(parent)) this.toggle(parent, cx);
    const value = mode === "rename" ? baseOf(path) : "";
    const input = InputState.new({ value });
    const dot = value.lastIndexOf(".");
    if (value) input.set_selected_range({ start: 0, end: !dir && dot > 0 ? dot : value.length });
    input.on("submit", (_e, cx) => this.commit(cx));
    this.menu = null; this.trashing = null; this.opError = null;
    this.edit = { mode, path, parent, dir, input };
    input.focus();
    cx.timer.after(50, () => { if (this.edit?.input === input) input.focus(); });
    cx.notify();
  }

  fileOp(op, args, refreshFolders, cx, after) {
    const context = this.context, on = this.on;
    cx.spawn(async cx => {
      try {
        const r = await exec("sh", ["-c", OPS[op], "files", ...args], { on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || `${op} failed`).trim());
        if (!this.current(context)) return;
        after?.();
        this.edit = null; this.menu = null; this.trashing = null; this.opError = null;
        for (const folder of refreshFolders) if (!folder || this.folders.has(folder)) await this.loadFolder(folder, context);
        this.refresh(cx);
      } catch (e) {
        if (this.current(context)) this.opError = String(e.message ?? e);
      } finally { cx.notify(); }
    });
  }

  commit(cx) {
    const edit = this.edit;
    if (!edit) return;
    const name = edit.input.value().trim();
    if (!name || name === "." || name === ".." || name.includes("/")) { this.opError = "Enter a name without “/”"; cx.notify(); return; }
    const abs = (rel) => rel ? `${this.root}/${rel}` : this.root;
    const target = edit.parent ? `${edit.parent}/${name}` : name;
    if (edit.mode === "rename") {
      if (name === baseOf(edit.path)) { this.closeEditing(cx); return; }
      this.fileOp("rename", [abs(edit.path), abs(target)], [edit.parent], cx, () => {
        // keep renamed folders (and what's open inside them) expanded
        for (const folder of [...this.folders]) if (folder === edit.path || folder.startsWith(edit.path + "/")) {
          this.folders.delete(folder); this.entries.delete(folder);
          this.folders.add(target + folder.slice(edit.path.length));
        }
        if (this.file === edit.path) this.file = target;
      });
    } else {
      this.fileOp(edit.mode, [abs(target)], [edit.parent], cx);
    }
  }

  // ---- several entries: ⌘/Ctrl-click toggles one, Shift-click takes the range from the last click

  click(path, entry, e, cx) {
    const m = e?.modifiers ?? {};
    if (m.platform || m.control) {
      if (this.selected.has(path)) this.selected.delete(path); else this.selected.add(path);
      this.anchor = path; this.manyTrash = false; cx.notify(); return;
    }
    if (m.shift && this.anchor && this.visible.includes(this.anchor)) {
      const a = this.visible.indexOf(this.anchor), b = this.visible.indexOf(path);
      for (const p of this.visible.slice(Math.min(a, b), Math.max(a, b) + 1)) this.selected.add(p);
      this.manyTrash = false; cx.notify(); return;
    }
    if (this.selected.size) { this.selected = new Set(); this.manyTrash = false; }
    this.anchor = path;
    this.open(path, entry, cx);
  }

  // The selection without entries inside a selected folder (they go with it).
  picked() {
    const all = [...this.selected];
    return all.filter(p => !all.some(q => q !== p && p.startsWith(q + "/")));
  }

  clearSelection(cx) { this.selected = new Set(); this.manyTrash = false; cx.notify(); }

  // Copy / Move remember the entries; Paste puts them into a folder of the same machine.
  remember(mode, cx) {
    this.clip = { mode, on: this.on ?? null, paths: this.picked().map(p => `${this.root}/${p}`) };
    this.clearSelection(cx);
  }

  paste(folder, cx) {
    const clip = this.clip;
    if (!clip) return;
    if ((clip.on ?? null) !== (this.on ?? null)) { this.opError = `Paste works on the machine the entries are on (${clip.on ?? "this computer"}); use Download or drop files instead`; this.menu = null; cx.notify(); return; }
    const dst = folder ? `${this.root}/${folder}` : this.root, context = this.context, on = this.on;
    if (folder && !this.folders.has(folder)) this.toggle(folder, cx);
    this.menu = null; this.busy = clip.mode === "move" ? "Moving…" : "Copying…"; cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await exec("sh", ["-c", MANY[clip.mode], "files", dst, ...clip.paths], { on, timeout: 600000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || `${clip.mode} failed`).trim());
        if (clip.mode === "move") this.clip = null;
        if (!this.current(context)) return;
        this.opError = null;
        const touched = new Set([folder, ...clip.paths.filter(p => p.startsWith(this.root + "/")).map(p => parentOf(p.slice(this.root.length + 1)))]);
        for (const f of touched) if (!f || this.folders.has(f)) await this.loadFolder(f, context).catch(() => null);
        this.refresh(cx);
      } catch (e) { if (this.current(context)) this.opError = String(e.message ?? e); }
      finally { this.busy = null; cx.notify(); }
    });
  }

  trashMany(cx) {
    const paths = this.picked(), context = this.context, on = this.on;
    this.manyTrash = false; this.busy = "Moving to the Trash…"; cx.notify();
    cx.spawn(async cx => {
      const failed = [];
      for (const p of paths) {
        try {
          const r = await exec("sh", ["-c", OPS.trash, "files", `${this.root}/${p}`], { on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
          for (const f of [...this.folders]) if (f === p || f.startsWith(p + "/")) { this.folders.delete(f); this.entries.delete(f); }
        } catch (e) { failed.push(`${baseOf(p)}: ${String(e.message ?? e)}`); }
      }
      if (!this.current(context)) return;
      this.selected = new Set(); this.busy = null;
      this.opError = failed.length ? failed.join(" · ") : null;
      for (const f of new Set(paths.map(parentOf))) if (!f || this.folders.has(f)) await this.loadFolder(f, context).catch(() => null);
      this.refresh(cx);
      cx.notify();
    });
  }

  // Above the tree while entries are selected or remembered for Paste.
  selectionBar(t) {
    const n = this.selected.size, files = this.picked().filter(p => !this.isDir(p));
    const b = (key, label, fn, tone) => this.button(`fs-${key}`, label, fn, t, tone);
    const bar = v_flex().id("files-selection").flex_none().gap(5).mb(4).px(8).py(6).rounded(7).bg(t.raised).text_size(12);
    if (n) bar.child(h_flex().gap(5).flex_wrap().items_center()
      .child(div().flex_none().text_color(t.muted).child(`${n} selected`))
      .child(div().flex_1())
      .child(b("copy", "Copy", cx => this.remember("copy", cx)))
      .child(b("move", "Move", cx => this.remember("move", cx)))
      .when(Boolean(this.on) && files.length > 0, el => el.child(b("download", `Download${files.length < n ? ` ${files.length} files` : ""}`, cx => { for (const p of files) this.downloadFile(p, cx); this.clearSelection(cx); })))
      .child(b("path", "Copy path", cx => { cx.write_to_clipboard(this.picked().map(p => `${this.root}/${p}`).join("\n")); this.clearSelection(cx); }))
      .child(b("trash", "Move to Trash", cx => { this.manyTrash = true; cx.notify(); }, "danger"))
      .child(b("clear", "✕", cx => this.clearSelection(cx))));
    if (n && this.manyTrash) bar.child(h_flex().gap(6).items_center()
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`Move ${this.picked().length === 1 ? `“${baseOf(this.picked()[0])}”` : `${this.picked().length} items`} to the Trash?`))
      .child(b("trash-yes", "Move", cx => this.trashMany(cx), "danger"))
      .child(b("trash-no", "Cancel", cx => { this.manyTrash = false; cx.notify(); })));
    if (this.clip) bar.child(h_flex().gap(5).items_center()
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim)
        .child(`${this.clip.paths.length} to ${this.clip.mode === "move" ? "move" : "copy"}${(this.clip.on ?? null) !== (this.on ?? null) ? ` (from ${this.clip.on ?? "this computer"})` : ""} · into a subfolder: right-click it → Paste here`))
      .child(b("paste-root", `Paste into ${baseOf(this.root ?? "") || "/"}`, cx => this.paste("", cx), "primary"))
      .child(b("clip-x", "✕", cx => { this.clip = null; cx.notify(); })));
    if (this.busy) bar.child(div().text_color(t.dim).child(this.busy));
    return bar;
  }

  isDir(path) {
    return (this.entries.get(parentOf(path)) ?? []).some(e => e.name === baseOf(path) && e.dir);
  }

  trash(path, cx) {
    this.fileOp("trash", [`${this.root}/${path}`], [parentOf(path)], cx, () => {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder); this.entries.delete(folder);
      }
    });
  }

  button(id, label, onClick, t, tone) {
    return h_flex().id(id).h(22).px(8).items_center().rounded(6).flex_none().cursor_pointer().text_size(12)
      .border_1().border_color(tone === "danger" ? t.ansi1 : tone === "primary" ? t.solid : t.border)
      .text_color(tone === "danger" ? t.ansi1 : tone === "primary" ? t.solid_foreground : t.foreground).bg(tone === "primary" ? t.solid : t.raised)
      .hover(s => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }).child(label);
  }

  menuRow(path, dir, depth, t) {
    const b = (key, label, fn, tone) => this.button(`fm-${key}-${path}`, label, fn, t, tone);
    return h_flex().id(`fm-${path}`).flex_none().flex_wrap().gap(5).py(4).pl(8 + depth * 18 + 19).pr(8)
      .when(!dir && Boolean(this.on), el => el.child(b("download", "Download", cx => { this.menu = null; this.downloadFile(path, cx); })))
      .when(!dir && HTML.test(path), el => el.child(b("edit", "Edit", cx => { this.menu = null; this.show(path, cx); cx.notify(); })))
      .when(path !== "", el => el.child(b("rename", "Rename", cx => this.startEdit("rename", path, dir, cx))))
      .when(dir && Boolean(this.clip), el => el.child(b("paste", "Paste here", cx => this.paste(path, cx), "primary")))
      .child(b("file", "New file", cx => this.startEdit("file", path, dir, cx)))
      .child(b("folder", "New folder", cx => this.startEdit("folder", path, dir, cx)))
      .when(path !== "", el => el.child(b("trash", "Move to Trash", cx => { this.menu = null; this.trashing = path; cx.notify(); }, "danger")))
      .child(b("close", "✕", cx => this.closeEditing(cx)));
  }

  trashRow(path, depth, t) {
    return h_flex().id(`ft-${path}`).flex_none().gap(6).py(4).pl(8 + depth * 18 + 19).pr(8).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`Move “${baseOf(path)}” to the Trash?`))
      .child(this.button(`ft-yes-${path}`, "Move", cx => this.trash(path, cx), t, "danger"))
      .child(this.button(`ft-no-${path}`, "Cancel", cx => this.closeEditing(cx), t));
  }

  // the name field, replacing a row (rename) or as a new row (create)
  inputRow(id, depth, icon, t) {
    return h_flex().id(id).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center()
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.closeEditing(cx); } })
      .child(div().w(12).flex_none())
      .child(svg(`mods/files-plus/${icon}.svg`).size(14).flex_none().text_color(t.muted))
      .child(Input.new(this.edit.input).flex_1().min_w(0).h(24).px(6).rounded(6).border_1().border_color(t.accent).bg(t.background).text_size(13).text_color(t.foreground));
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    const edit = this.edit;
    if (edit && edit.mode !== "rename" && edit.parent === prefix)
      out.push(this.inputRow(`fe-new-${prefix}`, depth, edit.mode === "folder" ? "folder" : "file", t));
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
      if (edit?.mode === "rename" && edit.path === path) {
        out.push(this.inputRow(`fe-rename-${path}`, depth, entry.dir ? "folder" : "file", t));
        if (entry.dir && open) this.rows(path, depth + 1, out, t);
        continue;
      }
      this.visible.push(path);
      const picked = this.menu?.path === path || this.trashing === path || this.selected.has(path);
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .when(picked, el => el.bg(t.selected))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openMenu(path, entry.dir, cx); })
        .on_click((e, cx) => this.click(path, entry, e, cx))
        .on_drop((e, cx) => { cx.stop_propagation(); this.drop(e.paths, entry.dir ? path : prefix, cx); })
        .child(entry.dir ? svg(`mods/files-plus/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/files-plus/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(entry.mtime !== undefined && true, el => el.child(div().id(`file-meta-${path}`).flex_none().text_size(11).text_color(t.dim)
          .tooltip(`${entry.dir ? "" : `${(entry.size ?? 0).toLocaleString("en-US")} bytes · `}modified ${stamp(entry.mtime)}`)
          .child(!entry.dir && entry.size !== undefined ? `${bytes(entry.size)} · ${when(entry.mtime)}` : when(entry.mtime))))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (this.menu?.path === path) out.push(this.menuRow(path, entry.dir, depth, t));
      if (this.trashing === path) out.push(this.trashRow(path, depth, t));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    if (!this.viewer && key() !== this.context?.key) this.refresh(cx);
    const t = theme();
    // The theme turned light or dark: draw the diagrams again in its style.
    if (this.code && this.preview && PREVIEWABLE.test(this.file ?? "") && this.diagramsDark !== isDark(t)) { this.diagramsDark = isDark(t); this.loadDiagrams(cx); }
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key !== "f" || !(e.modifiers?.platform || e.modifiers?.control) || e.modifiers?.shift || e.modifiers?.alt) return;
        if (this.file && this.code) { cx.stop_propagation(); this.openFind(cx); }
      })
      .when(Boolean(this.viewer), el => el.child(this.viewerHeader(t)))
      .when(!this.viewer, el => el.child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted)
          .on_click((_e, cx) => this.leave(cx => { this.show(null); cx.notify(); }, cx)).child("←")))
        .child(div().font_semibold().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(Boolean(this.file) && this.dirty, el => el.child(div().flex_none().text_color(t.blocked).child("●")))
        .when(Boolean(this.file) && Boolean(this.code), el => el.child(this.findButton("files-find-open", t)))
        .when(Boolean(this.file) && Boolean(this.code) && PREVIEWABLE.test(this.file ?? ""), el => el.child(this.button("files-md-mode", this.preview ? "Source" : "Preview", cx => { this.preview = !this.preview; this.loadMdImages(cx); cx.notify(); }, t)))
        .when(Boolean(this.file) && Boolean(this.code) && this.preview && PREVIEWABLE.test(this.file ?? ""), el => el.child(this.pdfButton("files-md-pdf", t)))
        .when(this.pdf?.status === "ready", el => el.child(this.button("files-pdf-open", "Open", () => { exec(window()?.platform === "macos" ? "open" : "xdg-open", [this.pdf.local]).catch(() => null); }, t)))
        .when(Boolean(this.file) && this.editable, el => el.child(this.button("files-save", this.saving ? "Saving…" : "Save", cx => this.save(cx), t, this.dirty ? "primary" : undefined)))
        .when(Boolean(this.file) && Boolean(this.code) && !this.editable, el => el.child(div().flex_none().text_size(11).text_color(t.dim).child("read-only")))
        .when(!this.file && Boolean(this.root), el => el.child(div().id("files-search-open").w(20).flex_none().text_center().cursor_pointer().text_color(this.search ? t.accent : t.muted).hover(s => s.text_color(t.foreground))
          .tooltip("Search names or contents (⌘K)").on_click((_e, cx) => this.search ? this.closeSearch(cx) : this.openSearch(cx)).child("⌕")))
        .when(!this.file && Boolean(this.root), el => el.child(div().id("files-new").w(20).flex_none().text_center().cursor_pointer().text_color(t.muted).hover(s => s.text_color(t.foreground))
          .on_click((_e, cx) => this.menu?.path === "" ? this.closeEditing(cx) : this.openMenu("", true, cx)).child("+")))
        .when(Boolean(this.file) && (PREVIEWABLE.test(this.file ?? "") || PDF.test(this.file ?? "")), el => el.child(div().id("files-expand").w(20).flex_none().text_center().cursor_pointer().text_color(t.muted).hover(s => s.text_color(t.foreground))
          .tooltip("Open the preview in a big window").on_click(() => this.expand()).child("⤢")))))
      .when(!this.file && !this.viewer && Boolean(this.search), el => el.child(this.searchBar(t)))
      .when(Boolean(this.file) && Boolean(this.code) && Boolean(this.find), el => el.child(this.findBar(t)))
      .when(!this.file && !this.viewer, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .on_drop((e, cx) => this.drop(e.paths, "", cx))
        .on_mouse_down("right", (_e, cx) => this.openMenu("", true, cx))
        .when(this.menu?.path === "", el => el.child(this.menuRow("", true, -1, t)))
        .when(Boolean(this.opError), el => el.child(h_flex().id("files-op-error").flex_none().gap(6).p(8).items_start().text_size(12).text_color(t.ansi1)
          .child(div().flex_1().min_w(0).child(this.opError))
          .child(div().id("files-op-error-x").cursor_pointer().text_color(t.dim).on_click((_e, cx) => { this.opError = null; cx.notify(); }).child("✕"))))
        .when(this.selected.size > 0 || Boolean(this.clip), el => el.child(this.selectionBar(t)))
        .children((this.visible = [], this.searching() ? this.searchRows(t) : this.rows("", 0, [], t)))
        .when(!this.searching() && (Boolean(this.error) || !this.entries.get("")?.length), el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited && !this.searching(), el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file) && Boolean(this.leaving), el => el.child(h_flex().id("files-leave").flex_none().gap(6).px(14).py(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child("Unsaved changes"))
        .child(this.button("files-leave-save", "Save", cx => this.save(cx), t, "primary"))
        .child(this.button("files-leave-discard", "Discard", cx => { const next = this.leaving; this.leaving = null; this.dirty = false; next(cx); }, t, "danger"))
        .child(this.button("files-leave-cancel", "Cancel", cx => { this.leaving = null; cx.notify(); }, t))))
      .when(Boolean(this.file) && Boolean(this.saveError || this.saveNote), el => el.child(h_flex().id("files-save-status").flex_none().gap(6).px(14).py(4).items_center().text_size(12)
        .text_color(this.saveError ? t.ansi1 : t.dim)
        .child(div().flex_1().min_w(0).child(this.saveError || this.saveNote))
        .when(Boolean(this.saveError), el => el.child(this.button("files-reload", "Reload from disk", cx => { this.dirty = false; this.show(this.file, cx); }, t)))))
      .when(Boolean(this.file), el => el.child(this.pdf
        ? v_flex().id("files-pdf").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(8).on_size_change((size, cx) => this.measure(size, cx))
          .child(this.pdf.status === "ready" ? this.picture(this.pdf, "files-pdf-page", t) : div().text_size(12).text_color(this.pdf.status === "error" ? t.ansi1 : t.dim).child(this.pdf.note))
          .when(this.pdf.status === "ready", el => el.child(div().text_size(11).text_color(t.dim)
            .child(`Page 1${this.pdf.pages ? ` of ${this.pdf.pages}` : ""} · Open shows ${this.pdf.pages === 1 ? "it" : "every page"} in your PDF app`)))
        : this.code && this.preview
        ? v_flex().id("files-markdown").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.previewScroll).py(12).text_size(this.viewer ? 15 : 13)
          .on_size_change((size, cx) => this.measure(size, cx))
          .children(this.previewBlocks(t))
        : this.code
        ? v_flex().id("files-editor").flex_1().min_h(0)
          .on_key_down((e, cx) => {
            if (e.key === "s" && (e.modifiers?.platform || e.modifiers?.control) && !e.modifiers?.shift && !e.modifiers?.alt) { cx.stop_propagation(); this.save(cx); }
          })
          .child(Editor.new(this.code).flex_1().min_h(0))
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")))
      .when(Boolean(this.transfer), el => el.child(downloadView(this.transfer, t, (...a) => this.button(...a), cx => { this.transfer.cancelled = true; cx.notify(); }, this.queue.length)))
      .when(this.player.active, el => el.child(this.player.view(t, (...a) => this.button(...a))));
  }

  // ---- find in the open file: ⌕ / ⌘F, Enter (Shift+Enter back), ‹ ›, Esc

  findButton(id, t) {
    return div().id(id).w(20).flex_none().text_center().cursor_pointer().text_color(this.find ? t.accent : t.muted).hover(s => s.text_color(t.foreground))
      .tooltip("Find in this file (⌘K)").on_click((_e, cx) => this.find ? this.closeFind(cx) : this.openFind(cx)).child("⌕");
  }

  openFind(cx) {
    if (this.find) { this.find.input.focus(); return; }
    const input = InputState.new({ placeholder: "Find in this file…" });
    const f = this.find = { input, index: 0, q: null, text: null, matches: [] };
    input.on("change", (_e, cx) => { f.index = 0; this.findGo(0, cx); });
    input.on("submit", (e, cx) => this.findGo(e?.shift ? -1 : 1, cx));
    input.focus();
    cx.timer.after(50, () => { if (this.find === f) input.focus(); });
    cx.notify();
  }

  closeFind(cx) {
    this.find?.input.release(); this.find = null; this.findScroll = false;
    cx.notify();
  }

  // Offsets of the query (any case) in the file's text, at most 5,000; kept until either changes.
  findMatches() {
    const f = this.find;
    if (!f || !this.code) return [];
    const text = this.code.value(), q = f.input.value();
    if (f.text === text && f.q === q) return f.matches;
    const lower = text.toLowerCase(), ql = q.toLowerCase(), out = [];
    if (ql) for (let i = lower.indexOf(ql); i >= 0 && out.length < 5000; i = lower.indexOf(ql, i + ql.length)) out.push(i);
    f.text = text; f.q = q; f.matches = out;
    if (f.index >= out.length) f.index = 0;
    return out;
  }

  // Moves to the next (1), previous (-1) or current (0) match: selected in the source, scrolled to in the preview.
  findGo(step, cx) {
    const f = this.find, m = this.findMatches();
    if (!f) return;
    if (m.length) {
      f.index = (f.index + step + m.length) % m.length;
      if (this.preview) this.findScroll = true;
      else this.code.set_selected_range({ start: m[f.index], end: m[f.index] + f.input.value().length });
    }
    cx.notify();
  }

  // The source line (0-based) of the current match.
  findLine() {
    const m = this.findMatches(), at = m[this.find?.index ?? 0];
    if (at === undefined) return -1;
    const text = this.code.value();
    let line = 0;
    for (let i = text.indexOf("\n"); i >= 0 && i < at; i = text.indexOf("\n", i + 1)) line++;
    return line;
  }

  findBar(t) {
    const f = this.find, m = this.findMatches(), q = f.input.value();
    return h_flex().id("files-find").flex_none().gap(5).px(8).py(6).items_center().border_b(1).border_color(t.border)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.closeFind(cx); } })
      .child(Input.new(f.input).flex_1().min_w(0).h(26).px(6).rounded(6).border_1().border_color(t.accent).bg(t.background).text_size(13).text_color(t.foreground))
      .child(div().flex_none().text_size(11).text_color(q && !m.length ? t.ansi1 : t.dim)
        .child(!q ? "" : m.length ? `${f.index + 1} / ${m.length.toLocaleString("en-US")}${m.length >= 5000 ? "+" : ""}` : "No matches"))
      .child(this.button("files-find-prev", "‹", cx => this.findGo(-1, cx), t))
      .child(this.button("files-find-next", "›", cx => this.findGo(1, cx), t))
      .child(this.button("files-find-x", "✕", cx => this.closeFind(cx), t));
  }

  // The preview's blocks, each a direct child of the scroll area (so Find can scroll to one). While
  // finding, text is cut into paragraphs and the one with the current match is highlighted.
  previewBlocks(t) {
    const finding = Boolean(this.find?.input.value()) && this.findMatches().length > 0;
    const parts = finding ? splitBlocks(this.previewParts()) : this.previewParts();
    let current = -1;
    if (finding) {
      const line = this.findLine();
      parts.forEach((p, i) => { if ((p.line ?? 0) <= line) current = i; });
      if (this.findScroll && current >= 0) { this.previewScroll.scroll_to_item(current); this.findScroll = false; }
    }
    return parts.map((part, i) => v_flex().w_full().px(16).when(Boolean(this.viewer), el => el.max_w(VIEW_WIDTH).mx_auto())
      .when(i === current, el => el.bg(t.selected).rounded(6))
      .child(part.text !== undefined
        ? TextView.markdown(`files-md-${this.file}-${finding ? "f" : ""}${i}`, part.text).selectable(true).on_link_click((url, cx) => this.followLink(url, cx))
        : part.diagram ? this.mdDiagram(part, i, t) : this.mdImage(part, i, t)));
  }

  // ---- search: by file name (every file under the folder, filtered as you type) or by content (rg / git grep / grep)

  openSearch(cx) {
    if (this.search) { this.search.input.focus(); return; }
    const input = InputState.new({ placeholder: "Search this folder…" });
    const s = this.search = { input, mode: "names", query: "", list: null, listing: null, names: null, grep: null, searching: false, runs: 0, typed: 0, error: null };
    input.on("change", (_e, cx) => this.searchChanged(cx));
    input.on("submit", (_e, cx) => this.searchSubmit(cx));
    this.menu = null; this.edit = null; this.trashing = null;
    input.focus();
    cx.timer.after(50, () => { if (this.search === s) input.focus(); });
    this.runSearch(cx);
    cx.notify();
  }

  closeSearch(cx) {
    this.search?.input.release(); this.search = null;
    cx.notify();
  }

  // Results replace the tree while there is something typed.
  searching() { return Boolean(this.search?.input.value().trim()); }

  searchMode(mode, cx) {
    const s = this.search;
    if (!s || s.mode === mode) return;
    s.mode = mode; s.error = null;
    if (mode === "names") s.list = null; // the folder may have changed meanwhile
    s.input.focus();
    this.runSearch(cx);
  }

  // Names filter at once; contents run 400 ms after the last key (or on Enter).
  searchChanged(cx) {
    const s = this.search;
    if (!s) return;
    if (s.mode === "names") { this.runSearch(cx); return; }
    const typed = ++s.typed;
    cx.timer.after(400, cx => { if (this.search === s && s.typed === typed) this.runSearch(cx); });
    cx.notify();
  }

  searchSubmit(cx) {
    const s = this.search;
    if (!s) return;
    if (s.mode === "contents") { s.typed++; this.runSearch(cx); return; }
    const first = s.names?.items[0];
    if (first) this.openHit(first, cx);
  }

  runSearch(cx) {
    const s = this.search;
    if (!s || !this.root) return;
    const query = s.input.value().trim(), context = this.context, root = this.root, on = this.on ?? null;
    s.query = query;
    if (!on && window()?.platform === "windows") { s.error = "Search needs sh, not available on Windows yet"; cx.notify(); return; }
    if (s.mode === "names") {
      if (s.list) { s.names = query ? matchNames(s.list.entries, query) : null; cx.notify(); return; }
      if (s.listing === context) return;
      s.listing = context; s.error = null; cx.notify();
      cx.spawn(async cx => {
        try {
          const list = await listAll(root, on);
          if (this.search === s && s.listing === context && this.current(context)) { s.list = list; s.names = s.query ? matchNames(list.entries, s.query) : null; }
        } catch (e) { if (this.search === s && s.listing === context) s.error = String(e?.message ?? e); }
        finally { if (this.search === s && s.listing === context) s.listing = null; cx.notify(); }
      });
      return;
    }
    if (query.length < 2) { s.grep = null; s.searching = false; s.runs++; cx.notify(); return; }
    if (s.grep?.query === query && s.grep.context === context) return;
    const run = ++s.runs;
    s.searching = true; s.error = null; cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await grepContents(root, on, query);
        if (this.search === s && s.runs === run && this.current(context)) s.grep = { ...r, query, context };
      } catch (e) { if (this.search === s && s.runs === run) s.error = String(e?.message ?? e); }
      finally { if (this.search === s && s.runs === run) s.searching = false; cx.notify(); }
    });
  }

  // The input, Names / Contents, and what the search found.
  searchBar(t) {
    const s = this.search, q = s.input.value().trim(), g = s.grep?.query === q ? s.grep : null;
    const n = x => x.toLocaleString("en-US");
    const status = s.error ? s.error
      : s.mode === "names"
        ? s.listing ? "Reading the file list…"
        : !s.list ? ""
        : !q ? `${n(s.list.entries.length)} entries${s.list.limited ? " (the first ones)" : ""}`
        : !s.names?.total ? "No matching names"
        : `${n(s.names.total)} ${s.names.total === 1 ? "match" : "matches"}${s.names.total > s.names.items.length ? `, first ${n(s.names.items.length)} shown` : ""}`
      : q.length < 2 ? "Type at least 2 characters"
        : s.searching ? "Searching…"
        : !g ? "Enter searches"
        : !g.count ? `No matches · ${g.tool}`
        : `${n(g.count)} ${g.count === 1 ? "line" : "lines"} in ${n(g.files.length)} ${g.files.length === 1 ? "file" : "files"}${g.limited ? ` (first ${n(MAX_LINES)})` : ""} · ${g.tool}`;
    return v_flex().id("files-search").flex_none().gap(5).px(8).pt(8).pb(6).border_b(1).border_color(t.border)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.closeSearch(cx); } })
      .child(h_flex().gap(5).items_center()
        .child(Input.new(s.input).flex_1().min_w(0).h(26).px(6).rounded(6).border_1().border_color(t.accent).bg(t.background).text_size(13).text_color(t.foreground))
        .child(this.button("files-search-x", "✕", cx => this.closeSearch(cx), t)))
      .child(h_flex().gap(5).items_center()
        .child(this.button("files-search-names", "Names", cx => this.searchMode("names", cx), t, s.mode === "names" ? "primary" : undefined))
        .child(this.button("files-search-text", "Contents", cx => this.searchMode("contents", cx), t, s.mode === "contents" ? "primary" : undefined))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(11).text_color(s.error ? t.ansi1 : t.dim).child(status)));
  }

  // Text with the matched parts in the accent color.
  marked(text, query, whole, t) {
    return h_flex().min_w(0).overflow_hidden().children(highlight(text, query, whole).map(seg =>
      div().flex_none().whitespace_nowrap().when(seg.hit, el => el.text_color(t.accent).font_semibold()).child(seg.s)));
  }

  searchRows(t) {
    const s = this.search, q = s.input.value().trim(), out = [];
    if (s.mode === "names") {
      for (const e of s.names?.items ?? []) {
        const mark = this.marks[`${this.root}/${e.path}`];
        out.push(h_flex().id(`fsr-${e.path}`).h(28).flex_none().px(8).gap(7).items_center().rounded(7).cursor_pointer().hover(st => st.bg(t.hover))
          .tooltip(e.path).on_click((_e, cx) => this.openHit(e, cx))
          .child(svg(`mods/files-plus/${e.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
          .child(this.marked(baseOf(e.path), q, false, t))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(parentOf(e.path)))
          .when(Boolean(mark), el => el.child(div().flex_none().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      }
      return out;
    }
    const g = s.grep?.query === q ? s.grep : null;
    let shown = 0;
    for (const f of g?.files ?? []) {
      if (shown >= 600) { out.push(div().p(8).text_size(11).text_color(t.dim).child("More matches: type more to narrow the search")); break; }
      out.push(h_flex().id(`fsf-${f.path}`).h(26).flex_none().px(8).mt(out.length ? 4 : 0).gap(7).items_center().rounded(7).cursor_pointer().hover(st => st.bg(t.hover))
        .tooltip(f.path).on_click((_e, cx) => this.openLine(f.path, f.lines[0]?.line, q, cx))
        .child(svg("mods/files-plus/file.svg").size(14).flex_none().text_color(t.muted))
        .child(div().flex_none().font_semibold().child(baseOf(f.path)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(parentOf(f.path)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(f.lines.length))));
      for (const l of f.lines) {
        if (shown++ >= 600) break;
        out.push(h_flex().id(`fsl-${f.path}:${l.line}`).h(20).flex_none().pl(14).pr(8).gap(8).items_center().rounded(5).cursor_pointer().hover(st => st.bg(t.hover))
          .on_click((_e, cx) => this.openLine(f.path, l.line, q, cx))
          .child(div().w(34).flex_none().text_right().text_size(11).text_color(t.dim).child(String(l.line)))
          .child(this.marked(excerpt(l.text, q), q, true, t).flex_1().font_family(settings().font_family).text_size(12).text_color(t.muted)));
      }
    }
    return out;
  }

  // A name hit: a folder opens in the tree (with its parents), a file opens as a click on it would.
  openHit(e, cx) {
    if (!e.dir) { this.anchor = e.path; this.open(e.path, { name: baseOf(e.path), dir: false }, cx); cx.notify(); return; }
    const parts = e.path.split("/");
    for (let i = 1; i <= parts.length; i++) { const f = parts.slice(0, i).join("/"); if (!this.folders.has(f)) this.toggle(f, cx); }
    this.closeSearch(cx);
  }

  // A content hit: the file's source with the match selected (← comes back to the results).
  openLine(path, line, query, cx) {
    this.show(path, cx, null, line ? { line, query } : undefined);
    cx.notify();
  }

  // Selects the match on `at.line` (or the whole line) and puts the keyboard there; again once the editor is drawn.
  reveal(code, at, cx) {
    const apply = () => {
      if (this.code !== code) return;
      const lines = code.value().split("\n"), i = Math.max(0, Math.min(at.line - 1, lines.length - 1));
      let start = 0;
      for (let k = 0; k < i; k++) start += lines[k].length + 1;
      const k = at.query ? lines[i].toLowerCase().indexOf(at.query.toLowerCase()) : -1;
      code.set_selected_range(k >= 0 ? { start: start + k, end: start + k + at.query.length } : { start, end: start + lines[i].length });
      code.focus();
    };
    apply();
    cx.timer.after(80, () => apply());
  }

  // Opens a file by kind: folder, image, audio (bar below), video (system player), else text.
  open(path, entry, cx) {
    if (entry.dir) return this.toggle(path, cx);
    if (IMAGE.test(entry.name)) return this.openImage(path);
    if (AUDIO.test(entry.name)) { this.player.play(`${this.root}/${path}`, this.on ?? null, cx); cx.notify(); return; }
    if (VIDEO.test(entry.name)) return this.fetch(openVideo, path, cx);
    if (HTML.test(entry.name)) return this.fetch(openInBrowser, path, cx); // Edit: right-click menu
    this.show(path, cx);
  }

  // Runs openVideo / openInBrowser; a file on another machine is copied first, shown in the transfer bar.
  // Opening another one cancels the previous open (downloads and uploads stay queued).
  fetch(opener, path, cx) {
    const src = `${this.root}/${path}`, on = this.on ?? null;
    if (!on) { opener(src, null); return; }
    for (const job of [this.transfer, ...this.queue]) if (job?.kind === "open") job.cancelled = true;
    this.queue = this.queue.filter(job => !job.cancelled);
    this.enqueue({ ...newDownload(baseOf(path)), kind: "open", run: hooks => opener(src, on, hooks) }, cx);
  }

  // Saves a file of the space's machine to ~/Downloads.
  downloadFile(path, cx) {
    const src = `${this.root}/${path}`, on = this.on;
    this.enqueue({ ...newDownload(baseOf(path)), kind: "download", run: async hooks => {
      const dst = await download(src, on, hooks);
      const shown = dst.startsWith(home() + "/") ? `~${dst.slice(home().length)}` : dst;
      notify({ title: "Downloaded", body: shown, timeout: 5000 });
    } }, cx);
  }

  // Files dropped from Finder: uploaded into `folder` (relative to the root, "" for the root), one after another.
  drop(paths, folder, cx) {
    const key = `${folder}\n${paths.join("\n")}`;
    if (this.lastDrop?.key === key && Date.now() - this.lastDrop.at < 1000) return; // a row and the tree both got it
    this.lastDrop = { key, at: Date.now() };
    const root = this.root, on = this.on ?? null, context = this.context;
    if (!root || !paths?.length) return;
    if (folder && !this.folders.has(folder)) this.toggle(folder, cx);
    for (const src of paths) {
      const name = baseOf(src.replace(/\/+$/, ""));
      const dst = `${root}/${folder ? `${folder}/` : ""}${name}`;
      this.enqueue({ ...newDownload(name, true), kind: "upload", run: async hooks => {
        await upload(src, on, dst, hooks);
        if (this.current(context)) { await this.loadFolder(folder, context).catch(() => null); }
      } }, cx);
    }
  }

  // Transfers run one at a time; the bar shows the running one and how many wait.
  enqueue(job, cx) {
    this.queue.push(job);
    if (!this.transfer) this.next(cx); else cx.notify();
  }

  next(cx) {
    const job = this.transfer = this.queue.shift() ?? null;
    cx.notify();
    if (!job) return;
    job.startedAt = Date.now();
    cx.spawn(async cx => {
      try {
        await job.run({
          progress: (done, total) => { job.done = done; job.total = total; if (this.transfer === job) cx.notify(); },
          cancelled: () => job.cancelled,
        });
      } catch (e) {
        if (!e?.cancelled) notify({ title: job.up ? "Upload failed" : "Download failed", body: `${job.name}: ${String(e?.message ?? e)}`, level: "error" });
      } finally { if (this.transfer === job) this.next(cx); }
    });
  }

  // The width for pictures in the preview: the pane in unzoomed px, minus the padding.
  measure(size, cx) {
    const zoom = Number(settings()?.zoom) > 0 ? Number(settings().zoom) : 1;
    const width = Math.max(80, Math.min(Math.floor(size.width / zoom), this.viewer && !DIAGRAM_FILE.test(this.file ?? "") && !this.pdf ? VIEW_WIDTH : Infinity) - 32);
    if (width !== this.viewWidth) { this.viewWidth = width; cx.notify(); }
  }

  // A staged picture ({ rel, w, h }) at its size, never wider than the pane; unknown size: a box it fits in.
  picture(p, id, t) {
    const max = this.viewWidth ?? 360, s = p.w && p.h ? Math.min(1, max / p.w) : 0;
    return div().id(id).flex_none().child(s ? image(p.rel).w(p.w * s).h(p.h * s) : image(p.rel).w(Math.min(max, 480)).h(240));
  }

  // Where a Markdown image points: absolute, here or on the space's machine.
  mdImagePath(src) {
    let p = src;
    try { p = decodeURIComponent(src); } catch { /* keep it */ }
    p = p.replace(/^file:\/\//, "").split(/[?#]/)[0];
    const parts = [];
    for (const x of (p.startsWith("/") ? p : `${this.root}/${parentOf(this.file ?? "")}/${p}`).split("/")) {
      if (x === "..") parts.pop(); else if (x && x !== ".") parts.push(x);
    }
    return "/" + parts.join("/");
  }

  // Copies the preview's images into the app folder (image() loads only there), one after another.
  loadMdImages(cx) {
    if (!this.code || !this.preview || !PREVIEWABLE.test(this.file ?? "")) return;
    this.loadDiagrams(cx);
    const on = this.on ?? null, images = this.mdImages;
    const todo = [...new Set(this.previewParts().filter(p => p.image).map(p => this.mdImagePath(p.image)))]
      .slice(0, MAX_MD_IMAGES).filter(abs => !images.has(abs));
    if (!todo.length) return;
    for (const abs of todo) images.set(abs, { status: "loading" });
    cx.spawn(async cx => {
      for (const abs of todo) {
        if (this.mdImages !== images) return;
        const entry = images.get(abs);
        try {
          if (!IMAGE.test(abs)) throw new Error("not an image");
          Object.assign(entry, await stageImage(abs, on), { status: "ready" });
        } catch (e) { Object.assign(entry, { status: "error", error: String(e?.message ?? e) }); }
        cx.notify();
      }
    });
  }

  // What Preview shows: a diagram file is one diagram, Markdown is split by mdParts.
  previewParts() {
    const text = this.code?.value() ?? "", m = (this.file ?? "").match(DIAGRAM_FILE);
    if (!m) return mdParts(text);
    return text.trim() ? [{ diagram: m[1].toLowerCase() === "bpmn" ? "bpmn" : "mermaid", source: text }] : [{ text: "*Empty diagram file*" }];
  }

  // Draws the preview's Mermaid and BPMN blocks, all in one run; again when the theme turns light/dark.
  loadDiagrams(cx) {
    const dark = isDark(theme()), diagrams = this.diagrams;
    const todo = [...new Map(this.previewParts().filter(p => p.diagram).slice(0, MAX_DIAGRAMS)
      .map(p => [`${dark}:${p.diagram}:${p.source}`, { kind: p.diagram, source: p.source }])).entries()]
      .filter(([k]) => !diagrams.has(k));
    if (!todo.length) return;
    for (const [k] of todo) diagrams.set(k, { status: "loading" });
    cx.spawn(async cx => {
      let out;
      try { out = await renderDiagrams(todo.map(([, d]) => d), dark); }
      catch (e) { out = todo.map(() => ({ error: String(e?.message ?? e) })); }
      todo.forEach(([k], i) => Object.assign(diagrams.get(k), out[i], { status: out[i].error ? "error" : "ready" }));
      if (this.diagrams === diagrams) cx.notify();
    });
  }

  // A diagram: the picture (a click opens it in the viewer to zoom), or its state; an error shows the source too.
  mdDiagram(part, i, t) {
    const label = part.diagram === "bpmn" ? "BPMN" : "Mermaid";
    const e = this.diagrams.get(`${isDark(t)}:${part.diagram}:${part.source}`);
    if (e?.status === "ready") return div().id(`files-md-dia-${i}`).flex_none().py(6).cursor_pointer()
      .on_click(() => openOverlay({ mod: "image-viewer-plus", kind: "dialog", width: 920, height: 0.85, props: { file: e.file, fileOn: null, files: [e.file] } }))
      .child(this.picture(e, `files-md-dia-pic-${i}`, t));
    return v_flex().id(`files-md-dia-${i}`).flex_none().py(4).gap(4)
      .child(div().text_size(12).text_color(e?.status === "error" ? t.ansi1 : t.dim)
        .child(e?.status === "error" ? `◇ ${label} diagram: ${e.error}` : `◇ Drawing the ${label} diagram…`))
      .when(e?.status === "error" && !DIAGRAM_FILE.test(this.file ?? ""), el => el.child(TextView.markdown(`files-md-dia-src-${this.file}-${i}`, "```" + (part.diagram === "bpmn" ? "xml" : "") + "\n" + part.source + "\n```").selectable(true)));
  }

  mdImage(part, i, t) {
    const abs = this.mdImagePath(part.image), e = this.mdImages.get(abs), label = part.alt || baseOf(abs);
    if (e?.status === "ready") return div().id(`files-md-img-${i}`).flex_none().py(6).cursor_pointer()
      .on_click(() => { if (abs.startsWith(`${this.root}/`)) this.openImage(abs.slice(this.root.length + 1)); })
      .child(this.picture(e, `files-md-pic-${i}`, t));
    return div().id(`files-md-img-${i}`).flex_none().py(4).text_size(12).text_color(e?.status === "error" ? t.ansi1 : t.dim)
      .child(e?.status === "error" ? `🖼 ${label}: ${e.error}` : !e ? `🖼 ${label}` : `🖼 ${label} …`);
  }

  // A PDF: its first page rendered here (copied first from another machine), Open for the rest.
  loadPdf(path, cx) {
    const src = `${this.root}/${path}`, on = this.on ?? null;
    const pdf = this.pdf = { status: "loading", note: "Rendering the first page…" };
    cx.spawn(async cx => {
      try {
        const r = await pdfPreview(src, on, {
          progress: (done, total) => { pdf.note = `Copying from ${on}… ${Math.round(done / Math.max(1, total) * 100)} %`; if (this.pdf === pdf) cx.notify(); },
          cancelled: () => this.pdf !== pdf,
        });
        Object.assign(pdf, r, { status: "ready" });
      } catch (e) { if (!e?.cancelled) Object.assign(pdf, { status: "error", note: `Cannot preview this PDF: ${String(e?.message ?? e)}` }); }
      finally { if (this.pdf === pdf) cx.notify(); }
    });
  }

  // A link in the Markdown preview: web links open in the browser, relative ones open that file here.
  followLink(url, cx) {
    if (/^(https?|mailto):/i.test(url)) { exec("open", [url]).catch(() => null); return; }
    let target = decodeURIComponent(url.replace(/^file:\/\//, "").split("#")[0]);
    if (!target) return;
    if (target.startsWith(this.root + "/")) target = target.slice(this.root.length + 1);
    else if (target.startsWith("/")) return;
    else target = [parentOf(this.file ?? ""), target].filter(Boolean).join("/");
    const parts = [];
    for (const part of target.split("/")) { if (part === "..") parts.pop(); else if (part && part !== ".") parts.push(part); }
    const rel = parts.join("/");
    if (!rel) return;
    if (IMAGE.test(rel)) return this.openImage(rel);
    if (this.viewer) { this.history.push(this.file); this.show(rel, cx); cx.notify(); return; }
    this.leave(cx => this.show(rel, cx), cx);
  }

  // PDF: the preview (with its images and diagrams, for paper) printed to ~/Downloads, then opened.
  pdfButton(id, t) {
    return this.button(id, this.exporting === this.file ? "Exporting…" : "PDF", cx => this.exportPdf(cx), t)
      .tooltip("Export the preview to a PDF in ~/Downloads");
  }

  exportPdf(cx) {
    const file = this.file, on = this.on ?? null;
    if (!file || !this.code || this.exporting) return;
    const text = this.code.value(), kind = file.match(DIAGRAM_FILE)?.[1].toLowerCase();
    const markdown = !kind ? text : "```" + (kind === "bpmn" ? "bpmn" : "mermaid") + "\n" + text + "\n```\n";
    const dec = s => { try { return decodeURIComponent(s); } catch { return s; } };
    const images = [...new Map(mdParts(markdown).filter(p => p.image && IMAGE.test(this.mdImagePath(p.image)))
      .map(p => [p.image, { src: dec(p.image), abs: this.mdImagePath(p.image) }])).values()].slice(0, MAX_MD_IMAGES);
    this.exporting = file; cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await exportPdf(markdown, baseOf(file), images, `${this.root}/${parentOf(file)}`, on);
        const shown = r.path.startsWith(home() + "/") ? `~${r.path.slice(home().length)}` : r.path;
        const notes = [r.errors && `${r.errors} diagram${r.errors > 1 ? "s" : ""} could not be drawn`, r.missing && `${r.missing} image${r.missing > 1 ? "s" : ""} missing`].filter(Boolean);
        notify({ title: "Exported to PDF", body: [shown, ...notes].join(" · "), timeout: 6000 });
        exec(window()?.platform === "macos" ? "open" : "xdg-open", [r.path]).catch(() => null);
      } catch (e) { notify({ title: "PDF export failed", body: String(e?.message ?? e), level: "error" }); }
      finally { this.exporting = null; cx.notify(); }
    });
  }

  // Opens the shown file's preview in the viewer window.
  expand() {
    openOverlay({ mod: "files-plus", kind: "dialog", width: 0.92, height: 0.92,
      props: { view: true, root: this.root, file: this.file, on: this.on ?? null } });
  }

  // The viewer window's header: ← back through followed links, the file, Source / Preview, Open, ✕.
  viewerHeader(t) {
    return h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .when(this.history.length > 0, el => el.child(div().id("files-view-back").w(20).cursor_pointer().text_color(t.muted)
        .on_click((_e, cx) => { this.show(this.history.pop(), cx); cx.notify(); }).child("←")))
      .child(div().flex_1().min_w(0).truncate().font_semibold().child(this.file ?? ""))
      .when(Boolean(this.code), el => el.child(this.findButton("files-view-find", t)))
      .when(Boolean(this.code) && PREVIEWABLE.test(this.file ?? ""), el => el.child(this.button("files-view-mode", this.preview ? "Source" : "Preview", cx => { this.preview = !this.preview; this.loadMdImages(cx); cx.notify(); }, t)))
      .when(Boolean(this.code) && this.preview && PREVIEWABLE.test(this.file ?? ""), el => el.child(this.pdfButton("files-view-pdf", t)))
      .when(this.pdf?.status === "ready", el => el.child(this.button("files-view-open", "Open", () => { exec(window()?.platform === "macos" ? "open" : "xdg-open", [this.pdf.local]).catch(() => null); }, t)))
      .child(div().id("files-view-close").w(20).flex_none().text_center().cursor_pointer().text_color(t.muted).hover(s => s.text_color(t.foreground))
        .on_click(() => closeOverlay(props()?.overlay)).child("✕"));
  }

  async close(_cx) {
    if (this.viewer && shared(VIEWER_OPEN) === this.viewerId) setShared(VIEWER_OPEN, null);
    for (const job of [this.transfer, ...this.queue]) if (job) job.cancelled = true;
    const pid = this.player?.track?.pid;
    if (pid) await exec("kill", [String(pid)]).catch(() => null);
  }
}
