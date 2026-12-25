"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const { matches, pathsOf, pathsIn } = require("../cli.js");

const CLI = path.join(__dirname, "..", "cli.js");
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dir test ")));

/** A project, a config folder and a record folder of its own. */
function project() {
  const root = tmp(), config = tmp(), state = tmp();
  const put = (name, text) => {
    const f = path.join(root, name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  put("CLAUDE.md", "ROOT");
  put("api/CLAUDE.md", "API");
  put("api/v1/CLAUDE.md", "V1 <!-- hidden -->");
  put("api/v1/a.py", "a");
  put("web/a.ts", "t");
  put("web/my file.ts", "t");
  put("docs/x.md", "d");
  put(".claude/rules/web.md", '---\npaths:\n  - "web/**/*.ts"\n---\nWEBRULE');
  put(".claude/rules/always.md", "ALWAYS");
  const send = (name, extra = {}, id = "s") => {
    const r = spawnSync(process.execPath, [CLI, "hook"], {
      encoding: "utf8",
      input: JSON.stringify({ session_id: id, hook_event_name: name, cwd: root, ...extra }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: root, CLAUDE_CONFIG_DIR: config, FOLLOW_MY_RULES_DIR: state },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };
  const run = (command, extra = {}) => {
    const out = send(extra.fail ? "PostToolUseFailure" : "PostToolUse", { tool_name: "Bash", tool_input: { command }, ...extra });
    const text = out ? out.additionalContext : "";
    return ["ROOT", "API", "V1", "WEBRULE", "ALWAYS"].filter((m) => new RegExp(`\\n${m}\\b`).test(text)).join(" ");
  };
  return { root, config, put, send, run };
}

test("loads what a shell command missed, outermost first", () => {
  for (const [command, want] of Object.entries({
    "cat api/v1/a.py web/a.ts": "API V1 WEBRULE",
    "sed -i s/a/b/ api/v1/a.py": "API V1",
    "grep -rn foo api/v1": "API V1",
    "cd api && cat v1/a.py | head -5": "API V1",
    "cd api/v1; cat a.py": "API V1",
    "cat < web/a.ts": "WEBRULE",
    "echo x > web/a.ts": "WEBRULE",
    "cat web/*.ts": "WEBRULE",
    'cat "web/my file.ts" | head': "WEBRULE",
    "python3 - <<'PY'\nopen('api/v1/a.py').read()\nPY": "API V1",
    "head -3 ./api/v1/a.py | cat": "API V1",
    "tail -1 web/a.ts 2>/dev/null": "WEBRULE",
    "Get-Content -Path api/v1/a.py": "API V1",
    "git diff -- web/a.ts": "WEBRULE",
    "npm test": "", "ls api/v1": "", "cat docs/x.md": "", "cat CLAUDE.md": "", "cd api": "", "echo api/v1/a.py": "",
    "cat missing/a.py": "", "": "",
  })) assert.equal(project().run(command), want, command);
});

test("works with absolute paths, and ignores files outside the project", () => {
  const p = project();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, "CLAUDE.md"), "API"); fs.writeFileSync(path.join(outside, "f"), "x");
  assert.equal(p.run(`cat "${path.join(outside, "f")}"`), "");
  assert.equal(p.run(`cat "${path.join(p.root, "api", "v1", "a.py")}" | head`), "API V1");
});

test("a failed command counts too", () => {
  assert.equal(project().run("grep zzz web/a.ts | cat", { fail: true }), "WEBRULE");
});

test("says each thing once, and again after compaction", () => {
  const p = project();
  assert.equal(p.run("cat api/v1/a.py | head"), "API V1");
  assert.equal(p.run("cat api/v1/a.py web/a.ts"), "WEBRULE");
  assert.equal(p.run("cat api/v1/a.py | head"), "");
  assert.equal(p.run("cat api/v1/a.py | head", { agent_id: "sub" }), "API V1"); // a subagent has not seen it
  p.send("SessionStart", { source: "compact" });
  assert.equal(p.run("cat api/v1/a.py | head"), "API V1");
});

test("skips what Claude Code loaded by itself", () => {
  const p = project();
  p.send("InstructionsLoaded", { file_path: path.join(p.root, "api", "CLAUDE.md"), load_reason: "nested_traversal" });
  assert.equal(p.run("cat api/v1/a.py | head"), "V1");
});

test("waits when Claude Code may load them itself, then fills in what is missing", () => {
  for (const c of ["cat web/a.ts", "head -5 web/a.ts", "sed -n '1,5p' web/a.ts", 'cd "ROOT" && cat web/a.ts']) {
    const q = project();
    assert.equal(q.run(c.replace("ROOT", q.root.replace(/\\/g, "/"))), "", c);
  }
  const p = project();
  assert.equal(p.run("cat api/v1/a.py"), "");
  p.send("InstructionsLoaded", { file_path: path.join(p.root, "api", "CLAUDE.md"), load_reason: "nested_traversal" });
  assert.equal(p.run("npm test"), "V1");
  assert.equal(p.run("npm test"), "");
});

test("respects claudeMdExcludes, and drops comments", () => {
  const p = project();
  p.put(".claude/settings.json", JSON.stringify({ claudeMdExcludes: ["**/api/CLAUDE.md"] }));
  const out = p.send("PostToolUse", { tool_input: { command: "cat api/v1/a.py | head" } }).additionalContext;
  assert.match(out, /\nV1/); assert.doesNotMatch(out, /API|hidden/);
});

test("names files that are too long instead of cutting them", () => {
  const p = project();
  p.put("api/CLAUDE.md", "API\n" + "x".repeat(20000));
  const out = p.send("PostToolUse", { tool_input: { command: "cat api/v1/a.py | head" } }).additionalContext;
  assert.ok(out.length < 10000); assert.match(out, /Read tool[^]*api[\\/]CLAUDE\.md/); assert.match(out, /\nV1/);
});

test("reads the paths of a rule", () => {
  assert.deepEqual(pathsOf('paths:\n  - "a/**"\n  - b/*.ts # x'.replace(" # x", "")), ["a/**", "b/*.ts"]);
  assert.deepEqual(pathsOf("paths: src/**/*.{ts,tsx}, lib/**"), ["src/**/*.{ts,tsx}", "lib/**"]);
  assert.deepEqual(pathsOf('paths: ["a", "b"]'), ["a", "b"]);
  assert.equal(pathsOf("description: x"), null);
});

test("matches paths the way Claude Code 2.1.358 does", () => {
  // Measured by reading web/x/y.ts with the Read tool in a real session.
  const yes = ["web/**", "web", "web/", "web/*", "web/**/*.ts", "**/web/**", "*.ts", "**/*.{ts,tsx}", "{web,api}/**", "/web/**", "web/x/*.ts", "y.ts", "web/?/y.ts", "x/**", "WEB/**", "**", "*"];
  const no = ["*.md", "web/*.ts/z", "./web/**", "src/**", "!web/**", "web/x/y"];
  for (const g of yes) assert.ok(matches([g], "web/x/y.ts"), g);
  for (const g of no) assert.ok(!matches([g], "web/x/y.ts"), g);
});

test("reads Git Bash paths on Windows", { skip: process.platform !== "win32" }, () => {
  const p = project();
  const unix = path.join(p.root, "api", "v1", "a.py").replace(/^([A-Za-z]):/, (_, d) => "/" + d.toLowerCase()).replace(/\\/g, "/");
  assert.equal(p.run(`cat "${unix}" | head`), "API V1");
  assert.equal(p.run("Get-Content web\\a.ts"), "WEBRULE");
});

test("a huge command stays fast", () => {
  const p = project();
  const t = Date.now();
  pathsIn("cat <<'EOF' > web/a.ts\n" + "const a = b / c; // api/v1\n".repeat(50000) + "EOF", p.root);
  assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms`);
});

test("stays silent on bad input", () => {
  const r = spawnSync(process.execPath, [CLI, "hook"], { input: "not json", encoding: "utf8" });
  assert.equal(r.status, 0); assert.equal(r.stdout, "");
});

test("install keeps other settings, is repeatable, and uninstall restores them", () => {
  const dir = path.join(tmp(), "my config"); fs.mkdirSync(dir);
  const file = path.join(dir, "settings.json");
  const before = { model: "opus", hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "x" }] }] } };
  fs.writeFileSync(file, JSON.stringify(before));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir };
  const run = (a) => execFileSync(process.execPath, [CLI, a], { env, encoding: "utf8" });
  run("install"); run("install");
  const now = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(now.hooks.PostToolUse.length, 2); assert.equal(now.hooks.InstructionsLoaded.length, 1);
  const p = project();
  const r = spawnSync(now.hooks.PostToolUse[1].hooks[0].command, { shell: true, encoding: "utf8", env: { ...env, CLAUDE_PROJECT_DIR: p.root, FOLLOW_MY_RULES_DIR: tmp() },
    input: JSON.stringify({ session_id: "x", hook_event_name: "PostToolUse", cwd: p.root, tool_input: { command: "cat web/a.ts | head" } }) });
  assert.match(r.stdout, /WEBRULE/);
  run("uninstall");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), before);
  assert.ok(!fs.existsSync(path.join(dir, "follow-my-rules")));
});

test("install refuses to touch a broken settings file", () => {
  const dir = tmp(); const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, "{ broken");
  const r = spawnSync(process.execPath, [CLI, "install"], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, encoding: "utf8" });
  assert.equal(r.status, 1); assert.match(r.stderr, /nothing was changed/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ broken");
});
