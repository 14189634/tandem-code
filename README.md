# 共驾 · Tandem Code

> 看得懂 · 不会错 · 想得通 —— 一个常驻编辑器的第二双眼睛。

帮你**看清错在哪、这段代码在干什么、这件事该怎么改**。代码你自己写。

设计文档见 [具体实施.md](具体实施.md)。

---

## 当前进度：M0（脚手架）

已完成：

- 扩展骨架，`F5` 可启动
- 状态栏常驻入口
- `Tandem: 诊断（环境与延迟）` —— 打印环境、设置、凭据状态，并发一条真实请求测延迟
- `Tandem: 设置 API Key` / `Tandem: 清除 API Key` —— 存 VS Code **SecretStorage**，不落文件、不进 git
- 零运行时依赖的流式 LLM 客户端（`src/llm/client.ts`）

尚未开始：M1 诊断差分、M2 归因与影响半径……

---

## 跑起来

```powershell
npm install
npm run check          # typecheck + build + 本地假服务器冒烟测试（25 项断言）
```

真实端点探针（量延迟，Key 只走环境变量，不落文件）：

```powershell
$env:TC_API_KEY = 'oc_sk_...'
$env:TC_REPEAT  = '3'                                  # 可选，看抖动
$env:TC_MODELS  = 'deepseek-v4.1-flash,deepseek-v4-pro'
node --no-warnings test/probe-live.mts
```

然后在 VS Code 里打开本目录，按 `F5`（会先自动 build，再起一个扩展开发宿主窗口）。

在**新开的那个窗口**里：

1. `Ctrl+Shift+P` → `Tandem: 设置 API Key` → 粘贴 Key
2. `Ctrl+Shift+P` → `Tandem: 诊断（环境与延迟）`

输出面板会打印一份报告：

```
— 环境 —
VS Code       1.148.0
Node          22.x
— 设置 —
baseUrl       https://api.deepseek.com
fastModel     deepseek-chat
— 凭据 —
API Key       ✓ 已配置（sk-a****b1c2）
— 通道实测 —
返回内容      "就绪"
HTTP 状态     200
首字节        210 ms
首 token      236 ms
总耗时        402 ms
```

状态栏会变成 `👁 Tandem · 236ms`。

---

## M0 验收清单

| # | 项目 | 怎么验 |
|---|---|---|
| 1 | `F5` 能起扩展，无报错 | 开发宿主窗口打开，状态栏出现 `Tandem` |
| 2 | 未配 Key 时不崩 | 直接跑诊断 → 提示去配置，输出面板给出环境信息 |
| 3 | Key 存进 SecretStorage | 配置后 `git status` 干净；仓库里搜不到 Key |
| 4 | 一次真实请求成功 | 诊断输出 `返回内容 "就绪"` + `HTTP 200` |
| 5 | 延迟数字可见 | 首字 / 首 token / 总耗时 / 分片数都打印出来 |
| 6 | 状态栏跟随结果 | 变成 `Tandem · <首token>ms` |
| 7 | 失败可读 | Key 改错 → 明确报 `HTTP 401`，不是堆栈 |

第 5 项是 M0 真正的目的：**拿到你自己机器上、你这个网络下的真实首 token 延迟基线**。后面所有延迟判断（尤其补全）都以这个数为起点。

---

## 为什么手写 LLM 客户端而不装 SDK

这个项目只需要一种调用：**单次 chat completion + 流式 + 可取消**。不需要 tool calling、不需要多 provider 适配、不需要 agent 编排。

所以 `src/llm/client.ts` 自己实现（约 180 行）：

- 零运行时依赖 —— 用 Node 内置 `fetch` 和 `TextDecoder`
- 延迟测量精确到首字节 / 首 token（SDK 通常不暴露这个）
- 取消与超时完全可控（`AbortSignal.any`）
- 不被上游 SDK 版本漂移牵动

代价是 SSE 解析要自己写对（半截行、`[DONE]`、非 JSON 行都要兜住），已经在代码里逐条处理。

---

## 目录

```
src/
├─ extension.ts            激活、命令注册、状态栏
├─ config.ts               SecretStorage 与设置读取
├─ llm/client.ts           流式 chat completion（零依赖）
└─ commands/diagnostics.ts Tandem: 诊断
```

后续计划（见 [具体实施.md](具体实施.md) §9）：`src/verify/`（诊断差分）、`src/attribute/`（归因与影响半径）、`src/understand/`（解释与结构地图）、`src/suggest/`（方案）、`src/write/`（注释生成与改写）。

---

## 设置项

| 设置 | 默认 | 说明 |
|---|---|---|
| `tandem.provider.baseUrl` | `https://opencode.ai/zen/go/v1` | OpenAI 兼容端点的 **API 前缀**（代码自己补 `/chat/completions`） |
| `tandem.provider.fastModel` | `deepseek-v4.1-flash` | 快档：补全、解释报错等高频短任务 |
| `tandem.provider.strongModel` | `deepseek-v4-pro` | 强档：方案建议、代码生成 |
| `tandem.provider.timeoutMs` | `30000` | 单次请求超时。推理模型偏慢，别低于 10 秒 |
| `tandem.provider.temperature` | `0.2` | 采样温度 |

---

## Provider 的两个坑（实测踩过，已进代码）

### 1. OpenCode Go 要求 `x-opencode-session`

不带这个头会直接 400：

```json
{"type":"error","error":{"type":"MissingSessionID",
 "message":"Request is missing x-opencode-session and cannot be routed efficiently."}}
```

所以 `config.ts` 会生成一个安装级稳定 id（`tandem-<uuid>`，存 `globalState`），
`client.ts` 在 `sessionId` 非空时自动带上。其它 provider 会忽略这个头，所以不冲突。

### 2. `deepseek-v4.1-flash` / `deepseek-v4-pro` 是推理模型

响应里正文在 `content`，思考过程在 `reasoning_content`。`max_tokens` 会被**推理吃光**——
用 `max_tokens: 16` 测试时正文是空的，`completion_tokens_details.reasoning_tokens` 等于 16。

处理方式：`client.ts` 把 `reasoning_content` 只计数、不产出（解释类功能不需要看思考过程），
`Timing` 里单独记 `firstReasoningMs` / `reasoningChars`，和真正的 `firstContentMs` 分开。
诊断命令会把两个数都打出来，正文字数为 0 时给出明确提示。

---

## 实测延迟基线（2026-12-07 · 本机 · 家庭宽带 → opencode.ai）

```
deepseek-v4.1-flash   首正文  922 – 2785 ms   波动极大，无稳定冷热规律
deepseek-v4-pro       首正文 3815 ms（推理 50 字）
```

**这个数字直接决定路线**：

- M1–M6（报错治理 / 理解 / 方案 / 写）—— 等 1–3 秒完全可以接受 ✅
- 实时补全（ghost text，目标 < 800 ms）—— **这条网络走不通** ❌

抖动来自跨境链路，不是 TLS 握手（同一进程第二、三轮反而更慢），所以"预热连接"不解决问题。

## 硬件实测（2026-12-08）→ 补全方案已改

```
显示适配器   AMD Radeon(TM) Graphics（核显）
显存         0.5 GB
内存         15.4 GB
```

0.5 GB 是核显从内存划走的一小块。7B Q4 要 6–8 GB，3B 要 ~2 GB，**都跑不动**。
7B 纯 CPU 能跑但首 token 3–8 秒。

**两条路都堵死，所以方案改了**：不做飘字，改成**手动触发**——
`Ctrl+Alt+Space` 请求一次，等 2–3 秒拿一整段，走 M5 的 diff 预览让你确认。

这个改法反而更合身：飘字猜错了你得先看清再删；手动触发 + diff 意味着
**在它值钱之前不会弄脏你的文件**。

一阶段 M0–M6 不碰补全，云端这条路留给它们，因为对延迟不敏感。

---

## 纪律

- **Key 永不落文件**：只进 SecretStorage（系统凭据库）。
- **不联网做别的事**：除了调用 LLM，不产生任何外部请求。
- **不碰远端 git**：共驾干活的项目只用本地 git；开发共驾本身才推 GitHub。
