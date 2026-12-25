#!/usr/bin/env node
"use strict";
// follow-my-rules: when Claude Code opens or changes files through the shell,
// this gives it the nested CLAUDE.md files and path-scoped rules it missed.
// No dependencies, no network. State is one small file per session in the temp folder.

const fs = require("fs");
const os = require("os");
const path = require("path");

const MAX_CONTEXT = 9000; // Claude Code cuts hook text at 10,000 characters
const MAX_TOKENS = 300;
const MAX_FILES = 200;

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const slashes = (p) => p.replace(/\\/g, "/");
const same = (a, b) => path.relative(a, b) === "";
/** Path of `file` inside `dir` with forward slashes, or null when it is outside. */
function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel) ? null : slashes(rel);
}

// ---------------------------------------------------------------- globs

/** Turns {a,b} into separate patterns. */
function braces(glob) {
  const m = glob.match(/\{([^{}]*)\}/);
  if (!m || !m[1].includes(",")) return [glob];
  return m[1].split(",").flatMap((part) => braces(glob.slice(0, m.index) + part + glob.slice(m.index + m[0].length)));
}

function globToRegex(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "[" && glob.indexOf("]", i + 2) > 0) {
      const end = glob.indexOf("]", i + 2);
      out += "[" + glob.slice(i + 1, end).replace(/\\/g, "\\\\") + "]";
      i = end;
    } else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + out + "$", process.platform === "win32" ? "i" : "");
}

/**
 * Same rules as Claude Code, which reads `paths:` like a .gitignore: no slash means any depth,
 * a folder means everything in it, letter case is ignored and a leading ! takes files out again.
 */
function matches(patterns, rel) {
  let hit = false;
  for (const raw of patterns.flatMap(braces)) {
    const not = raw.startsWith("!");
    let glob = not ? raw.slice(1) : raw;
    if (glob.startsWith("./")) continue;
    if (glob.endsWith("/**") && glob.length > 3) glob = glob.slice(0, -3);
    const folderOnly = glob.endsWith("/");
    glob = glob.replace(/\/$/, "");
    glob = glob.includes("/") ? glob.replace(/^\//, "") : "**/" + glob;
    try {
      const re = new RegExp(globToRegex(glob).source.slice(0, -1) + (folderOnly ? "/" : "(?:/|$)"), "i");
      if (re.test(rel)) hit = !not;
    } catch {}
  }
  return hit;
}

// ---------------------------------------------------------------- which files a command names

/** Git Bash writes C:\x as /c/x. */
const native = (p) => (process.platform === "win32" ? p.replace(/^\/([a-zA-Z])(?=\/|$)/, "$1:/") : p);

/** These name files without opening them. */
const ONLY_NAMES = /^\s*(ls|dir|cd|pushd|popd|pwd|echo|printf|mkdir|rmdir|which|type\s+-|test|\[|tree|du|stat|Get-ChildItem|gci|Set-Location|sl|Test-Path|Write-Output|Write-Host)(\s|$)/i;

/** Existing files and folders that a shell command opens. Heredoc and script text counts too. */
function pathsIn(command, cwd) {
  const bases = [cwd];
  const files = new Set();
  const dirs = new Set();
  let tokens = 0;
  // Only split where a new command starts, so quoted text stays with its command.
  for (const part of String(command).split(/&&|\|\||[;\n|]/)) {
    const cd = part.match(/^\s*\(?\s*(?:cd|pushd|Set-Location|sl)\s+(?:--\s+|-Path\s+|-LiteralPath\s+)?("[^"]+"|'[^']+'|[^\s)]+)/i);
    if (cd) {
      const dir = path.resolve(bases[bases.length - 1], native(cd[1].replace(/^["']|["']$/g, "")));
      if (isDir(dir)) bases.push(dir);
      continue;
    }
    if (ONLY_NAMES.test(part) && !/>/.test(part)) continue;
    const found = [
      ...[...part.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] || m[2]), // names with spaces
      ...(part.match(/[^\s"'`<>=(),:]+(?::[\\/][^\s"'`<>=(),:]*)?/g) || []),
    ];
    for (const token of found) {
      if (++tokens > MAX_TOKENS) return { files: [...files], dirs: [...dirs] };
      if (/^-/.test(token) || token.length > 400 || token === "/" || /[\0$]/.test(token)) continue;
      for (const base of bases) {
        const full = path.resolve(base, native(token));
        if (/[*?]/.test(token)) expand(full, files);
        else if (isFile(full)) files.add(full);
        else if (isDir(full) && !/^\.{1,2}[\\/]?$/.test(token)) dirs.add(full);
      }
    }
  }
  return { files: [...files].slice(0, MAX_FILES), dirs: [...dirs].slice(0, MAX_FILES) };
}

/** src/*.ts, but only a wildcard in the last part of the path. */
function expand(pattern, files) {
  const dir = path.dirname(pattern);
  if (/[*?]/.test(dir)) return;
  try {
    const re = globToRegex(path.basename(pattern));
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (files.size >= MAX_FILES) return;
      if (e.isFile() && !e.name.startsWith(".") && re.test(e.name)) files.add(path.join(dir, e.name));
    }
  } catch {}
}

// ---------------------------------------------------------------- instruction files

function splitFrontmatter(text) {
  const m = text.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  return m ? { head: m[1], body: m[2] } : { head: "", body: text };
}

/** The `paths:` of a rule, or null when it has none (Claude Code loads those at the start). */
function pathsOf(head) {
  const lines = head.split(/\r?\n/);
  const at = lines.findIndex((l) => /^paths\s*:/.test(l));
  if (at < 0) return null;
  const clean = (s) => s.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  const inline = lines[at].replace(/^paths\s*:/, "").trim();
  if (inline) {
    // Split on commas that are not inside {a,b}.
    return inline.replace(/^\[|\]$/g, "").split(/,(?![^{]*\})/).map(clean).filter(Boolean);
  }
  const list = [];
  for (const l of lines.slice(at + 1)) {
    const item = l.match(/^\s*-\s+(.*)$/);
    if (item) list.push(clean(item[1]));
    else if (l.trim() && !/^\s*#/.test(l)) break;
  }
  return list.filter(Boolean);
}

function markdownIn(dir, depth = 0, out = []) {
  if (depth > 6 || out.length > 500) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch {}
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) markdownIn(full, depth + 1, out);
    else if (/\.md$/i.test(e.name) && isFile(full)) out.push(full);
  }
  return out;
}

const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

/** Files the user told Claude Code never to load. */
function exclusions(root) {
  const list = [];
  for (const f of [path.join(configDir(), "settings.json"), path.join(root, ".claude", "settings.json"), path.join(root, ".claude", "settings.local.json")]) {
    try { list.push(...(JSON.parse(fs.readFileSync(f, "utf8")).claudeMdExcludes || [])); } catch {}
  }
  return (file) => list.some((p) => typeof p === "string" && braces(slashes(p)).some((g) => globToRegex(g).test(slashes(file))));
}

/** Instruction files that apply to the given files and folders, outermost first. */
function instructionsFor({ files, dirs }, root) {
  const found = new Set();
  const seen = new Set();
  for (const start of [...files.map((f) => path.dirname(f)), ...dirs]) {
    const chain = [];
    for (let d = start; inside(root, d); d = path.dirname(d)) { // stops at the root, which is loaded at the start
      if (seen.has(d)) break;
      seen.add(d);
      chain.unshift(path.join(d, "CLAUDE.md"), path.join(d, "CLAUDE.local.md"));
    }
    chain.filter(isFile).forEach((f) => found.add(f));
  }
  const rels = files.map((f) => inside(root, f)).filter(Boolean);
  if (rels.length) {
    for (const rule of [...markdownIn(path.join(configDir(), "rules")), ...markdownIn(path.join(root, ".claude", "rules"))]) {
      let paths = null;
      try { paths = pathsOf(splitFrontmatter(fs.readFileSync(rule, "utf8")).head); } catch {}
      if (paths && rels.some((r) => matches(paths, r))) found.add(rule);
    }
  }
  const excluded = exclusions(root);
  return [...found].filter((f) => !excluded(f));
}

// ---------------------------------------------------------------- hook

const stateDir = () => process.env.FOLLOW_MY_RULES_DIR || path.join(os.tmpdir(), "follow-my-rules");
/** A subagent has its own context, so it gets its own record. */
const stateFile = (e) => path.join(stateDir(), `${e.session_id || "none"}-${e.agent_id || "main"}`.replace(/[^\w-]/g, "_") + ".txt");

function loaded(event) {
  try { return fs.readFileSync(stateFile(event), "utf8").split("\n").filter(Boolean); } catch { return []; }
}
function remember(event, files) {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  fs.appendFileSync(stateFile(event), files.map((f) => f + "\n").join(""), { mode: 0o600 });
}

/**
 * Newer versions of Claude Code load instructions for a plain "cat one-file" too, but only after this
 * hook has run. For those commands, wait: if they have not arrived by the next command, add them then.
 */
function mayLoadItself(command, touched, root) {
  const cd = command.match(/^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*/);
  const rest = cd && same(root, path.resolve(root, native(cd[1].replace(/^["']|["']$/g, "")))) ? command.slice(cd[0].length) : command;
  return touched.files.length === 1 && !touched.dirs.length && /^\s*(cat|head|tail|nl|grep|sed\s+-n)\s[^|<>;&\n]*$/.test(rest);
}

function contextFor(event) {
  const root = path.resolve(process.env.CLAUDE_PROJECT_DIR || event.cwd);
  const command = String(event.tool_input.command);
  const record = loaded(event);
  const waiting = record.filter((l) => l.startsWith("?")).map((l) => l.slice(1));
  const touched = pathsIn(command, path.resolve(event.cwd || root));
  const isNew = (f, i, all) => !record.some((l) => !l.startsWith("?") && same(l, f)) && all.findIndex((g) => same(f, g)) === i && isFile(f);
  const now = instructionsFor(touched, root);
  const wait = mayLoadItself(command, touched, root) ? now.filter((f) => !waiting.some((w) => same(w, f))) : [];
  if (wait.length) remember(event, wait.filter(isNew).map((f) => "?" + f));
  const files = [...waiting, ...now].filter((f) => !wait.includes(f)).filter(isNew);
  if (!files.length) return null;
  let text = "Your shell commands touched files that have their own project instructions. " +
    "Claude Code loads these for its file tools but missed them here. Follow them from now on, and check that what you just did agrees with them.\n";
  const tooLong = [];
  for (const file of files) {
    const body = splitFrontmatter(fs.readFileSync(file, "utf8")).body.replace(/<!--[\s\S]*?-->/g, "").trim();
    const block = `\nContents of ${file}:\n\n${body}\n`;
    if (text.length + block.length > MAX_CONTEXT) tooLong.push(file);
    else if (body) text += block;
  }
  if (tooLong.length) text += `\nToo long to include. Open these with the Read tool before you continue:\n${tooLong.map((f) => "- " + f).join("\n")}\n`;
  remember(event, files);
  return text;
}

function hook() {
  // On any error stay silent, so the session goes on as before.
  try {
    const event = JSON.parse(fs.readFileSync(0, "utf8"));
    const name = event.hook_event_name;
    if (name === "InstructionsLoaded") {
      if (event.file_path) remember(event, [event.file_path]); // Claude Code loaded it by itself
    } else if (name === "SessionStart") {
      fs.rmSync(stateFile(event), { force: true }); // after /compact or /clear they are gone from memory
    } else if (event.tool_input && event.tool_input.command) {
      const additionalContext = contextFor(event);
      if (additionalContext) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext } }));
    }
  } catch (e) {
    if (process.env.FOLLOW_MY_RULES_DEBUG) process.stderr.write(String(e && e.stack) + "\n");
  }
}

// ---------------------------------------------------------------- install

const EVENTS = {
  PostToolUse: "Bash|PowerShell",
  PostToolUseFailure: "Bash|PowerShell",
  InstructionsLoaded: undefined,
  SessionStart: "compact|clear",
};
const isOurs = (h) => h && typeof h.command === "string" && /[\\/]follow-my-rules[\\/]cli\.js/.test(h.command);

function targets(project) {
  const base = project ? path.join(process.cwd(), ".claude") : configDir();
  return { settings: path.join(base, project ? "settings.local.json" : "settings.json"), script: path.join(base, "follow-my-rules", "cli.js") };
}

function readSettings(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (!text.trim()) return {};
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON, so nothing was changed. (${e.message})`); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${file} is not a JSON object, so nothing was changed.`);
  return data;
}

function withoutOurs(settings) {
  if (!settings.hooks) return settings;
  const hooks = {};
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const kept = groups
      .map((g) => (g && Array.isArray(g.hooks) && g.hooks.some(isOurs) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h)) } : g))
      .filter((g, i) => g === groups[i] || g.hooks.length);
    if (kept.length || !groups.length) hooks[event] = kept;
  }
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return next;
}

function saveSettings(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, file + ".follow-my-rules.bak");
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

function install(project) {
  const p = targets(project);
  const settings = withoutOurs(readSettings(p.settings));
  fs.mkdirSync(path.dirname(p.script), { recursive: true });
  if (path.resolve(__filename) !== path.resolve(p.script)) fs.copyFileSync(__filename, p.script);
  const command = `node "${slashes(p.script)}" hook`;
  const hooks = { ...(settings.hooks || {}) };
  for (const [event, matcher] of Object.entries(EVENTS)) {
    hooks[event] = [...(hooks[event] || []), { ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout: 10 }] }];
  }
  saveSettings(p.settings, { ...settings, hooks });
  console.log(`Installed in ${p.settings}\nStart a new Claude Code session to use it.`);
}

function uninstall(project) {
  const p = targets(project);
  if (fs.existsSync(p.settings)) saveSettings(p.settings, withoutOurs(readSettings(p.settings)));
  fs.rmSync(path.dirname(p.script), { recursive: true, force: true });
  console.log(`Removed from ${p.settings}`);
}

const HELP = `follow-my-rules: loads nested CLAUDE.md files and path-scoped rules when Claude Code uses the shell.

  follow-my-rules install [--project]     add the hooks to Claude Code
  follow-my-rules uninstall [--project]   remove them

--project uses .claude/settings.local.json in this folder instead of your user settings.`;

function main(argv) {
  const project = argv.includes("--project");
  try {
    if (argv[0] === "hook") hook();
    else if (argv[0] === "install") install(project);
    else if (argv[0] === "uninstall") uninstall(project);
    else {
      console.log(HELP);
      if (argv[0] && !/^(-h|--help|help)$/.test(argv[0])) process.exitCode = 1;
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { matches, pathsOf, pathsIn, instructionsFor };
