import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { Effort } from './llm/retry';

const SECRET_API_KEY = 'tandem.apiKey';
const STATE_SESSION_ID = 'tandem.sessionId';

// ---------------------------------------------------------------- 共享口径常量
//
// 这几个值**只能有一份定义**。
//
// 2026-12 那次修复给生成/方案/批量三条路径都加了「超时下限 + effort 档位」，
// 唯独漏了 explain —— 因为它自己被复制粘贴在 suggest.ts / batch.ts /
// generate.ts 三处，改的时候没人知道还有第四处在用默认值 30 秒。
// 于是解释整文件（400 行 + 符号大纲走跨境链路）必然超时。
//
// 结论：同一个决策复制三份，第四处一定会漏。放进这里，谁要改都只改这一行。

/**
 * 生成类请求的超时下限（毫秒）。
 *
 * 实测（2026-12-13）：deepseek-v4-pro 带 reasoning + 跨境链路，
 * 60 秒会被 AbortSignal 打断；解释整文件、出方案、批量修整段替换都属于
 * 「输入大 + 要想」的组合，30 秒默认值撑不住。
 * `tandem.provider.timeoutMs` 只能往上调，填比这更小的值不生效。
 *
 * 旧代码在三处各定义了一遍 `const MIN_TIMEOUT_MS = 180_000`
 * （suggest.ts / batch.ts / generate.ts），这正是 explain 漏改的成因。
 */
export const MIN_TIMEOUT_MS = 180_000;

/**
 * 解释类请求（explain 三个动作）的 max_tokens。
 *
 * 为什么不是 900/600：端点的 reasoning 与正文 content **共享同一个 max_tokens**。
 * 推理动辄几千字，600 的预算会被推理整段吃掉，正文返回空 —— 用户拿到
 * 「模型没有返回内容」，而他没有任何设置能改这个数字（原来是 prompts.ts 里的硬编码）。
 */
export const EXPLAIN_MAX_TOKENS = 8_192;

export interface SettingsSnapshot {
  baseUrl: string;
  fastModel: string;
  strongModel: string;
  timeoutMs: number;
  temperature: number;
  /**
   * 推理深度。**不原样发给端点** —— 它只是配置界面上的一个连续旋钮，
   * 真正发出去的是 `reasoning_effort`（换算见下方 effortOf）。
   *
   * 为什么不直接发 thinking_budget：端点 `/models` 元数据里，
   * deepseek-v4.1-flash 的 reasoning 能力只声明了 `effort: ["low","high","max"]`，
   * 没有 budget 字段。发 thinking_budget 会被静默忽略，
   * 同一组参数下推理量忽大忽小（实测 0 到 8850 字都有）。
   */
  thinkingBudget: number;
}

export interface ProviderConfig extends SettingsSnapshot {
  apiKey: string;
  /** 稳定会话标识：OpenCode Go/Zen 用它做路由（缺了会 400），其它 provider 忽略 */
  sessionId: string;
}

export type ProviderResolution =
  | { ok: true; config: ProviderConfig }
  | { ok: false; reason: string };

export function readSettings(): SettingsSnapshot {
  const cfg = vscode.workspace.getConfiguration('tandem.provider');
  return {
    baseUrl: (cfg.get<string>('baseUrl') ?? 'https://opencode.ai/zen/go/v1').trim().replace(/\/+$/, ''),
    fastModel: (cfg.get<string>('fastModel') ?? 'deepseek-v4.1-flash').trim(),
    // 注意：v4-pro 在跨境链路上单次 2 分钟起，会撞上 180 秒超时 —— 这是 2026-12 实测的
    // 真实故障，不是理论风险。所以默认值跟快模型一致。
    // 现在所有生成路径（@tandem / 选区改写 / 批量修复 / 方案建议）都是
    // 「fastModel + thinking_budget」拿深度，深度来自推理预算而不是模型档位；
    // 这一项保留给将来真正需要长链推理的场景。
    strongModel: (cfg.get<string>('strongModel') ?? 'deepseek-v4.1-flash').trim(),
    timeoutMs: Math.max(1000, cfg.get<number>('timeoutMs') ?? 30000),
    temperature: clamp(cfg.get<number>('temperature') ?? 0.2, 0, 2),
    // 默认 8192 → 映射到 effort 'max'：实测这套组合 4.8 秒出结果、推理 1223 字
    thinkingBudget: Math.max(0, cfg.get<number>('thinkingBudget') ?? 8192),
  };
}

export async function getApiKey(ctx: vscode.ExtensionContext): Promise<string | undefined> {
  const value = await ctx.secrets.get(SECRET_API_KEY);
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export async function resolveProvider(ctx: vscode.ExtensionContext): Promise<ProviderResolution> {
  const apiKey = await getApiKey(ctx);
  if (!apiKey) {
    return { ok: false, reason: '未配置（运行「Tandem: 设置 API Key」）' };
  }
  return {
    ok: true,
    config: { ...readSettings(), apiKey, sessionId: await ensureSessionId(ctx) },
  };
}

/** 每个安装一个稳定 id，持久化在 globalState（不是 Secret，不含敏感信息）。 */
async function ensureSessionId(ctx: vscode.ExtensionContext): Promise<string> {
  const existing = ctx.globalState.get<string>(STATE_SESSION_ID);
  if (existing && existing.trim().length > 0) return existing;
  const id = `tandem-${randomUUID()}`;
  await ctx.globalState.update(STATE_SESSION_ID, id);
  return id;
}

export async function promptAndStoreApiKey(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const existing = await getApiKey(ctx);
  const value = await vscode.window.showInputBox({
    title: 'Tandem: 设置 API Key',
    prompt: 'Key 保存到 VS Code SecretStorage（系统凭据库），不写入任何文件、不进 git。',
    password: true,
    ignoreFocusOut: true,
    placeHolder: existing ? `已配置 ${mask(existing)}，留空则取消` : 'oc_sk_... 或 sk-...',
    validateInput: (v) => {
      const s = v.trim();
      if (s.length === 0) return '不能为空（留空表示取消）';
      if (s.length < 8) return '看起来太短了';
      if (/\s/.test(s)) return 'Key 里不应包含空白字符';
      return null;
    },
  });

  if (value === undefined) {
    output.appendLine('[apiKey] 已取消，未改动');
    return;
  }

  const trimmed = value.trim();
  await ctx.secrets.store(SECRET_API_KEY, trimmed);
  output.appendLine(`[apiKey] 已保存 ${mask(trimmed)} 到 SecretStorage`);
  void vscode.window.showInformationMessage(`Tandem: API Key 已保存（${mask(trimmed)}）`);
}

export async function clearApiKey(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const existing = await getApiKey(ctx);
  if (!existing) {
    void vscode.window.showInformationMessage('Tandem: 当前没有配置 API Key');
    return;
  }
  await ctx.secrets.delete(SECRET_API_KEY);
  output.appendLine(`[apiKey] 已删除 ${mask(existing)}`);
  void vscode.window.showInformationMessage('Tandem: API Key 已清除');
}

export function mask(key: string): string {
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

/**
 * thinkingBudget → reasoning_effort 的映射。
 *
 * 实测（端点 `/models` 元数据）：deepseek-v4.1-flash 只声明了
 * `reasoning.effort: ["low","high","max"]`，**没有 budget 能力** ——
 * 发 thinking_budget 会被静默忽略，所以同一组参数下推理量忽大忽小（0 到 8850 字）。
 * 换成 effort 之后，同一任务稳定在 1223 字、4.8 秒出结果，且用上了上下文里的类型。
 *
 * 保留 thinkingBudget 这个设置名，是因为「填个数字」比「选档位」好懂；
 * 它现在只影响档位，不再原样发给端点。
 *
 * 返回类型直接复用 llm/retry.ts 的 Effort —— 档位定义只此一份，
 * 否则 nextEffort 的 `max→high→low→undefined` 链会认不出这里造出来的值。
 */
export function effortOf(thinkingBudget: number): Effort | undefined {
  if (thinkingBudget <= 0) return undefined;
  if (thinkingBudget <= 1024) return 'low';
  if (thinkingBudget <= 4096) return 'high';
  return 'max';
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
