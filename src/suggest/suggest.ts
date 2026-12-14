/**
 * 方案建议（M4）
 *
 * 流程：选中一段 → 说想改什么 → 拿到 2–3 个策略不同的方案 → 选一个 → 看 diff 预览。
 * **M4 到预览为止，不落盘**。真正应用是 M5 的事，而且必须由用户点确认。
 *
 * 这里用 fastModel + thinking_budget，而不是 strongModel：深度来自推理预算，
 * 不来自模型档位。实测 flash 出 3 个方案 28 秒、推理链 8500 字，
 * 而 v4-pro 在跨境链路上单次要 2 分钟起。
 */

import * as vscode from 'vscode';
import { effortOf, MIN_TIMEOUT_MS, resolveProvider } from '../config';
import { chat } from '../llm/client';
import { nextEffort, retryBudget, shouldRetryLower, type Effort } from '../llm/retry';
import { ExplainPanel } from '../ui/panel';
import { findInnermost } from '../verify/analyzer';
import { suggestOptionsPrompt } from '../understand/prompts';
import { describeOptions, parseOptions, type SuggestOption } from './options';
import { previewUri, setPreviewContent } from './preview';

/**
 * 方案生成的 max_tokens 基准。
 *
 * 模型 output 上限是 384000（端点 /models 元数据），不再按 8k 那种旧印象压额度。
 * 预算被推理吃光时按 retryBudget 翻倍到 65536。
 *
 * 超时下限 MIN_TIMEOUT_MS 已移到 config.ts —— 它原来在这里定义了一份，
 * 而 explain 路径因此漏掉了同一次修复（30 秒撑不住「400 行 + 大纲」的输入）。
 */
const SUGGEST_MAX_TOKENS = 32_768;
/** 附件里最多列几条报错 */
const MAX_DIAGNOSTICS_IN_PROMPT = 8;

export interface PendingChange {
  /** 工作区相对路径（给人看的） */
  file: string;
  /**
   * 绝对路径。
   * 多根工作区里 `file` 是相对「它所属的那个文件夹」的路径，
   * 只靠它拼回去会指到第一个文件夹 —— 应用时优先用这个。
   */
  filePath?: string;
  /** 0-based，含 */
  startLine: number;
  /** 0-based，含；startLine > endLine 表示纯插入（插在 startLine 之前） */
  endLine: number;
  code: string;
  title: string;
  languageId: string;
  createdAt: number;
  /** 必须原样保留的注释行（M5 的 @tandem 保护） */
  preserve?: string[];
  /** 生成时该范围的原文快照；应用前比对，防止覆盖你在这期间的手改 */
  originalSlice?: string;
  /**
   * 纯插入时没有原文可比，用插入点上方那一行做锚点。
   * 少了它，用户在生成期间往文件上方插了几行，代码就会被插到错位置。
   */
  anchorLine?: number;
  anchorLineText?: string;
}

interface SuggestState {
  file: string;
  uri: vscode.Uri;
  startLine: number;
  endLine: number;
  languageId: string;
  options: SuggestOption[];
}

let state: SuggestState | undefined;
let pending: PendingChange | undefined;

/** 登记一条待应用的改动（M5 用） */
export function setPendingChange(change: PendingChange): void {
  pending = change;
}

/** 取走待应用的改动，取走即清空 */
export function takePendingChange(): PendingChange | undefined {
  const p = pending;
  pending = undefined;
  return p;
}

/** 只读查看当前待应用的改动 */
export function peekPendingChange(): PendingChange | undefined {
  return pending;
}

// ---------------------------------------------------------------- 出方案

export async function suggestOptions(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage('Tandem: 先打开一个文件');
    return;
  }
  const doc = editor.document;
  if (!vscode.workspace.getWorkspaceFolder(doc.uri)) {
    void vscode.window.showInformationMessage('Tandem: 只能分析工作区内的文件');
    return;
  }
  const rel = vscode.workspace.asRelativePath(doc.uri, false).replace(/\\/g, '/');

  // ---- 确定范围 ----
  let startLine: number;
  let endLine: number;
  const sel = editor.selection;

  if (!sel.isEmpty) {
    startLine = sel.start.line;
    endLine = sel.end.line;
    // 选到下一行行首时，那一行其实没被选中
    if (sel.end.character === 0 && endLine > startLine) endLine -= 1;
  } else {
    const symbols = await symbolsOf(doc.uri);
    const located = findInnermost(symbols, sel.active);
    if (!located) {
      void vscode.window.showInformationMessage('Tandem: 请先选中要改的代码，或把光标放进一个函数里');
      return;
    }
    startLine = located.symbol.range.start.line;
    endLine = located.symbol.range.end.line;
  }

  const code = doc.getText(
    new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length),
  );
  if (code.trim().length === 0) {
    void vscode.window.showInformationMessage('Tandem: 选中的是空内容');
    return;
  }

  // ---- 问意图（可留空） ----
  const intent = await vscode.window.showInputBox({
    title: 'Tandem: 想改什么？',
    prompt: '留空 = 让我看看这段代码有什么值得改的（回车即可）',
    placeHolder: '例如：太长想拆开 / 想加错误处理 / 想减少重复',
    ignoreFocusOut: true,
  });
  if (intent === undefined) {
    output.appendLine('[suggest] 已取消');
    return;
  }

  // ---- 收集该范围内的报错 ----
  const diagnostics = formatDiagnostics(doc, startLine, endLine);

  // ---- 调模型 ----
  const resolved = await resolveProvider(ctx);
  if (!resolved.ok) {
    void vscode.window
      .showWarningMessage(`Tandem: ${resolved.reason}`, '现在配置')
      .then((pick) => {
        if (pick === '现在配置') void vscode.commands.executeCommand('tandem.setApiKey');
      });
    return;
  }

  const spec = suggestOptionsPrompt({
    file: rel,
    startLine: startLine + 1,
    endLine: endLine + 1,
    languageId: doc.languageId,
    code,
    intent,
    diagnostics,
  });

  // 端点只认 effort 档位，不认 thinking_budget
  let reasoningEffort = effortOf(resolved.config.thinkingBudget);
  let maxTokens = SUGGEST_MAX_TOKENS;

  const attempt = (effort: Effort | undefined, budget: number) =>
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Tandem: 正在想方案…', cancellable: false },
      () =>
        chat({
          baseUrl: resolved.config.baseUrl,
          apiKey: resolved.config.apiKey,
          sessionId: resolved.config.sessionId,
          // 方案建议用快模型：它要的是「给你几个方向」，不是「替你定稿」。
          // 深度靠 thinking_budget 补，而不是靠换强模型 —— v4-pro 在跨境链路上要 2 分钟，
          // 而「方向对不对」这件事，想得久比拼词句更划算。
          model: resolved.config.fastModel,
          messages: [
            { role: 'system', content: spec.system },
            { role: 'user', content: spec.user },
          ],
          // 模型 output 上限是 384000（端点 /models 元数据），不再按 8k 那种旧印象压额度
          maxTokens: budget,
          temperature: 0.3,
          timeoutMs: Math.max(resolved.config.timeoutMs, MIN_TIMEOUT_MS),
          // 端点只认 effort 档位，不认 thinking_budget（换算见 config.effortOf）
          extraBody: effort ? { reasoning_effort: effort } : undefined,
        }),
    );

  let raw = '';
  let elapsed = 0;
  let lastReasoningChars = 0;
  try {
    let reply = await attempt(reasoningEffort, maxTokens);

    // 推理把预算吃光 → 自动降档重试一次。
    // 方案要输出完整 JSON，正文为空时解析必然失败，与其让用户手动重来一次，
    // 不如就地降一档 effort、预算翻倍再问一遍。
    const signals = {
      textLen: reply.text.trim().length,
      reasoningChars: reply.timing.reasoningChars,
      finishReason: reply.timing.finishReason,
      attempt: 1,
    };
    if (shouldRetryLower(signals)) {
      const lowered = nextEffort(reasoningEffort);
      const widened = retryBudget(maxTokens);
      output.appendLine(
        `[suggest] 预算被推理吃光（正文 0 字 · 推理 ${reply.timing.reasoningChars} 字 · ` +
          `finish=${reply.timing.finishReason ?? '未给'}）—— ` +
          `降档重试：effort ${reasoningEffort ?? '未发'} → ${lowered ?? '未发'}，max_tokens ${maxTokens} → ${widened}`,
      );
      reasoningEffort = lowered;
      maxTokens = widened;
      reply = await attempt(reasoningEffort, maxTokens);
      output.appendLine(
        `[suggest] 重试结果 · 正文 ${reply.text.trim().length} 字 · 推理 ${reply.timing.reasoningChars} 字 · ` +
          `finish=${reply.timing.finishReason ?? '未给'} · HTTP ${reply.timing.httpStatus ?? '?'}`,
      );
    }

    raw = reply.text;
    elapsed = Math.round(reply.timing.firstContentMs ?? reply.timing.totalMs);
    lastReasoningChars = reply.timing.reasoningChars;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    output.appendLine(`[suggest] 请求失败：${msg}`);
    void vscode.window.showErrorMessage(`Tandem 方案生成失败：${msg}`);
    return;
  }

  if (raw.trim().length === 0) {
    void vscode.window.showWarningMessage(
      'Tandem: 模型没有返回内容 —— 两次都被推理占满预算。调小 tandem.provider.thinkingBudget，' +
        '或把 tandem.provider.fastModel 换成推理更少的模型',
    );
    return;
  }

  // ---- 解析 ----
  const parsed = parseOptions(raw);
  if (!parsed.ok) {
    output.appendLine(`[suggest] 解析失败：${parsed.reason}`);
    output.appendLine(`[suggest] 原文前 200 字：${raw.slice(0, 200)}`);
    ExplainPanel.show({
      title: `方案建议 · ${rel}:${startLine + 1}`,
      markdown: raw,
      meta: `⚠ 没能解析成结构化方案（${parsed.reason}）· 下面是模型原话`,
    });
    return;
  }

  output.appendLine(
    `[suggest] ${parsed.options.length} 个方案${parsed.ignored > 0 ? `（丢弃 ${parsed.ignored} 个结构不完整的）` : ''}：${describeOptions(parsed.options)}`,
  );
  // 推理链有没有真的变长，只能靠这几个数字看出来 —— 不然「延长推理」就只是句口号
  output.appendLine(
    `[suggest] 模型 ${resolved.config.fastModel} · 推理预算 ${resolved.config.thinkingBudget} · ` +
      `实际推理 ${lastReasoningChars} 字 · 首正文 ${elapsed} ms`,
  );

  state = {
    file: rel,
    uri: doc.uri,
    startLine,
    endLine,
    languageId: doc.languageId,
    options: parsed.options,
  };

  if (parsed.options.length < 2) {
    void vscode.window.showWarningMessage(
      `Tandem: 只拿到了 ${parsed.options.length} 个方案（预期至少 2 个）`,
    );
  }

  ExplainPanel.show({
    title: `方案建议 · ${rel}:${startLine + 1}–${endLine + 1}`,
    markdown: '',
    meta: `${resolved.config.fastModel} · 推理预算 ${resolved.config.thinkingBudget} · ${elapsed} ms · ${parsed.options.length} 个方案`,
    options: parsed.options.map((o) => ({ ...o })),
  });
}

// ---------------------------------------------------------------- 选方案

export async function useOption(
  _ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  index: number,
): Promise<void> {
  if (!state) {
    void vscode.window.showInformationMessage('Tandem: 先运行一次「Tandem: 给我几个方案」');
    return;
  }
  const opt = state.options[index];
  if (!opt) {
    void vscode.window.showWarningMessage(`Tandem: 没有第 ${index + 1} 个方案`);
    return;
  }
  if (opt.code.trim().length === 0) {
    void vscode.window.showInformationMessage(`「${opt.title}」没有给出可替换的代码片段，只能作为方向参考`);
    return;
  }

  pending = {
    file: state.file,
    startLine: state.startLine,
    endLine: state.endLine,
    code: opt.code,
    title: opt.title,
    languageId: state.languageId,
    createdAt: Date.now(),
  };

  await showPreview(state.uri, state.startLine, state.endLine, opt.code, opt.title, output);
  output.appendLine(`[suggest] 已选中「${opt.title}」，等待确认应用`);

  void vscode.window.showInformationMessage(
    `已选中「${opt.title}」—— 右侧是差异预览，确认后运行「Tandem: 应用这个方案」`,
  );
}

// ---------------------------------------------------------------- 内部

async function showPreview(
  uri: vscode.Uri,
  startLine: number,
  endLine: number,
  code: string,
  title: string,
  output: vscode.OutputChannel,
): Promise<void> {
  let doc: vscode.TextDocument;
  try {
    doc = await vscode.workspace.openTextDocument(uri);
  } catch {
    void vscode.window.showWarningMessage('Tandem: 打不开源文件，预览已跳过');
    return;
  }

  const lines = doc.getText().split(/\r?\n/);
  const after = [
    ...lines.slice(0, startLine),
    ...code.split('\n'),
    ...lines.slice(endLine + 1),
  ].join('\n');

  const previewUriValue = previewUri(doc.fileName || 'preview.txt', String(Date.now()));
  setPreviewContent(previewUriValue, after);

  try {
    await vscode.commands.executeCommand(
      'vscode.diff',
      doc.uri,
      previewUriValue,
      `Tandem 预览 · ${title}`,
    );
  } catch (err) {
    output.appendLine(
      `[suggest] diff 打开失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function symbolsOf(uri: vscode.Uri): Promise<vscode.DocumentSymbol[]> {
  try {
    const result = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider',
      uri,
    );
    return Array.isArray(result) ? result.filter((s) => s !== undefined && s !== null) : [];
  } catch {
    return [];
  }
}

function formatDiagnostics(doc: vscode.TextDocument, startLine: number, endLine: number): string {
  const diags = vscode.languages
    .getDiagnostics(doc.uri)
    .filter((d) => d.range.start.line >= startLine && d.range.start.line <= endLine);
  if (diags.length === 0) return '';
  return diags
    .slice(0, MAX_DIAGNOSTICS_IN_PROMPT)
    .map((d) => `L${d.range.start.line + 1} [${codeString(d.code)}] ${d.message}`)
    .join('\n');
}

function codeString(code: vscode.Diagnostic['code']): string {
  if (code === undefined) return '';
  if (typeof code === 'string') return code;
  if (typeof code === 'number') return String(code);
  return String(code.value);
}
