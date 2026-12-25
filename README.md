# follow-my-rules

You put instructions in `api/CLAUDE.md`, or a rule in `.claude/rules/` that applies to `web/**/*.ts`. Then Claude Code edits those files with `sed`, and never sees your instructions.

Claude Code loads nested `CLAUDE.md` files and path-scoped rules when it uses its own file tools. With shell commands it misses many of them, and nothing tells you. In auto mode Claude is told to prefer the shell, so this happens often. People report it in [claude-code#90450](https://github.com/anthropics/claude-code/issues/90450).

`follow-my-rules` is a small [hook](https://code.claude.com/docs/en/hooks) that notices which files a shell command touched and gives Claude the instructions it missed.

One file, no dependencies, no network calls. Works with Bash and PowerShell.

## What we measured

Claude Code 2.1.358 on Linux, with a scripted model, checking whether the instructions reached it:

| Command | Without | With |
| --- | --- | --- |
| `cat api/a.py` | loaded | loaded |
| `cat api/a.py \| head` | **missed** | loaded |
| `cat api/a.py 2>/dev/null` | **missed** | loaded |
| `cd api && cat a.py` | **missed** | loaded |
| `cat api/a.py web/a.ts` | **missed** | loaded |
| `sed -i s/a/b/ api/a.py` | **missed** | loaded |
| `echo x >> web/a.ts` | **missed** | loaded |
| `python3 -c "open('api/a.py').read()"` | **missed** | loaded |

## Install

Needs Node 18 or later.

```
npx github:yacobkwkw/follow-my-rules install
```

Then start a new Claude Code session. Add `--project` to install it only in the current folder. To remove it, run the same command with `uninstall`.

The installer keeps your other settings and saves the previous file as `settings.json.follow-my-rules.bak`.

## How it works

- After each shell command it looks for existing files and folders named in the command, including after `cd` and inside scripts.
- It adds each instruction file once per session, and again after `/compact` or `/clear`. Subagents get their own.
- It skips files that Claude Code already loaded, and files in your `claudeMdExcludes`.
- `paths:` patterns match the way Claude Code matches them. We compared the two on 96 pattern and file pairs.
- Long instruction files are not cut. Claude is asked to open them with the Read tool.

## What it can't do

- Instructions arrive *after* the command, so the first edit in a folder is made without them. Claude is asked to check that edit.
- It can't see files that a command doesn't name, such as the ones a build script opens or the ones found by `grep -r x .`.
- `@imports` inside a nested `CLAUDE.md` are not expanded.
- It can load an instruction file you didn't need, for example when a commit message names a file.

If you also want your Edit and Write hooks to run for shell edits, or an undo, see [bash-bridge](https://github.com/JasonGDG/claude-bash-bridge) for macOS and Linux.

## Development

```
npm test
```

MIT license.
