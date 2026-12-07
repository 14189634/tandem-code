import * as vscode from 'vscode';

const SECRET_API_KEY = 'tandem.apiKey';

export interface SettingsSnapshot {
  baseUrl: string;
  fastModel: string;
  strongModel: string;
  timeoutMs: number;
  temperature: number;
}

export interface ProviderConfig extends SettingsSnapshot {
  apiKey: string;
}

export type ProviderResolution =
  | { ok: true; config: ProviderConfig }
  | { ok: false; reason: string };

export function readSettings(): SettingsSnapshot {
  const cfg = vscode.workspace.getConfiguration('tandem.provider');
  return {
    baseUrl: (cfg.get<string>('baseUrl') ?? 'https://api.deepseek.com').trim().replace(/\/+$/, ''),
    fastModel: (cfg.get<string>('fastModel') ?? 'deepseek-chat').trim(),
    strongModel: (cfg.get<string>('strongModel') ?? 'deepseek-chat').trim(),
    timeoutMs: Math.max(1000, cfg.get<number>('timeoutMs') ?? 20000),
    temperature: clamp(cfg.get<number>('temperature') ?? 0.2, 0, 2),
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
  return { ok: true, config: { ...readSettings(), apiKey } };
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
    placeHolder: existing ? `已配置 ${mask(existing)}，留空则取消` : 'sk-...',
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
