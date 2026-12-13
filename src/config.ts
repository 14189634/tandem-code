import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';

const SECRET_API_KEY = 'tandem.apiKey';
const STATE_SESSION_ID = 'tandem.sessionId';

export interface SettingsSnapshot {
  baseUrl: string;
  fastModel: string;
  strongModel: string;
  timeoutMs: number;
  temperature: number;
  /**
   * 推理预算（tokens）。0 = 不发这个参数，用服务端默认。
   *
   * 实测（`Tandem: 诊断（环境与延迟）` 的探测块）：这个端点认 `thinking_budget`，
   * 但**不认** `reasoning_effort` —— 后者会 HTTP 200 却把推理压成 0 字，
   * 等于悄悄关掉了推理。所以只发 thinking_budget。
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
    thinkingBudget: Math.max(0, cfg.get<number>('thinkingBudget') ?? 2048),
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

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
