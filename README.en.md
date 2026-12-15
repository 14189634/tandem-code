# Tandem Code · 共驾

**English** | [中文](README.md) | [Русский](README.ru.md) | [Français](README.fr.md) | [Deutsch](README.de.md) | [日本語](README.ja.md)

> Read it · Don't break it · Think it through — a second pair of eyes that lives in your editor.

Helps you **see where the error is, what this code does, and how to approach the change**. You still write the code.

**It's a co-pilot, not an autopilot**: it does not edit files on its own, does not decide for you, and does not appear unless asked.

---

## Quick start

1. **Install** — `Ctrl+Shift+X` → `...` in the Extensions view → *Install from VSIX* → pick `tandem-code.vsix`
2. **Configure** — `Ctrl+Shift+P` → `Tandem: 设置 API Key` *(Set API Key)*
3. **Verify** — `Ctrl+Shift+P` → `Tandem: 诊断（环境与延迟）` *(Diagnostics)* — an `HTTP 200` line means you are connected
4. **Self-test** — `Ctrl+Alt+T` — expect `11/11 通过` *(11/11 passed)*

**Full guide: [docs/manual.en.md](docs/manual.en.md)** — install details, four workflows, known limitations, troubleshooting.

> **Note on command names.** Command titles are in Chinese. Each one is given here with its English meaning in parentheses. The command *IDs* are stable English strings (`tandem.rewriteSelection`, etc.) if you prefer to bind your own keys.

---

## The eight shortcuts

| Key | Action | Requires | Latency |
|---|---|---|---|
| `Ctrl+Alt+A` | Attribute errors to root causes | cursor in editor | 0.1 s |
| `Ctrl+Alt+K` | Propose a few options | **text selected** | ~28 s |
| `Ctrl+Alt+R` | Rewrite the selection | **text selected** | ~14 s |
| `Ctrl+Alt+E` | Explain the selection | **text selected** | ~5 s |
| `Ctrl+Alt+M` | Structure map | cursor in editor | ~10 s |
| `Ctrl+Alt+J` | Generate from `@tandem` comment | cursor in editor | ~15 s |
| `Ctrl+Alt+Enter` | Apply the pending change | cursor in editor | instant |
| `Ctrl+Alt+T` | Self-test the write path | cursor in editor | ~15 s |

---

## Status

| Milestone | State |
|---|---|
| M1 Diagnostic snapshot + diff | ✅ Done |
| M2 Error attribution | ✅ Done (**0.1 s** warm) |
| M3 Root-cause panel | ✅ Done |
| M4 Option proposals | ✅ Done (**28 s / 3 options**) |
| M5 Rewrite path | ✅ Done (self-test **11/11**) |
| M6 Batch fix | ⚠️ Code complete, disabled by default |
| M7 Local completion | ⬜ Not started (hardware limit, see limitation ⑥) |

Test assertions: **333** (7 suites + 11 write-path assertions).

---

## Design principles

- **The first three layers (diagnostics / understanding / options) never touch a single line of your code** — safe to use freely
- **The write path has exactly one shape**: preview → you confirm → apply, and `Ctrl+Z` always works
- **Asking and changing are strictly separated**: proposing options touches nothing; rewriting does not propose
- **Your `@tandem` comments are never modified** — verified by byte-for-byte code check, not by prompt wording
- **Applying does not auto-save** — your project, you decide when it hits disk

---

## Known limitations (summary)

Full list in [docs/manual.en.md](docs/manual.en.md) §6.

1. **Error attribution only sees files you have opened** — the TypeScript server does not analyse unopened files
2. `Ctrl+Alt+K` / `R` / `E` require **an actual selection**; placing the cursor inside a function does nothing
3. The "apply" notification times out — that is why `Ctrl+Alt+Enter` exists
4. After applying, the file is **dirty**, not saved — press `Ctrl+S` yourself
5. The command palette sometimes lists only 13 of 19 commands — every critical action has a shortcut
6. **No real-time completion** — this machine has 0.5 GB of usable VRAM; a local 7B model does not fit

---

## Technical notes

- Zero runtime dependencies; a single bundled output at `out/extension.js` (~158 KB)
- Pure logic separated from the VS Code API, so the pure part is testable with plain `node --no-warnings`
- Hand-written streaming LLM client (Node `fetch` + manual SSE parsing), no SDK

Design document (Chinese): [具体实施.md](具体实施.md).

---

## Contributing

Issues and pull requests are welcome — especially:

- Reproducible cases where attribution misses errors
- Projects where the command palette hides commands (limitation ⑤)
- UX feedback from non-Chinese speakers: the command titles are currently Chinese only

## License

[MIT](LICENSE)
