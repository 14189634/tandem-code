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
    line(`会话 id       ${resolved.config.sessionId}`);

    // ---- 真实请求 ----
    line('');
    line('— 通道实测 —');
    line(`POST ${settings.baseUrl}/chat/completions  ·  model=${settings.fastModel}`);

    const timing = newTiming();
    const started = Date.now();
    let text = '';
    status.text = '$(sync~spin) Tandem · 请求中';

    try {
      const stream = streamChat(
        {
          baseUrl: resolved.config.baseUrl,
          apiKey: resolved.config.apiKey,
          sessionId: resolved.config.sessionId,
          model: resolved.config.fastModel,
          messages: [
            { role: 'system', content: '你是连通性测试。只回复要求的词，不要任何解释、不要标点之外的补充。' },
            { role: 'user', content: '回复两个字：就绪' },
          ],
          maxTokens: 128,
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
      line('排查顺序：① Key 是否有效且有额度 ② baseUrl 是否是 …/zen/go/v1 形态 ③ 模型名是否在套餐目录内。');
      return;
    }

    const wallClock = Date.now() - started;
    line(`返回内容      ${JSON.stringify(text.trim())}`);
    line(`HTTP 状态     ${String(timing.httpStatus ?? '—')}`);
    line(`首字节        ${fmtMs(timing.firstByteMs)}`);
    line(`首推理文本    ${fmtMs(timing.firstReasoningMs)}${timing.reasoningChars > 0 ? `（${timing.reasoningChars} 字）` : ''}`);
    line(`首正文        ${fmtMs(timing.firstContentMs)}   ← 解释/补全真正要看的数字`);
    line(`总耗时        ${fmtMs(timing.totalMs)}（壁钟 ${wallClock} ms）`);
    line(`正文分片/字符 ${timing.contentChunks} / ${timing.chars}`);

    if (text.trim().length === 0) {
      line('');
      line('⚠ 正文为空：如果「首推理文本」有值而「首正文」是 —，说明这个模型是推理模型且 token 预算被推理吃掉了。');
      line('  调大 tandem.provider.timeoutMs 不能解决，要换模型或提高 max_tokens。');
    }

    // — 推理参数探测 —
    // 各家对「让我想久一点」的参数叫法不统一，写死一个名字等于赌它存在。
    // 这里各发一个最小请求，把「认不认这个名字」和「有没有真的想更多」一次探明。
    line('');
    line('— 推理参数探测 —');
    line('  400 = 端点不认这个名字；推理字数明显变大 = 参数真的生效了。');

    const probes: Array<{ label: string; body: Record<string, unknown> }> = [
      { label: 'reasoning_effort=high', body: { reasoning_effort: 'high' } },
      { label: 'thinking_budget=2048', body: { thinking_budget: 2048 } },
      { label: 'enable_thinking=true', body: { enable_thinking: true } },
    ];

    for (const probe of probes) {
      const t = newTiming();
      let failure: string | undefined;
      try {
        const s = streamChat(
          {
            baseUrl: resolved.config.baseUrl,
            apiKey: resolved.config.apiKey,
            sessionId: resolved.config.sessionId,
            model: resolved.config.fastModel,
            messages: [{ role: 'user', content: '回复两个字：就绪' }],
            maxTokens: 256,
            temperature: 0,
            timeoutMs: resolved.config.timeoutMs,
            extraBody: probe.body,
          },
          t,
        );
        for await (const _d of s) {
          void _d;
        }
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
      const verdict = failure
        ? `失败  ${failure.slice(0, 60)}`
        : `HTTP ${String(t.httpStatus ?? '—')}  推理 ${t.reasoningChars} 字  总 ${fmtMs(t.totalMs)}`;
      line(`  ${probe.label.padEnd(24)} ${verdict}`);
    }

    const headline = Math.round(timing.firstContentMs ?? timing.totalMs);
    status.text = `$(eye) Tandem · ${headline}ms`;
    status.tooltip = [
      'Tandem Code',
      `模型 ${settings.fastModel}`,
      `首正文 ${fmtMs(timing.firstContentMs)}`,
      `总耗时 ${fmtMs(timing.totalMs)}`,
      '点击重新诊断',
    ].join('\n');

    line('');
    line(`结论：通道打通。首正文 ${fmtMs(timing.firstContentMs)}。`);
    line('============================================');
  });
}

function fmtMs(v: number | null): string {
  if (v === null) return '—';
  return `${v.toFixed(0)} ms`;
}
