import * as vscode from 'vscode';
import { mask, readSettings, resolveProvider } from '../config';
import { newTiming, streamChat } from '../llm/client';

export function registerDiagnostics(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  status: vscode.StatusBarItem,
): vscode.Disposable {
  return vscode.commands.registerCommand('tandem.diagnostics', async () => {
    output.show(true);
    const line = (s: string) => output.appendLine(s);

    line('');
    line('================ Tandem 诊断 ================');
    line(`时间          ${new Date().toLocaleString()}`);

    // ---- 环境 ----
    line('');
    line('— 环境 —');
    line(`VS Code       ${vscode.version}`);
    line(`Node          ${process.versions.node}`);
    line(`平台          ${process.platform} ${process.arch}`);
    line(`扩展版本      ${String((ctx.extension?.packageJSON as { version?: string })?.version ?? 'dev')}`);

    const settings = readSettings();
    line('');
    line('— 设置 —');
    line(`baseUrl       ${settings.baseUrl}`);
    line(`fastModel     ${settings.fastModel}`);
    line(`strongModel   ${settings.strongModel}`);
    line(`timeout       ${settings.timeoutMs} ms`);
    line(`temperature   ${settings.temperature}`);

    // ---- Key ----
    line('');
    line('— 凭据 —');
    const resolved = await resolveProvider(ctx);
    if (!resolved.ok) {
      line(`API Key       ✗ ${resolved.reason}`);
      status.text = '$(eye) Tandem · 未配置';
      status.tooltip = 'Tandem: 还没有配置 API Key，点击运行诊断';
      void vscode.window
        .showWarningMessage('Tandem: 还没有配置 API Key，无法发起请求。', '现在配置')
        .then((pick) => {
          if (pick === '现在配置') {
            void vscode.commands.executeCommand('tandem.setApiKey');
          }
        });
      line('');
      line('结论：脚手架正常，等待 API Key 后即可验证通道。');
      return;
    }
    line(`API Key       ✓ 已配置（${mask(resolved.config.apiKey)}）`);

    // ---- 真实请求 ----
    line('');
    line('— 通道实测 —');
    line(`发送一条测试请求到 ${settings.baseUrl}/chat/completions ...`);

    const timing = newTiming();
    const started = Date.now();
    let text = '';
    status.text = '$(sync~spin) Tandem · 请求中';

    try {
      const stream = streamChat(
        {
          baseUrl: resolved.config.baseUrl,
          apiKey: resolved.config.apiKey,
          model: resolved.config.fastModel,
          messages: [
            { role: 'system', content: '你是连通性测试。只回复要求的词，不要任何解释。' },
            { role: 'user', content: '回复两个字：就绪' },
          ],
          maxTokens: 16,
          temperature: 0,
          timeoutMs: resolved.config.timeoutMs,
        },
        timing,
      );
      for await (const delta of stream) {
        text += delta;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      line(`请求失败      ${msg}`);
      status.text = '$(eye) Tandem · 请求失败';
      status.tooltip = msg;
      void vscode.window.showErrorMessage(`Tandem 请求失败：${msg}`);
      line('');
      line('排查顺序：① Key 是否正确且有余额 ② baseUrl 是否可达 ③ 模型名是否存在。');
      return;
    }

    const wallClock = Date.now() - started;
    line(`返回内容      ${JSON.stringify(text.trim())}`);
    line(`HTTP 状态     ${String(timing.httpStatus ?? '—')}`);
    line(`首字节        ${fmtMs(timing.firstByteMs)}`);
    line(`首 token      ${fmtMs(timing.firstTokenMs)}`);
    line(`总耗时        ${fmtMs(timing.totalMs)}（含连接建立 ${wallClock} ms 壁钟）`);
    line(`流分片 / 字符 ${timing.chunks} / ${timing.chars}`);

    const headline = Math.round(timing.firstTokenMs ?? timing.totalMs);
    status.text = `$(eye) Tandem · ${headline}ms`;
    status.tooltip = [
      `Tandem Code`,
      `模型 ${settings.fastModel}`,
      `首 token ${fmtMs(timing.firstTokenMs)}`,
      `总耗时 ${fmtMs(timing.totalMs)}`,
      `点击重新诊断`,
    ].join('\n');

    line('');
    line(`结论：通道打通。首 token ${fmtMs(timing.firstTokenMs)}。`);
    line('============================================');
  });
}

function fmtMs(v: number | null): string {
  if (v === null) return '—';
  return `${v.toFixed(0)} ms`;
}
