/**
 * 写代码（M5）
 *
 * 两种入口：
 *   ① `@tandem` 注释 —— 你在注释里写要求，在它下面生成实现
 *   ② 选区改写 —— 选中一段，说怎么改
 *
 * 两条路都走同一个闭环：**生成 → diff 预览 → 你点应用 → 才落盘**。
 * 没有任何路径会在你没确认的情况下改文件。
 *
 * 三道闸门，任何一道不过就拒绝写入：
 *   ① 行号快照比对 —— 生成期间你改了文件，行号对不上就作废
 *   ② 注释保留校验 —— 新文本里你的 `@tandem` 注释必须原样还在
 *   ③ 非空校验 —— 生成的代码不能是空的或只剩一句"做不到"
 */

import * as vscode from 'vscode';
import { effortOf, MIN_TIMEOUT_MS, resolveProvider } from '../config';
import { chat, describeFailure, type Timing } from '../llm/client';
import { nextEffort, retryBudget, shouldRetryLower, type Effort } from '../llm/retry';
import {
  peekPendingChange,
  setPendingChange,
  takePendingChange,
  type PendingChange,
} from '../suggest/suggest';
import { previewUri, setPreviewContent } from '../suggest/preview';
import { ExplainPanel } from '../ui/panel';
import { findInnermost } from '../verify/analyzer';
import { implementMarkerPrompt, rewriteSelectionPrompt } from '../understand/prompts';
import { buildContext, type ExternalSegment } from './context';
import {
  applyReplacement,
  commentsPreserved,
  findMarkers,
  indentCode,
  stripCodeFence,
  type TandemMarker,
} from './edit';
import { formatUseReport, resolveUses } from './external';

/**
 * 生成一次的 max_tokens 基准。
 *
 * 额度按模型的真实能力给，不按印象给。`/models` 元数据：deepseek-v4.1-flash 的
 * limit 是 {context: 1000000, output: 384000}，不是早期模型那种 8k。
 * 取 32768 —— 足够覆盖「推理 8850 字 + 正文 2000 token」这种极端情况，
 * 又不至于一次跑太久（max_tokens 是上限，不是目标，不会因此多花钱）。
 *
 * 预算被推理吃光时按 retryBudget 翻倍到 65536，仍远低于 output 上限。
 */
const GEN_MAX_TOKENS = 32_768;
/** 生成时给模型看的上下文行数 */
const CONTEXT_LINES = 25;

// ---------------------------------------------------------------- ① @tandem

export async function generateFromMarker(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  atLine?: number,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage('Tandem: 先打开一个文件');
    return;
  }
  const doc = editor.document;
  const markers = findMarkers(doc.getText());

  if (markers.length === 0) {
    void vscode.window.showInformationMessage(
      'Tandem: 这个文件里没有 `@tandem` 注释。写一行 `// @tandem 实现 xxx` 再试',
    );
    return;
  }

  const marker = await pickMarker(markers, atLine ?? editor.selection.active.line);
  if (!marker) return;

  // ---- 确定替换范围 ----
  // `@use` 行写在 `@tandem` 下方，而替换从注释下一行开始 —— 不跳过它们，
  // 生成的代码会把用户写的 `@use` 一起覆盖掉。所以起点要往后推「@use 块占的行数」。
  const bodyLine = marker.line + 1 + marker.useLineCount;

  const symbols = await symbolsOf(doc.uri);
  const nextLine = Math.min(bodyLine, Math.max(0, doc.lineCount - 1));
  const located = findInnermost(symbols, new vscode.Position(nextLine, marker.indent.length));

  let startLine: number;
  let endLine: number;
  let signature = '';

  if (located && located.symbol.range.start.line >= bodyLine) {
    // 注释下面紧跟一个符号：整个替换掉（**注释行与 @use 行都不在范围内**）
    startLine = located.symbol.range.start.line;
    endLine = located.symbol.range.end.line;
    signature = signatureOf(doc, located.symbol);
  } else {
    // 注释在文件里、函数外，或者本身就在函数体内：纯插入（插在 @use 块之后）
    startLine = bodyLine;
    endLine = bodyLine - 1;
  }

  // ---- 外部上下文：@use 指定的别的文件 ----
  // 路径不存在、符号找不到、用户取消预算确认，都直接中止 —— 用户划定了上下文
  // 却没给到，生成出来的代码不可信，不如不生成。
  let external: ExternalSegment[] | undefined;
  if (marker.uses.length > 0) {
    if (marker.usesTruncated) {
      // 撞了行数上限：后面还有 @use 没读进来。少读要让人知道，不能装作读全了
      output.appendLine('[write] @use 行数超过上限，后面几行没有读取');
      void vscode.window.showWarningMessage(
        'Tandem: 这个 @tandem 下面的 @use 行太多，只读了前面一部分。把用不到的删掉再试',
      );
    }
    external = await resolveUses(marker.uses, doc.uri, output);
    if (!external) return;
    for (const line of formatUseReport(external)) output.appendLine(line);
  }

  // ---- 上下文：文件头部 + 当前符号声明 + 注释上方 + @use 外部文件 ----
  // 只取注释上方 25 行会让模型看不见类型定义 —— 长文件里质量掉一半的原因就在这。
  const bundle = buildContext({
    lines: doc.getText().split(/\r?\n/),
    markerLine: marker.line,
    symbolStart:
      located && located.symbol.range.start.line < marker.line
        ? located.symbol.range.start.line
        : undefined,
    nearLines: CONTEXT_LINES,
    external,
  });
  output.appendLine(
    `[write] 上下文 ${bundle.lineCount} 行 · ` +
      bundle.segments.map((s) => `${s.label}(${s.startLine + 1}–${s.endLine + 1})`).join(' / '),
  );
  if (bundle.externalLineCount > 0) {
    output.appendLine(`[write] 上下文另含 @use 外部 ${bundle.externalLineCount} 行`);
  }

  const spec = implementMarkerPrompt({
    file: relPathOf(doc.uri) ?? doc.fileName,
    languageId: doc.languageId,
    instruction: marker.instruction,
    context: bundle.markdown,
    signature,
  });

  const code = await generate(ctx, output, spec, '正在按注释实现…');
  if (!code) return;

  const indented = indentCode(code, marker.indent);
  register({
    doc,
    startLine,
    endLine,
    code: indented,
    title: `@tandem ${marker.instruction || '实现'}`,
    // `@use` 行也是用户写的注释，一样不许被生成结果破坏
    preserve: [marker.raw, ...marker.useRaws],
    output,
  });
}

// ---------------------------------------------------------------- ② 选区改写

export async function rewriteSelection(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage('Tandem: 先打开一个文件');
    return;
  }
  const doc = editor.document;
  if (editor.selection.isEmpty) {
    void vscode.window.showInformationMessage('Tandem: 先选中要改的代码');
    return;
  }

  const sel = editor.selection;
  const startLine = sel.start.line;
  let endLine = sel.end.line;
  if (sel.end.character === 0 && endLine > startLine) endLine -= 1;

  const code = doc.getText(new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length));
  if (code.trim().length === 0) {
    void vscode.window.showInformationMessage('Tandem: 选中的是空内容');
    return;
  }

  const instruction = await vscode.window.showInputBox({
    title: 'Tandem: 怎么改这段代码？',
    prompt: '说清要做什么。只想清理格式就写「只调整格式，不改逻辑」',
    placeHolder: '例如：加错误处理 / 拆成两个函数 / 改成 async',
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim().length === 0 ? '改动要求不能为空' : null),
  });
  if (instruction === undefined) {
    output.appendLine('[write] 已取消');
    return;
  }

  const spec = rewriteSelectionPrompt({
    file: relPathOf(doc.uri) ?? doc.fileName,
    languageId: doc.languageId,
    code,
    instruction,
    startLine: startLine + 1,
    endLine: endLine + 1,
  });

  const result = await generate(ctx, output, spec, '正在改写…');
  if (!result) return;

  // 模型说做不到时，不假装成功
  if (/^\/\/\s*做不到[:：]/.test(result)) {
    output.appendLine(`[write] 模型拒绝改动：${result}`);
    void vscode.window.showWarningMessage(`Tandem: ${result.replace(/^\/\/\s*做不到[:：]\s*/, '做不到：')}`);
    return;
  }

  const firstLineText = doc.lineAt(startLine).text;
  const indent = ' '.repeat(firstLineText.length - firstLineText.trimStart().length);
  register({
    doc,
    startLine,
    endLine,
    code: indentCode(result, indent),
    title: `改写：${instruction.slice(0, 24)}`,
    preserve: [],
    output,
  });
}

// ---------------------------------------------------------------- ③ 应用

export async function applyPending(output: vscode.OutputChannel): Promise<void> {
  // 用 peek 而不是 take：闸门拒绝时改动要留着，用户还能重试一次。
  // take 的话一次误判就把生成结果弄丢了。
  const pending = peekPendingChange();
  if (!pending) {
    void vscode.window.showInformationMessage(
      'Tandem: 没有待应用的改动。先出方案或生成实现，选中后再来',
    );
    return;
  }

  // 定位文档：**优先用编辑器里已经打开的那个**。
  // 未保存的新文件在磁盘上根本不存在，openTextDocument 会直接失败 ——
  // 用户看到的就是「已生成」+「打开失败」，改动永远应用不上。
  const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();
  const targetPath = pending.filePath;
  const alreadyOpen = targetPath
    ? vscode.workspace.textDocuments.find((d) => norm(d.uri.fsPath) === norm(targetPath))
    : undefined;

  let doc: vscode.TextDocument;
  if (alreadyOpen) {
    doc = alreadyOpen;
  } else {
    const target = targetPath
      ? vscode.Uri.file(targetPath)
      : vscode.Uri.joinPath(
          vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file('.'),
          pending.file,
        );
    try {
      doc = await vscode.workspace.openTextDocument(target);
    } catch (err) {
      output.appendLine(`[write] 打开失败：${err instanceof Error ? err.message : String(err)}`);
      void vscode.window.showErrorMessage(
        `Tandem: 打不开 ${pending.file}（可能已移动或删除）。改动还留着，把文件放回原位可以再试`,
      );
      return;
    }
  }

  const currentLines = doc.getText().split(/\r?\n/);
  const inserting = pending.startLine > pending.endLine;

  // 闸门 ①：行号快照比对 —— 生成期间文件被改过就作废
  if (pending.startLine > currentLines.length) {
    void vscode.window.showErrorMessage('Tandem: 文件已经变了，这次改动作废，请重新生成');
    return;
  }
  if (!inserting && pending.endLine >= currentLines.length) {
    void vscode.window.showErrorMessage('Tandem: 文件变短了，这次改动作废，请重新生成');
    return;
  }
  if (!inserting && pending.originalSlice !== undefined) {
    const slice = currentLines.slice(pending.startLine, pending.endLine + 1).join('\n');
    if (slice !== pending.originalSlice) {
      output.appendLine('[write] 拒绝：目标范围的内容已经变了');
      void vscode.window.showErrorMessage(
        'Tandem: 你在这期间改了这段代码，为避免覆盖你的修改，这次改动作废',
      );
      return;
    }
  }
  // 纯插入没有原文可比，用锚点行兜底：插入点上方那行必须没变。
  // 少了这道检查，生成期间往文件上方插几行，代码就会被插到错位置。
  if (inserting && pending.anchorLine !== undefined && pending.anchorLineText !== undefined) {
    const actual = currentLines[pending.anchorLine] ?? '';
    if (actual !== pending.anchorLineText) {
      output.appendLine(
        `[write] 拒绝：第 ${pending.anchorLine + 1} 行已变（原「${pending.anchorLineText.slice(0, 40)}」→ 现「${actual.slice(0, 40)}」）`,
      );
      void vscode.window.showErrorMessage(
        'Tandem: 生成期间文件上方有改动，插入位置可能已经不对，这次改动作废',
      );
      return;
    }
  }

  // 闸门 ②：注释保留校验（先算新文本再比对，不写进去再检查）
  const updatedText = applyReplacement(doc.getText(), {
    startLine: pending.startLine,
    endLine: pending.endLine,
    newText: pending.code,
  });
  if (!commentsPreserved(pending.preserve ?? [], updatedText)) {
    output.appendLine('[write] 拒绝：新文本会破坏 @tandem 注释');
    void vscode.window.showErrorMessage(
      'Tandem: 生成的代码会动到你的 @tandem 注释，已拒绝写入。换个说法再试一次',
    );
    return;
  }

  // 闸门 ③：非空
  if (pending.code.trim().length === 0) {
    void vscode.window.showErrorMessage('Tandem: 生成结果是空的，已拒绝写入');
    return;
  }

  const edit = new vscode.WorkspaceEdit();
  if (inserting) {
    edit.insert(doc.uri, new vscode.Position(pending.startLine, 0), `${pending.code}\n`);
  } else {
    const endText = doc.lineAt(Math.min(pending.endLine, doc.lineCount - 1)).text;
    edit.replace(
      doc.uri,
      new vscode.Range(pending.startLine, 0, pending.endLine, endText.length),
      pending.code,
    );
  }

  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    void vscode.window.showErrorMessage('Tandem: 应用失败（编辑器拒绝了这次编辑）');
    return;
  }

  takePendingChange(); // 真正写进去了才清空

  // 把改动处滚进视野并选中。
  // 少了这一步，文件是打开了，但改动在屏幕外 —— 用户看到的就是「什么都没发生」。
  const added = pending.code.split('\n').length;
  const firstLine = Math.min(pending.startLine, Math.max(0, doc.lineCount - 1));
  const lastLine = Math.min(firstLine + added - 1, Math.max(0, doc.lineCount - 1));
  const range = new vscode.Range(firstLine, 0, lastLine, doc.lineAt(lastLine).text.length);
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  editor.selection = new vscode.Selection(range.start, range.end);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenter);

  const where = `第 ${firstLine + 1}–${lastLine + 1} 行`;
  output.appendLine(`[write] 已应用「${pending.title}」到 ${pending.file}（${where}）`);
  void vscode.window.showInformationMessage(
    `已写入编辑器${where}。还没存盘 —— Ctrl+S 保存，Ctrl+Z 撤回`,
  );
}

// ---------------------------------------------------------------- 内部

interface RegisterArgs {
  doc: vscode.TextDocument;
  startLine: number;
  endLine: number;
  code: string;
  title: string;
  preserve: string[];
  output: vscode.OutputChannel;
}

async function register(args: RegisterArgs): Promise<void> {
  const { doc, startLine, endLine, code, title, preserve, output } = args;

  const lines = doc.getText().split(/\r?\n/);
  const after = [
    ...lines.slice(0, startLine),
    ...code.split('\n'),
    ...lines.slice(endLine + 1),
  ].join('\n');

  const previewUriValue = previewUri(doc.fileName || 'preview.txt', String(Date.now()));
  setPreviewContent(previewUriValue, after);

  const originalSlice = startLine <= endLine ? lines.slice(startLine, endLine + 1).join('\n') : '';

  // 纯插入没有原文快照，用插入点上方那一行当锚点，防止位置漂移
  const anchorLine = startLine > 0 ? startLine - 1 : 0;
  setPendingChange({
    file: relPathOf(doc.uri) ?? doc.fileName,
    filePath: doc.uri.fsPath,
    startLine,
    endLine,
    code,
    title,
    languageId: doc.languageId,
    createdAt: Date.now(),
    preserve,
    originalSlice,
    anchorLine,
    anchorLineText: lines[anchorLine] ?? '',
  } satisfies PendingChange);

  try {
    await vscode.commands.executeCommand(
      'vscode.diff',
      doc.uri,
      previewUriValue,
      `Tandem 预览 · ${title}`,
    );
  } catch (err) {
    output.appendLine(`[write] diff 打开失败：${err instanceof Error ? err.message : String(err)}`);
  }

  output.appendLine(`[write] 已生成「${title}」，等待确认（${code.split('\n').length} 行）`);

  const action = await vscode.window.showInformationMessage(
    `已生成「${title}」——先在右侧看差异，确认再应用`,
    '应用',
    '放弃',
  );
  if (action === '应用') {
    await applyPending(output);
  } else if (action === '放弃') {
    takePendingChange();
    output.appendLine('[write] 已放弃');
  }
}

async function generate(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  // spec 只搬 system/user；token 预算由本函数按 GEN_MAX_TOKENS 决定（见 config.ts），
  // 不跟着 prompt 走 —— 解释类的 8192 放到生成路径上会把正文截成半截代码。
  spec: { system: string; user: string },
  progressTitle: string,
): Promise<string | undefined> {
  const resolved = await resolveProvider(ctx);
  if (!resolved.ok) {
    void vscode.window
      .showWarningMessage(`Tandem: ${resolved.reason}`, '现在配置')
      .then((pick) => {
        if (pick === '现在配置') void vscode.commands.executeCommand('tandem.setApiKey');
      });
    return undefined;
  }

  // 端点只认 effort 档位，不认 thinking_budget（见 config.effortOf 的实测说明）
  const timeoutMs = Math.max(resolved.config.timeoutMs, MIN_TIMEOUT_MS);

  // 参数只构造一次：主请求和重试共用，避免两处漂移。
  // effort / maxTokens 作为参数传进来 —— 降档重试要改的正是这两样。
  const buildReq = (effort: Effort | undefined, maxTokens: number) => ({
    baseUrl: resolved.config.baseUrl,
    apiKey: resolved.config.apiKey,
    sessionId: resolved.config.sessionId,
    // 写代码用**快模型 + 推理预算**，不换强模型。
    // 实测：v4-pro 首正文 20 秒起、抖动时到 3 分钟；flash 同一任务 2.7–3.9 秒。
    // 深度来自推理预算，不来自模型档位。
    model: resolved.config.fastModel,
    messages: [
      { role: 'system' as const, content: spec.system },
      { role: 'user' as const, content: spec.user },
    ],
    maxTokens,
    temperature: 0.2,
    timeoutMs,
    extraBody: effort ? { reasoning_effort: effort } : undefined,
  });

  const attempt = (effort: Effort | undefined, maxTokens: number) =>
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Tandem: ${progressTitle}`,
        cancellable: true,
      },
      async (_progress, token) => {
        // 把 VS Code 的取消按钮接进 fetch 的中止信号，用户能随时叫停
        const bridge = new AbortController();
        const sub = token.onCancellationRequested(() => bridge.abort());
        try {
          return await chat({ ...buildReq(effort, maxTokens), signal: bridge.signal });
        } finally {
          sub.dispose();
        }
      },
    );

  try {
    let effort = effortOf(resolved.config.thinkingBudget);
    let maxTokens = GEN_MAX_TOKENS;

    let reply: { text: string; timing: Timing };
    try {
      reply = await attempt(effort, maxTokens);
    } catch (err) {
      const msg = describeFailure(err, timeoutMs);
      // 空流是跨境链路的常见瞬时故障：200 回来了、内容一个字节没有。
      // 重试一次通常就好，不必让用户手动再按一次快捷键。
      if (!/没有任何内容/.test(msg)) throw err;
      output.appendLine(`[write] ${msg} —— 重试一次`);
      reply = await attempt(effort, maxTokens);
    }

    // 推理把预算吃光 → 自动降档重试一次，不让用户手动重来。
    // 命中条件由 shouldRetryLower 判定（attempt 硬上限 2，环路必然终止）：
    // 「finish=length 且正文 0 字」或「只有推理没有正文」才值得再试。
    const firstSignals = {
      textLen: reply.text.trim().length,
      reasoningChars: reply.timing.reasoningChars,
      finishReason: reply.timing.finishReason,
      attempt: 1,
    };
    if (shouldRetryLower(firstSignals)) {
      const lowered = nextEffort(effort);
      const widened = retryBudget(maxTokens);
      output.appendLine(
        `[write] 预算被推理吃光（正文 0 字 · 推理 ${reply.timing.reasoningChars} 字 · ` +
          `finish=${reply.timing.finishReason ?? '未给'}）—— ` +
          `降档重试：effort ${effort ?? '未发'} → ${lowered ?? '未发'}，max_tokens ${maxTokens} → ${widened}`,
      );
      effort = lowered;
      maxTokens = widened;
      reply = await attempt(effort, maxTokens);
      output.appendLine(
        `[write] 重试结果 · 正文 ${reply.text.trim().length} 字 · 推理 ${reply.timing.reasoningChars} 字 · ` +
          `finish=${reply.timing.finishReason ?? '未给'} · HTTP ${reply.timing.httpStatus ?? '?'}`,
      );
    }

    const code = stripCodeFence(reply.text);
    if (code.trim().length === 0) {
      // 走到这里说明有内容但全被推理占了，或者只剩空白。
      // 上面已经自动降档重试过一次 —— 这条日志因此也承担「两次尝试都记了账」的职责。
      output.appendLine(
        `[write] 空返回（已自动降档重试一次）· 正文 0 字 · 推理 ${reply.timing.reasoningChars} 字 · ` +
          `finish=${reply.timing.finishReason ?? '未给'} · HTTP ${reply.timing.httpStatus ?? '?'} · ` +
          `总 ${Math.round(reply.timing.totalMs)} ms · 末次 effort=${effort ?? '未发'} · max_tokens=${maxTokens}`,
      );
      if (reply.text.trim().length > 0) {
        output.appendLine(`[write] 原文前 200 字：${reply.text.slice(0, 200)}`);
      }
      const hint =
        reply.timing.finishReason === 'length'
          ? '两次都撞 token 上限，正文被推理占满。调小 tandem.provider.thinkingBudget（或换成 tandem.provider.fastModel 里推理更少的模型）再试'
          : reply.timing.reasoningChars > 0
            ? '两次都只输出了推理、没写正文。调小 tandem.provider.thinkingBudget，或在注释里把要求写得更具体'
            : '模型返回了空内容，而且连推理都没有 —— 更可能是链路/鉴权问题。输出面板的 Tandem Code 频道有原始数字';
      void vscode.window.showWarningMessage(`Tandem: 模型没有返回代码 —— ${hint}`);
      return undefined;
    }
    output.appendLine(
      `[write] ${progressTitle} → ${code.split('\n').length} 行 · 首字 ${Math.round(reply.timing.firstContentMs ?? reply.timing.totalMs)} ms · 总 ${Math.round(reply.timing.totalMs)} ms · 推理 ${reply.timing.reasoningChars} 字`,
    );
    return code;
  } catch (err) {
    const msg = describeFailure(err, timeoutMs);
    output.appendLine(`[write] 生成失败：${msg}`);
    void vscode.window.showErrorMessage(`Tandem 生成失败：${msg}`);
    return undefined;
  }
}

async function pickMarker(
  markers: readonly TandemMarker[],
  cursorLine: number,
): Promise<TandemMarker | undefined> {
  const exact = markers.find((m) => m.line === cursorLine);
  if (exact) return exact;
  if (markers.length === 1) return markers[0];

  const pick = await vscode.window.showQuickPick(
    markers.map((m) => ({
      label: `第 ${m.line + 1} 行`,
      description: m.instruction || '（未写要求）',
      marker: m,
    })),
    { title: 'Tandem: 选一个 @tandem 注释', placeHolder: '这个文件里有多个标记' },
  );
  return pick?.marker;
}

function signatureOf(doc: vscode.TextDocument, symbol: vscode.DocumentSymbol): string {
  const start = symbol.range.start.line;
  const limit = Math.min(start + 6, symbol.range.end.line);
  for (let i = start; i <= limit; i += 1) {
    const text = doc.lineAt(i).text;
    if (text.includes('{') || /\bfunction\b|\bdef\b|=>/.test(text) || text.trimEnd().endsWith(':')) {
      return doc.getText(new vscode.Range(start, 0, i, text.length));
    }
  }
  return doc.lineAt(start).text;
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

function relPathOf(uri: vscode.Uri): string | undefined {
  if (!vscode.workspace.getWorkspaceFolder(uri)) return undefined;
  return vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
}

/** 供 CodeLens 复用的轻量判断 */
export function hasMarkers(text: string): boolean {
  return findMarkers(text).length > 0;
}
