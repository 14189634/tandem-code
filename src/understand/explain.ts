/**
 * 三个"理解"动作（M3）
 *
 * 铁律：这一层**只读**。
 * 不写文件、不改 buffer、不产生任何编辑提案。解释完代码原样在那里。
 * 想改代码请走 M4/M5 —— 那条路有 diff 确认。
 *
 * 缓存只用在文件职责摘要上：同一文件内容没变就复用，验收要求命中率 > 90%。
 * 选区和报错解释不缓存——它们的内容每次都不同，缓存只会浪费磁盘。
 */

import { join } from 'node:path';
import * as vscode from 'vscode';
import { effortOf, EXPLAIN_MAX_TOKENS, MIN_TIMEOUT_MS, resolveProvider } from '../config';
import { chat } from '../llm/client';
import { nextEffort, retryBudget, shouldRetryLower, type Effort } from '../llm/retry';
import { formatRetrievalMeta, withRetrievalGuidance } from '../retrieve/guidance';
import { runRetrieve, type RetrieveRunResult } from '../retrieve/runner';
import { ExplainPanel } from '../ui/panel';
import { findInnermost } from '../verify/analyzer';
import {
  contentHash,
  hitRate,
  loadCache,
  lookup,
  put,
  recordRequest,
  saveCache,
  summaryKey,
} from './cache';
import { diagnosticPrompt, explainSelectionPrompt, fileRolePrompt, type PromptSpec } from './prompts';

/** 选区超过这个行数就截断 —— 整段贴给模型又慢又贵，还稀释重点 */
const MAX_SELECTION_LINES = 300;
/** 文件超过这个行数就只给前半部分 + 符号大纲 */
const MAX_FILE_LINES_FULL = 400;
const MAX_FILE_CHARS = 12_000;
/** 报错解释带上前后多少行 */
const DIAGNOSTIC_CONTEXT_LINES = 15;

// ---------------------------------------------------------------- 公共

interface ModelReply {
  text: string;
  meta: string;
}

async function callModel(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  spec: PromptSpec,
): Promise<ModelReply | undefined> {
  const resolved = await resolveProvider(ctx);
  if (!resolved.ok) {
    void vscode.window
      .showWarningMessage(`Tandem: ${resolved.reason}`, '现在配置')
      .then((pick) => {
        if (pick === '现在配置') void vscode.commands.executeCommand('tandem.setApiKey');
      });
    return undefined;
  }

  // 超时下限与生成路径同一口径（常量在 config.ts，只此一份）。
  // 原来这里裸传 resolved.config.timeoutMs，默认 30 秒 —— 解释整文件要送
  // 400 行正文 + 符号大纲，跨境链路上必然撞超时，这是用户报的第一现象。
  const timeoutMs = Math.max(resolved.config.timeoutMs, MIN_TIMEOUT_MS);

  const requestOnce = (effort: Effort | undefined, maxTokens: number) =>
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'Tandem: 正在理解…' },
      () =>
        chat({
          baseUrl: resolved.config.baseUrl,
          apiKey: resolved.config.apiKey,
          sessionId: resolved.config.sessionId,
          model: resolved.config.fastModel,
          messages: [
            { role: 'system', content: spec.system },
            { role: 'user', content: spec.user },
          ],
          maxTokens,
          temperature: 0.2,
          timeoutMs,
          // 端点只认 effort 档位，不认 thinking_budget（见 config.effortOf 的实测说明）。
          // 原来这里完全没有 extraBody，等于让端点按默认深度推理 —— 第二现象的直接成因。
          extraBody: effort ? { reasoning_effort: effort } : undefined,
        }),
    );

  try {
    let effort = effortOf(resolved.config.thinkingBudget);
    let maxTokens = EXPLAIN_MAX_TOKENS;
    let attempt = 1;
    let reply = await requestOnce(effort, maxTokens);

    // 两次请求的上限由 shouldRetryLower 的 attempt 硬上限保证，环路必然终止。
    for (;;) {
      const textLen = reply.text.trim().length;
      // 每次尝试都留痕：不记录的话，用户只能看见「失败」两个字，
      // 无从判断是推理吃光了预算、还是链路把内容吃了。
      output.appendLine(
        `[understand] 第 ${attempt} 次 · effort=${effort ?? '未发'} · max_tokens=${maxTokens} · ` +
          `正文 ${textLen} 字 · 推理 ${reply.timing.reasoningChars} 字 · ` +
          `finish=${reply.timing.finishReason ?? '未给'} · HTTP ${reply.timing.httpStatus ?? '?'} · ` +
          `${Math.round(reply.timing.totalMs)} ms`,
      );

      if (textLen > 0) break;

      const signals = {
        textLen,
        reasoningChars: reply.timing.reasoningChars,
        finishReason: reply.timing.finishReason,
        attempt,
      };
      if (!shouldRetryLower(signals)) break;

      const lowered = nextEffort(effort);
      const widened = retryBudget(maxTokens);
      output.appendLine(
        `[understand] 预算被推理吃光 —— 降档重试：effort ${effort ?? '未发'} → ${lowered ?? '未发'}，` +
          `max_tokens ${maxTokens} → ${widened}`,
      );
      effort = lowered;
      maxTokens = widened;
      attempt += 1;
      reply = await requestOnce(effort, maxTokens);
    }

    const trimmed = reply.text.trim();
    if (trimmed.length === 0) {
      const t = reply.timing;
      output.appendLine(
        `[understand] 两次都没拿到正文 · 推理 ${t.reasoningChars} 字 · ` +
          `finish=${t.finishReason ?? '未给'} · HTTP ${t.httpStatus ?? '?'} · 总 ${Math.round(t.totalMs)} ms`,
      );
      // 提示必须指向**用户真能改的设置**。
      // 原来写的是「试试提高 max_tokens」—— 那是 prompts.ts 里的代码常量，
      // 用户在 settings.json 里翻不到它，等于把故障甩给了改不了的人。
      void vscode.window.showWarningMessage(
        'Tandem: 模型没有返回内容 —— 推理把 token 预算用完了（已自动降档重试一次）。' +
          '调小设置 tandem.provider.thinkingBudget，或把 tandem.provider.fastModel 换成推理更少的模型',
      );
      return undefined;
    }

    const elapsed = Math.round(reply.timing.firstContentMs ?? reply.timing.totalMs);
    return {
      text: trimmed,
      meta: `${resolved.config.fastModel} · ${elapsed} ms · ${trimmed.length} 字`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    output.appendLine(`[understand] 请求失败：${msg}`);
    void vscode.window.showErrorMessage(`Tandem 请求失败：${msg}`);
    return undefined;
  }
}

/**
 * 检索版解释（v0.3）：explainSelection / explainDiagnostic 用。
 * 模型可以先用只读工具跨文件查证，再按原格式作答。
 * explainFile 仍走上面的 callModel（缓存 + 单轮）。
 */
async function callModelWithRetrieval(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  spec: PromptSpec,
): Promise<ModelReply | undefined> {
  const resolved = await resolveProvider(ctx);
  if (!resolved.ok) {
    void vscode.window
      .showWarningMessage(`Tandem: ${resolved.reason}`, '现在配置')
      .then((pick) => {
        if (pick === '现在配置') void vscode.commands.executeCommand('tandem.setApiKey');
      });
    return undefined;
  }

  const ac = new AbortController();
  let result: RetrieveRunResult;
  try {
    result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Tandem: 正在理解…',
        cancellable: true,
      },
      (_progress, token) => {
        token.onCancellationRequested(() => ac.abort());
        return runRetrieve(ctx, {
          question: spec.user,
          system: withRetrievalGuidance(spec.system, 'explain'),
          maxTokens: EXPLAIN_MAX_TOKENS,
          output,
          signal: ac.signal,
        });
      },
    );
  } catch (err) {
    if (ac.signal.aborted) {
      output.appendLine('[understand] 已取消');
      void vscode.window.showInformationMessage('Tandem: 解释已取消');
      return undefined;
    }
    const msg = err instanceof Error ? err.message : String(err);
    output.appendLine(`[understand] 请求失败：${msg}`);
    void vscode.window.showErrorMessage(`Tandem 请求失败：${msg}`);
    return undefined;
  }

  const trimmed = result.text.trim();
  if (trimmed.length === 0) {
    output.appendLine(
      `[understand] 检索完成但没拿到正文 · 检索 ${result.rounds} 轮 · ${result.linesRead} 行`,
    );
    void vscode.window.showWarningMessage(
      'Tandem: 模型没有返回内容 —— 推理把 token 预算用完了。' +
        '调小设置 tandem.provider.thinkingBudget，或把 tandem.provider.fastModel 换成推理更少的模型',
    );
    return undefined;
  }

  const elapsed = Math.round(result.elapsedMs);
  return {
    text: trimmed,
    meta:
      `${resolved.config.fastModel} · ${elapsed} ms · ${trimmed.length} 字 · ` +
      `${formatRetrievalMeta(result.rounds, result.linesRead, result.elapsedMs)}`,
  };
}

function relPathOf(uri: vscode.Uri): string | undefined {
  if (!vscode.workspace.getWorkspaceFolder(uri)) return undefined;
  return vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
}

function cacheDir(): string | undefined {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return root ? join(root, '.tandem', 'cache') : undefined;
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

function outlineOf(symbols: readonly vscode.DocumentSymbol[], depth = 0): string {
  const lines: string[] = [];
  for (const s of symbols) {
    const pad = '  '.repeat(depth);
    lines.push(`${pad}- ${s.name}（${kindLabel(s.kind)}）L${s.range.start.line + 1}–${s.range.end.line + 1}`);
    if (s.children.length > 0) lines.push(outlineOf(s.children, depth + 1));
  }
  return lines.join('\n');
}

function kindLabel(kind: vscode.SymbolKind): string {
  switch (kind) {
    case vscode.SymbolKind.Class:
      return '类';
    case vscode.SymbolKind.Interface:
      return '接口';
    case vscode.SymbolKind.Function:
      return '函数';
    case vscode.SymbolKind.Method:
      return '方法';
    case vscode.SymbolKind.Property:
      return '属性';
    case vscode.SymbolKind.Constant:
      return '常量';
    case vscode.SymbolKind.Variable:
      return '变量';
    case vscode.SymbolKind.Enum:
      return '枚举';
    default:
      return '符号';
  }
}

// ---------------------------------------------------------------- ① 解释选中

export async function explainSelection(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage('Tandem: 先打开一个文件');
    return;
  }
  const doc = editor.document;
  const rel = relPathOf(doc.uri);
  if (!rel) {
    void vscode.window.showInformationMessage('Tandem: 只能解释工作区内的文件');
    return;
  }

  let range: vscode.Range;
  let symbolName: string | undefined;

  if (!editor.selection.isEmpty) {
    range = new vscode.Range(
      editor.selection.start.line,
      0,
      editor.selection.end.line,
      doc.lineAt(editor.selection.end.line).text.length,
    );
  } else {
    // 没选中就把光标所在的函数/类整块解释掉 —— 比报错"请先选中"友好得多
    const symbols = await symbolsOf(doc.uri);
    const located = findInnermost(symbols, editor.selection.active);
    if (!located) {
      void vscode.window.showInformationMessage('Tandem: 请先选中一段代码，或把光标放进一个函数/类里');
      return;
    }
    range = located.symbol.range;
    symbolName = located.symbol.name;
  }

  let code = doc.getText(range);
  const lineCount = range.end.line - range.start.line + 1;
  if (lineCount > MAX_SELECTION_LINES) {
    const lines = code.split('\n').slice(0, MAX_SELECTION_LINES);
    code = `${lines.join('\n')}\n// …（后面还有 ${lineCount - MAX_SELECTION_LINES} 行未送入）`;
    output.appendLine(`[understand] 选区 ${lineCount} 行，截断到 ${MAX_SELECTION_LINES} 行`);
  }

  const spec = explainSelectionPrompt({
    file: rel,
    startLine: range.start.line + 1,
    endLine: range.end.line + 1,
    languageId: doc.languageId,
    code,
    ...(symbolName ? { symbolName } : {}),
  });

  const reply = await callModelWithRetrieval(ctx, output, spec);
  if (!reply) return;

  ExplainPanel.show({
    title: symbolName ? `解释 ${symbolName}` : `解释选中代码 · ${rel}:${range.start.line + 1}`,
    markdown: reply.text,
    meta: reply.meta,
  });
}

// ---------------------------------------------------------------- ② 文件职责

export async function explainFile(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage('Tandem: 先打开一个文件');
    return;
  }
  const doc = editor.document;
  const rel = relPathOf(doc.uri);
  if (!rel) {
    void vscode.window.showInformationMessage('Tandem: 只能分析工作区内的文件');
    return;
  }

  const content = doc.getText();
  const hash = contentHash(content);
  const key = summaryKey(rel);
  const dir = cacheDir();

  // ① 查缓存
  if (dir) {
    let cache = await loadCache(dir);
    const found = lookup(cache, key, hash);
    if (found.hit && found.text) {
      cache = recordRequest(cache, true);
      await saveCache(dir, cache).catch(() => undefined);
      output.appendLine(
        `[understand] 命中缓存：${rel}（累计命中率 ${(hitRate(cache) * 100).toFixed(0)}%）`,
      );
      ExplainPanel.show({
        title: `文件职责 · ${rel}`,
        markdown: found.text,
        meta: `命中缓存 · 累计命中率 ${(hitRate(cache) * 100).toFixed(0)}%（${cache.stats.hits}/${cache.stats.requests}）`,
      });
      return;
    }
  }

  // ② 未命中，构造输入
  const symbols = await symbolsOf(doc.uri);
  const truncated = doc.lineCount > MAX_FILE_LINES_FULL;
  let body = content;
  if (truncated) {
    const endLine = Math.min(doc.lineCount - 1, MAX_FILE_LINES_FULL);
    body = doc.getText(new vscode.Range(0, 0, endLine, doc.lineAt(endLine).text.length));
  }
  if (body.length > MAX_FILE_CHARS) body = `${body.slice(0, MAX_FILE_CHARS)}\n// …（已截断）`;

  const spec = fileRolePrompt({
    file: rel,
    totalLines: doc.lineCount,
    languageId: doc.languageId,
    body,
    outline: outlineOf(symbols),
    truncated,
  });

  const reply = await callModel(ctx, output, spec);
  if (!reply) return;

  // ③ 回写缓存
  if (dir) {
    let cache = await loadCache(dir);
    cache = put(cache, key, hash, reply.text, reply.meta.split(' · ')[0] ?? 'unknown');
    cache = recordRequest(cache, false);
    await saveCache(dir, cache).catch((err: unknown) => {
      output.appendLine(`[understand] 缓存写入失败：${err instanceof Error ? err.message : String(err)}`);
    });
  }

  ExplainPanel.show({
    title: `文件职责 · ${rel}`,
    markdown: reply.text,
    meta: reply.meta,
  });
}

// ---------------------------------------------------------------- ③ 解释报错

export async function explainDiagnostic(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage('Tandem: 先打开一个文件');
    return;
  }
  const doc = editor.document;
  const rel = relPathOf(doc.uri);
  if (!rel) {
    void vscode.window.showInformationMessage('Tandem: 只能解释工作区内的文件');
    return;
  }

  const pos = editor.selection.active;
  const diags = vscode.languages.getDiagnostics(doc.uri);
  if (diags.length === 0) {
    void vscode.window.showInformationMessage('Tandem: 这个文件当前没有报错');
    return;
  }

  // 光标在报错范围内最好；否则退到同一行上的第一条
  const picked =
    diags.find((d) => d.range.contains(pos)) ??
    diags.filter((d) => d.range.start.line === pos.line).sort((a, b) => a.range.start.character - b.range.start.character)[0];

  if (!picked) {
    void vscode.window.showInformationMessage(
      `Tandem: 光标不在任何报错上（这个文件有 ${diags.length} 条，把光标移到红线处再试）`,
    );
    return;
  }

  const line = picked.range.start.line;
  const from = Math.max(0, line - DIAGNOSTIC_CONTEXT_LINES);
  const to = Math.min(doc.lineCount - 1, line + DIAGNOSTIC_CONTEXT_LINES);
  const context = doc.getText(new vscode.Range(from, 0, to, doc.lineAt(to).text.length));

  const spec = diagnosticPrompt({
    file: rel,
    line: line + 1,
    code: codeString(picked.code),
    message: picked.message,
    severity: severityLabel(picked.severity),
    context,
    languageId: doc.languageId,
  });

  const reply = await callModelWithRetrieval(ctx, output, spec);
  if (!reply) return;

  ExplainPanel.show({
    title: `报错解释 · ${rel}:${line + 1}`,
    markdown: reply.text,
    meta: reply.meta,
  });
}

function codeString(code: vscode.Diagnostic['code']): string {
  if (code === undefined) return '';
  if (typeof code === 'string') return code;
  if (typeof code === 'number') return String(code);
  return String(code.value);
}

function severityLabel(s: vscode.DiagnosticSeverity): string {
  switch (s) {
    case vscode.DiagnosticSeverity.Error:
      return '错误';
    case vscode.DiagnosticSeverity.Warning:
      return '警告';
    case vscode.DiagnosticSeverity.Information:
      return '提示';
    default:
      return '建议';
  }
}
