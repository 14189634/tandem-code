# Tandem Code · User Manual

**English** | [中文](manual.zh.md) | [Русский](manual.ru.md) | [Français](manual.fr.md) | [Deutsch](manual.de.md) | [日本語](manual.ja.md)

> Version 0.0.1 · 2026-12-13

---

## 0. What this is

**One sentence: it's a co-pilot, not an autopilot.**

It won't insert code while you type, won't run off and change ten files, and won't decide your architecture for you.

It does three things:

1. **Makes it visible** — after you edit, it tells you "3 new errors, 5 gone"
2. **Locates the problem** — 12 errors are usually 1 root cause echoing 12 times
3. **Offers options** — before changing code, it gives you 3 approaches with their costs, and you pick

It does not do three things:

- ❌ Auto-edit files (except the one change you explicitly apply)
- ❌ Decide "should this be changed"
- ❌ Appear when you didn't ask

**Core principle**: every operation that touches code shows a preview and waits for your confirmation. `Ctrl+Z` always works.

---

## 1. Installation

### Option A: install the VSIX (for daily use)

**Requires**: VS Code 1.146 or newer.

**Step 1 — get the package.** Two ways:

*Build it yourself* (recommended, always the latest code):

```bash
git clone https://github.com/14189634/tandem-code.git
cd tandem-code
node esbuild.mjs
npx @vscode/vsce package --no-dependencies -o tandem-code.vsix
```

This produces `tandem-code.vsix` (~57 KB) in the current directory.

*Or* download `tandem-code.vsix` from the [Releases](https://github.com/14189634/tandem-code/releases) page.

**Step 2 — install:**

1. `Ctrl+Shift+X` to open the Extensions view
2. Click `...` (More Actions) at the top right of that view
3. Choose **Install from VSIX...**
4. Select the `.vsix` file, wait a few seconds
5. When prompted "Completed", click **Reload**

**Verify**: `Ctrl+Shift+P` → type `Tandem` → you should see a list of `Tandem: …` commands. The error counter (like `⊗ 12`) appears on the right side of the status bar.

> If VS Code warns about an unverified publisher, choose **Install Anyway**. The package isn't code-signed — you built it locally.

### Option B: development mode (when you want to change the extension itself)

1. Open the `编程助手` folder in VS Code (**that folder itself**, not its parent)
2. Press `F5`
3. A second VS Code window appears, titled `[Extension Development Host]`
4. That window runs the latest code. After editing:
   - `Ctrl+R` in the host window to reload
   - `Ctrl+Shift+B` to rebuild

> **Gotcha**: don't launch with `code --extensionDevelopmentPath=... <folder>` from a terminal. VS Code 1.150 ignores the second argument and you get an empty window. Use `F5`, or open the folder through the UI.

### Uninstalling

`Ctrl+Shift+X` → search `Tandem` → Uninstall. Settings and the API key are removed with it.

---

## 2. First-time setup

### 2.1 Set the API key (required)

The extension ships without a model; it talks to any OpenAI-compatible endpoint.

1. `Ctrl+Shift+P` → `Tandem: 设置 API Key` *(Set API Key)* → Enter
2. Paste your key
3. Enter

**Where the key lives**: VS Code SecretStorage (OS-level encryption). It is never written to `settings.json` and never enters git.

**Default endpoint**: `https://opencode.ai/zen/go/v1`, default model `deepseek-v4.1-flash`. Change `tandem.provider.baseUrl` to use another.

### 2.2 Run diagnostics to confirm connectivity

1. `Ctrl+Shift+P` → `Tandem: 诊断（环境与延迟）` *(Diagnostics)*
2. Look at the **Output** panel (`Ctrl+Shift+U`, then select `Tandem Code`)

You should see something like:

```
=== 环境 ===
VS Code 1.150.0 · Node 24.22.3
=== 设置 ===
baseUrl: https://opencode.ai/zen/go/v1
fastModel: deepseek-v4.1-flash
...
=== 一次真实请求 ===
HTTP 200 · 首正文 2175 ms · 返回「就绪」
=== 推理参数探测 ===
reasoning_effort=high   → HTTP 200 · 推理 0 字    ← trap, don't use
thinking_budget=2048    → HTTP 200 · 推理 73 字   ← use this
enable_thinking=true    → HTTP 200 · 推理 80 字
```

**As long as the "one real request" line says HTTP 200, you're connected.**

### 2.3 Run the self-test (strongly recommended)

`Ctrl+Alt+T` (or the command palette: `Tandem: 自检写通道`).

It simulates apply → undo → various rejections entirely in memory. Your files on disk are never touched.

Expect:

```
══════ 11/11 通过 ══════
```

**If anything FAILs**, don't use the rewrite features yet — send the Output panel contents to the maintainer.

---

## 3. Four workflows

### Workflow 1: "I just changed something, did I break it?"

**Watch the status bar.** The `⊗ 12` counter on the right.

- Number **increases** → you introduced new errors
- Number **decreases** → you're making progress
- Number **unchanged** → your edit didn't affect the error count

For detail: command palette → `Tandem: 查看报错变化` *(View diagnostic changes)*:

```
新增 3 条：
  user-usage.ts:12  TS2362  ...
消失 5 条：
  ...
```

**How it works**: it tracks *which* errors, not *how many*. The key is `(file, error code, normalised message)` — **deliberately excluding line numbers**, so inserting a blank line doesn't report "everything changed".

**Manual baseline**: run `Tandem: 把当前报错记为基线` before a big refactor, and every later change is measured against that point.

---

### Workflow 2: "Lots of errors, no idea where to start"

**Press `Ctrl+Alt+A`** (cursor anywhere in an editor).

Within ~0.1 s the Output panel shows:

```
[归因] 读到诊断：3 个文件 / 15 条（scope=workspace）
[归因] 分段：采集 12ms · 符号+定义 45ms · 扇入引用 40ms

根因 1（9 条报错，2 个文件）
  User.id   定义在 user-model.ts:12
  └─ 这 9 条报错都指向这一个字段的类型
```

**The key insight**: 12 errors are rarely 12 problems. Usually it's **one root cause echoing 12 times**.

It clusters by *which symbol the error points at*, not by error text. So nine different messages about `u.id` collapse into one `User.id`.

**Sorted by blast radius**: root causes with more errors come first. Fix that one and a whole batch disappears.

**Note**: the output prints "读到诊断：N files / M items". If that number is much lower than what VS Code's Problems panel shows, see limitation ① below.

---

### Workflow 3: "I can't understand this code"

Three entry points:

| I want to know | How | Time |
|---|---|---|
| What this file is for | palette: `Tandem: 这个文件是干什么的` | ~5 s |
| What this selection means | `Ctrl+Alt+E` (**must select**) | ~5 s |
| The project's skeleton | `Ctrl+Alt+M` | ~10 s |

`Ctrl+Alt+M` opens a **structure map panel** in the editor area, listing each file's main exports, call relationships between functions/classes, and which parts are entry points versus utilities.

**This layer never modifies code.** Use it freely.

---

### Workflow 4: "I need to change code without the AI running wild"

This is the path that needs care. Four steps, each one visible.

#### Step 1 — Ask for options (changes nothing)

**Select the code** → `Ctrl+Alt+K`

Wait ~28 seconds (the model is reasoning, not stuck). The Output panel shows 3 options:

```
[suggest] 3 个方案：
  1. 逐处 Number() 强转，就地消错 · 19 行
  2. 抽一个带校验的 toNumericId 助手（推荐）· 29 行
  3. 模型侧加 idNum，消费方只读数字 · 20 行
[suggest] 模型 deepseek-v4.1-flash · 推理预算 2048 · 实际推理 8548 字 · 首正文 28239 ms
```

**Not a single byte is changed.** You're just looking at choices.

Each option states which files it touches, roughly how many lines, the risks, and how many call sites are affected.

#### Step 2 — Rewrite (also preview-only)

**Select the code** → `Ctrl+Alt+R`

An input box asks how you want it changed. Plain language:

```
validate id: reject non-positive integers, return undefined
```

After ~14 s a **diff preview** opens:

```
Tandem 预览 · 改写：给 findUser 加上参数校验
```

Old code on the left, proposed code on the right, additions and deletions coloured.

**Your file is still untouched. Nothing on disk has changed.**

#### Step 3 — Apply

If the diff looks right, press **`Ctrl+Alt+Enter`**.

> **Why a shortcut instead of a button**: a notification with "Apply / Discard" appears, but it auto-dismisses after about fifteen seconds. The shortcut is always available.

After applying: the file content changes, the title shows a dot (dirty), **but it is not yet saved to disk**.

#### Step 4 — Check, then save or undo

- Looks right → `Ctrl+S`
- Looks wrong → **`Ctrl+Z`**, one press returns to the original
- Want to throw everything away → `Tandem: 从快照恢复` *(Restore from snapshot)*

**Why it doesn't auto-save**: this is your project. It changes the buffer; you decide when it hits disk. Until then you can always change your mind.

---

### Bonus: drive it with comments (`@tandem`)

Write a comment, let it fill in the implementation.

1. Write the comment in code:

   ```ts
   // @tandem read config.json, return the parsed object, or null on failure
   export function loadConfig(): Config | null {
     // put the cursor here
   }
   ```

2. A CodeLens appears above the function: `Tandem: 生成实现`

3. Click it, or press **`Ctrl+Alt+J`**

4. Wait for the diff, then `Ctrl+Alt+Enter`

**The most important guarantee**: **it will never modify the comment you wrote.**

This is not achieved by asking the model nicely. It's a hard check in code: before applying, the original comment lines are extracted and compared byte-for-byte against the generated text. If they're missing, the write is rejected with "generated code would touch your @tandem comment, write refused".

**Why this matters**: your comment is the requirement; the AI output is the implementation. If the implementation can rewrite the requirement, the whole collaboration collapses.

#### Note for 0.0.9: `@use` and the timeout floor

Version 0.0.9 adds an explicit `@use` syntax for declaring extra context below an `@tandem` comment, and it changes the timeout floor together with an automatic second attempt for the explanation commands. This section has not been translated into English yet — the details are in the corresponding sections of the Chinese manual `docs/manual.zh.md` (`@use` in section 3, timeout behaviour in limitation ⑦ and section 7). Version 0.1.0 adds the `检索自检` (retrieval self-test) command, `Tandem: 检索自检（v0.2）`, available from the command palette; this explanation has not been translated into English yet — see the Chinese manual `docs/manual.zh.md`.

---

## 4. Commands and shortcuts

### With shortcuts (8)

| Key | Action | Requires | Time |
|---|---|---|---|
| `Ctrl+Alt+A` | Attribute errors to root causes | cursor in editor | 0.1 s |
| `Ctrl+Alt+K` | Propose options | **selection** | ~28 s |
| `Ctrl+Alt+R` | Rewrite selection | **selection** | ~14 s |
| `Ctrl+Alt+E` | Explain selection | **selection** | ~5 s |
| `Ctrl+Alt+M` | Structure map | cursor in editor | ~10 s |
| `Ctrl+Alt+J` | Generate from `@tandem` | cursor in editor | ~15 s |
| `Ctrl+Alt+Enter` | Apply pending change | cursor in editor | instant |
| `Ctrl+Alt+T` | Self-test write path | cursor in editor | ~15 s |

**Note "selection"**: `K` / `R` / `E` all require you to actually highlight text. Placing the cursor inside a function is not enough — this is deliberate, to prevent accidental triggers.

### Command palette only (`Ctrl+Shift+P`, type `Tandem`)

| Command | Purpose |
|---|---|
| `Tandem: 诊断（环境与延迟）` | Check config, test connectivity |
| `Tandem: 设置 API Key` / `清除 API Key` | Manage credentials |
| `Tandem: 查看报错变化` | List new/gone diagnostics vs baseline |
| `Tandem: 把当前报错记为基线` | Set baseline manually |
| `Tandem: 清除报错基线` | Clear baseline |
| `Tandem: 这个文件是干什么的` | Explain whole file |
| `Tandem: 解释这个报错` | Explain the diagnostic at the cursor |
| `Tandem: 批量修复根因（P3）` | **Hidden by default**, see below |
| `Tandem: 从快照恢复` | Roll back a P3 change |

### Batch fix (P3): off by default

This is the only feature where the AI writes to your files directly, so it doesn't appear until enabled.

**Enable**: settings → search `tandem.p3.enabled` → check it.

**What it does**: not "change 11 places", but "change 1 definition so 11 errors disappear".

**Four safeguards**:

1. Prints an **impact list** first (which symbol, which files, how many references)
2. Shows a **modal confirmation** (nothing happens without clicking Continue)
3. **Snapshots** before changing (`.tandem/snapshots/`)
4. **Differential verification** afterwards (new error count should drop to 0, otherwise it warns)

**Suggestion**: use it read-only at first — run it, read the impact list, then cancel. Only let it actually change things once you trust its arithmetic.

---

## 5. Settings

`Ctrl+,` → search `tandem`.

### Model

| Setting | Default | Notes |
|---|---|---|
| `tandem.provider.baseUrl` | `https://opencode.ai/zen/go/v1` | API prefix; `/chat/completions` is appended |
| `tandem.provider.fastModel` | `deepseek-v4.1-flash` | High-frequency short tasks |
| `tandem.provider.strongModel` | `deepseek-v4.1-flash` | Currently unused. Every generation path runs on fastModel + thinking budget |
| `tandem.provider.timeoutMs` | `30000` | Per-request timeout. **Code enforces a 180 s floor** |
| `tandem.provider.temperature` | `0.2` | 0.1–0.3 recommended for code |
| `tandem.provider.thinkingBudget` | `2048` | **Reasoning budget**. See below |

**On `thinkingBudget`** — the most important tuning knob here.

It buys *longer thinking*, not a slower model. Measured:

- `v4-pro` (slow model): 2 options, ~120 s
- `v4-flash` + `thinkingBudget=2048`: **3 options, 28 s**, with 8548 characters of reasoning

**Do not use `reasoning_effort`**: this endpoint returns HTTP 200 but squeezes reasoning down to **0 characters** — a silent failure, the worst kind to debug.

Set to 0 to omit the parameter entirely and use the server default.

### Diagnostics

| Setting | Default | Notes |
|---|---|---|
| `tandem.diagnostics.enabled` | `true` | Status-bar counter. Off = no collection, no CPU |
| `tandem.diagnostics.scope` | `workspace` | `workspace` = project files only; `all` = include dependencies |
| `tandem.diagnostics.debounceMs` | `800` | Diagnostics flicker while typing |
| `tandem.diagnostics.autoBaseline` | `true` | Record baseline on activation |
| `tandem.diagnostics.minSeverity` | `error` | Attribution only looks at this level and above |

**On `minSeverity`**: defaulting to `error` is deliberate. Real projects generate hundreds of markdownlint / eslint warnings; "blank line required around list" and a type error are not comparable in repair value. Mixing them by count buries 9 real errors under 161 formatting warnings.

Set to `warning` or `all` to include them.

---

## 6. Known limitations

### ① Attribution only sees files you have opened

**This is the one to remember.**

The TypeScript server only analyses **opened** files. An error in a file you never opened is invisible to `Ctrl+Alt+A`.

Measured: a directory with 15 `tsc` errors yielded only 1 diagnostic to the extension, because only 1 file was open.

**Workaround**: open the relevant files first (`Ctrl+P` to quick-open; you don't have to read them, just open them). Or compare against VS Code's own Problems panel count — a large gap means this is the cause.

The `workspace` value of `tandem.diagnostics.scope` means "opened files inside the workspace", not "the whole project".

### ② Three shortcuts require a selection

`Ctrl+Alt+K` / `R` / `E` all require `editorHasSelection`.

Pressing them with the cursor inside a function does **nothing, with no feedback**. This prevents accidents but is unfriendly to newcomers.

### ③ The apply notification times out

After generation, an "Apply / Discard" notification appears. It **auto-dismisses after about fifteen seconds**; once gone, it cannot be clicked.

That's why **Apply has the shortcut `Ctrl+Alt+Enter`**.

### ④ Applying does not save

After `Ctrl+Alt+Enter` the file is **dirty** (dot in the title). Press `Ctrl+S` yourself.

Deliberate: your project, you decide when it hits disk. Until then `Ctrl+Z` undoes it.

### ⑤ The command palette may show only 13 of 18 commands

Measured: all 18 commands are registered and declared in `package.json`, yet the palette sometimes lists 13.

`批量修复根因（P3）` is hidden by `enablement: config.tandem.p3.enabled` (default false) — that is expected. The reason for the others is not yet identified.

**Mitigation**: every critical action has a shortcut, so the palette isn't required.

### ⑥ No real-time completion

This machine (AMD integrated GPU, 0.5 GB usable VRAM) cannot host a local 7B model. Real-time ghost text needs at least 4–5 GB of VRAM.

Completion is therefore **manually triggered**: `Ctrl+Alt+R` to see a diff, rather than text popping up as you type.

### ⑦ Large files may time out

Requests are capped at 180 seconds. A function of several hundred lines may not finish in time.

**Workaround**: narrow the selection.

---

## 7. Troubleshooting

### Nothing happens

1. Check the **Output** panel (`Ctrl+Shift+U` → `Tandem Code`). Every operation logs there
2. No log at all → the command never fired. Did you select text? (limitation ②)
3. Log present but erroring → see below

### `Tandem: 请求失败：The operation was aborted due to timeout`

- Model too slow or network too poor
- Check `tandem.provider.timeoutMs` (code enforces a 180 s floor)
- Run diagnostics to see the real single-request latency

### `HTTP 401` / `403`

Wrong API key. Re-run `Tandem: 设置 API Key`.

### `HTTP 400 MissingSessionID`

This endpoint requires an `x-opencode-session` header. The extension generates it automatically. If it still fails, run diagnostics to see whether a session ID was created.

### Attribution says "本次未读到诊断" (no diagnostics read)

The Output panel prints a three-step self-check:

1. Is a workspace open?
2. Are files open?
3. Did `minSeverity` filter everything out?

Work through them in order. The most common cause is **no workspace open** (you opened a single file, not a folder).

### Write refused with "会动到你的 @tandem 注释"

The protection fired. Not a bug.

Cause: the generated code altered a comment line (even just indentation).

**Workaround**: rephrase and retry, or move the comment outside the generated range.

### Self-test has FAILs

Send the full `══════ Tandem 写通道自检 ══════` section from the Output panel to the maintainer.

---

## 8. Where things live

| Item | Location |
|---|---|
| Source | `src/` |
| Build output | `out/extension.js` |
| Design document (Chinese) | `具体实施.md` |
| Error baseline | VS Code `workspaceState` (per workspace) |
| Explanation cache | `<project>/.tandem/cache/summaries.json` |
| P3 snapshots | `<project>/.tandem/snapshots/<timestamp>/` |
| Latency log | `<project>/.tandem/logs/latency.log` |
| API key | OS-level encrypted storage (not in any file) |

**Add `.tandem/` to your `.gitignore`** — it's the extension's cache, not your code.

---

## One-line summary

**Start read-only**: `Ctrl+Alt+A` for root causes, `Ctrl+Alt+M` for structure, `Ctrl+Alt+E` to understand code.

**Then touch code**: `Ctrl+Alt+R` to see a diff, `Ctrl+Alt+Enter` to apply, `Ctrl+Z` to undo.

**Wait on batch changes**: leave `tandem.p3.enabled` off, or enable it but only use it read-only.
