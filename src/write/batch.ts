/**
 * P3 批量修复（M6）—— 最危险的一层
 *
 * 「批量」在这里的含义需要说清楚，否则很容易做成一个会毁掉项目的功能：
 *
 *   不是「一次改 11 处代码」，
 *   而是「改 1 处定义，让 11 条报错一起消失」。
 *
 * 前者是把 11 个不确定叠加成 11 次方；后者才是「改一处消一串」的正解，
 * 也正是 M2 归因存在的理由。所以本模块**只改根因符号的定义处**。
 *
 * 四道保险：
 *   ① 默认关闭（设置 tandem.p3.enabled），关闭时命令在面板里根本不出现
 *   ② 强制影响清单：动手前把「会被波及什么」摆在你面前，要你点确认
 *   ③ 强制快照：应用前把原文存到 .tandem/snapshots/，不依赖 git
 *   ④ 强制差分验收：应用后等诊断刷新，前后对比；有新增就提示恢复
 */

import * as vscode from 'vscode';
import { effortOf, MIN_TIMEOUT_MS, resolveProvider } from '../config';
import { chat, describeFailure } from '../llm/client';
import { nextEffort, retryBudget, shouldRetryLower, type Effort } from '../llm/retry';
import { rewriteSelectionPrompt } from '../understand/prompts';
import { buildSnapshot, diffSnapshots, type RawDiagnostic, type Severity } from '../verify/diagnostics';
import { analyzeDiagnostics, findInnermost } from '../verify/analyzer';
import type { RootCause } from '../verify/attribution';
import { stripCodeFence } from './edit';
import { createSnapshot, listSnapshots, readForSnapshot, restoreSnapshot } from './snapshot';

/** 批量修复的 max_tokens 基准（与 @tandem 同口径，预算吃光时按 retryBudget 翻倍） */
const BATCH_MAX_TOKENS = 32_768;
/** 应用后等多久让语言服务重新算诊断 */
const DIAGNOSTIC_SETTLE_MS = 1500;

export function p3Enabled(): boolean {
  return vscode.workspace.getConfiguration('tandem.p3').get<boolean>('enabled') ?? false;
}

// ---------------------------------------------------------------- 主流程

export async function batchFix(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  if (!p3Enabled()) {
    const pick = await vscode.window.showWarningMessage(
      'Tandem: 批量修复默认关闭。它会改你的代码，风险比单个改写大，所以要先显式打开。',
      '去设置里打开',
      '取消',
    );
    if (pick === '去设置里打开') {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'tandem.p3.enabled');
    }
    return;
  }

  const root = vscode.workspace.workspaceFolders?.[0]?.uri;
  if (!root) {
    void vscode.window.showInformationMessage('Tandem: 需要先打开一个工作区');
    return;
  }

  // ---- 归因 ----
  output.show(true);
  output.appendLine('');
  output.appendLine('================ 批量修复（P3）================');
  const scope =
    vscode.workspace.getConfiguration('tandem.diagnostics').get<string>('scope') === 'all'
      ? 'all'
      : 'workspace';

  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'Tandem: 正在归因…' },
    () => analyzeDiagnostics({ scope }, output),
  );

  const fixable = result.causes.filter((c) => c.attribution === 'definition' && c.symbol && c.defLine !== undefined);
  if (fixable.length === 0) {
    output.appendLine('没有可以定位到定义处的根因（都需要你先手动判断）');
    void vscode.window.showInformationMessage(
      'Tandem: 当前报错里没有能自动定位到定义处的根因，批量修复用不上',
    );
    return;
  }

  // ---- 选根因 ----
  const pick = await vscode.window.showQuickPick(
    fixable.map((c) => ({
      label: `$(${'symbol-interface'}) ${c.symbol?.container ? `${c.symbol.container}.` : ''}${c.symbol?.name ?? '?'}`,
      description: `${c.diagnostics.length} 条报错 · ${c.files.length} 个文件`,
      detail: c.symbol
        ? `${c.symbol.file}:${(c.defLine ?? 0) + 1} · ${(c.diagnostics[0]?.message ?? '').slice(0, 60)}`
        : '',
      cause: c,
    })),
    {
      title: 'Tandem: 选一个根因来修（改它的定义处）',
      placeHolder: '排在前面的能消掉最多报错',
    },
  );
  if (!pick) return;

  const cause = pick.cause;

  // ---- ② 影响清单 ----
  printImpactList(cause, output);
  const confirmed = await vscode.window.showWarningMessage(
    `要改 1 处定义，消掉 ${cause.diagnostics.length} 条报错，会影响 ${cause.inboundRefs ?? '?'} 处引用。` +
      '清单已打印到输出面板，确认继续？',
    { modal: true },
    '继续',
    '取消',
  );
  if (confirmed !== '继续') {
    output.appendLine('已取消');
    return;
  }

  // ---- 定位定义处 ----
  const target = await locateDefinition(cause, root);
  if (!target) {
    void vscode.window.showErrorMessage('Tandem: 定位不到定义处，可能文件已改');
    return;
  }

  const { doc, startLine, endLine, code } = target;

  // ---- 生成修复 ----
  const resolved = await resolveProvider(ctx);
  if (!resolved.ok) {
    void vscode.window.showWarningMessage(`Tandem: ${resolved.reason}`);
    return;
  }

  const spec = rewriteSelectionPrompt({
    file: cause.symbol?.file ?? '',
    languageId: doc.languageId,
    code,
    instruction: `修掉这个根因：${cause.diagnostics.length} 条报错都来自它。保持对外接口不变，只做必要的最小改动`,
    startLine: startLine + 1,
    endLine: endLine + 1,
  });

  let effort = effortOf(resolved.config.thinkingBudget);
  const timeoutMs = Math.max(resolved.config.timeoutMs, MIN_TIMEOUT_MS);
  let maxTokens = BATCH_MAX_TOKENS;

  const attempt = (effort: Effort | undefined, budget: number) =>
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Tandem: 正在生成修复…',
        cancellable: true,
      },
      async (_progress, token) => {
        const bridge = new AbortController();
        const sub = token.onCancellationRequested(() => bridge.abort());
        try {
          return await chat({
            baseUrl: resolved.config.baseUrl,
            apiKey: resolved.config.apiKey,
            sessionId: resolved.config.sessionId,
            // 与 @tandem / 选区改写保持一致：快模型 + 推理预算，不用 v4-pro。
            // v4-pro 在跨境链路上单次 2 分钟起，180 秒超时是常态。
            model: resolved.config.fastModel,
            messages: [
              { role: 'system', content: spec.system },
              { role: 'user', content: spec.user },
            ],
            // 与 @tandem 同口径：按模型真实 output 上限（384000）给 32768，不按印象压 8k
            maxTokens: budget,
            temperature: 0.2,
            timeoutMs,
            extraBody: effort ? { reasoning_effort: effort } : undefined,
            signal: bridge.signal,
          });
        } finally {
          sub.dispose();
        }
      },
    );

  let newCode: string;
  try {
    let reply = await attempt(effort, maxTokens);

    // 推理把预算吃光 → 自动降档重试一次（原来只弹「调小 thinkingBudget」，
    // 用户得自己再跑一遍整条归因流程）。
    const signals = {
      textLen: reply.text.trim().length,
      reasoningChars: reply.timing.reasoningChars,
      finishReason: reply.timing.finishReason,
      attempt: 1,
    };
    if (shouldRetryLower(signals)) {
      const lowered = nextEffort(effort);
      const widened = retryBudget(maxTokens);
      output.appendLine(
        `推理把预算吃光（正文 0 字 · 推理 ${reply.timing.reasoningChars} 字 · ` +
          `finish=${reply.timing.finishReason ?? '未给'}）—— ` +
          `降档重试：effort ${effort ?? '未发'} → ${lowered ?? '未发'}，max_tokens ${maxTokens} → ${widened}`,
      );
      effort = lowered;
      maxTokens = widened;
      reply = await attempt(effort, maxTokens);
      output.appendLine(
        `重试结果 · 正文 ${reply.text.trim().length} 字 · 推理 ${reply.timing.reasoningChars} 字 · ` +
          `finish=${reply.timing.finishReason ?? '未给'} · HTTP ${reply.timing.httpStatus ?? '?'}`,
      );
    }

    newCode = stripCodeFence(reply.text);
  } catch (err) {
    const msg = describeFailure(err, timeoutMs);
    output.appendLine(`生成失败：${msg}`);
    void vscode.window.showErrorMessage(`Tandem 生成失败：${msg}`);
    return;
  }

  if (newCode.trim().length === 0) {
    output.appendLine(
      `空返回（已自动降档重试一次）· 末次 effort=${effort ?? '未发'} · max_tokens=${maxTokens}`,
    );
    void vscode.window.showWarningMessage(
      'Tandem: 模型没有返回代码 —— 两次都被推理占满预算。调小 tandem.provider.thinkingBudget，' +
        '或把 tandem.provider.fastModel 换成推理更少的模型',
    );
    return;
  }
  if (/^\/\/\s*做不到[:：]/.test(newCode)) {
    void vscode.window.showWarningMessage(`Tandem: ${newCode.replace(/^\/\/\s*做不到[:：]\s*/, '做不到：')}`);
    return;
  }

  // ---- ③ 快照 ----
  const relFile = cause.symbol?.file ?? '';
  const read = await readForSnapshot(root.fsPath, [relFile]);
  let snapshotDir: string | undefined;
  if (read.files.length > 0) {
    try {
      snapshotDir = await createSnapshot(
        root.fsPath,
        `P3 修复前 · ${cause.symbol ? `${cause.symbol.name}` : 'unknown'}`,
        read.files,
        read.skipped,
      );
      output.appendLine(`快照：${snapshotDir}`);
    } catch (err) {
      output.appendLine(`快照失败：${err instanceof Error ? err.message : String(err)}`);
      const go = await vscode.window.showWarningMessage(
        'Tandem: 快照写不进去，没有安全网。还要继续吗？',
        { modal: true },
        '继续',
        '取消',
      );
      if (go !== '继续') return;
    }
  }

  // ---- 应用前先记诊断 ----
  const before = buildSnapshot(collectDiagnostics(scope), Date.now());

  // ---- 应用 ----
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    doc.uri,
    new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length),
    newCode,
  );
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    void vscode.window.showErrorMessage('Tandem: 应用失败');
    return;
  }
  output.appendLine(`已改 ${relFile}:${startLine + 1}–${endLine + 1}（${newCode.split('\n').length} 行）`);

  // ---- ④ 差分验收 ----
  await sleep(DIAGNOSTIC_SETTLE_MS);
  const after = buildSnapshot(collectDiagnostics(scope), Date.now());
  const diff = diffSnapshots(before, after);

  output.appendLine('');
  output.appendLine('— 差分验收 —');
  output.appendLine(`修前 ${before.errorCount} 错误 · 修后 ${after.errorCount} 错误`);
  output.appendLine(`修掉 ${diff.fixedCount} · 新增 ${diff.addedCount} · 遗留 ${diff.persistedCount}`);

  if (diff.addedCount > 0) {
    output.appendLine('⚠ 出现了新增报错，这次修改引入了新问题');
    const pick2 = await vscode.window.showWarningMessage(
      `新增了 ${diff.addedCount} 条报错。要恢复到修改前吗？`,
      { modal: true },
      '恢复快照',
      '先看看',
    );
    if (pick2 === '恢复快照' && snapshotDir) {
      await restoreLatest(root.fsPath, output);
    }
    return;
  }

  if (diff.fixedCount === 0) {
    void vscode.window.showInformationMessage(
      'Tandem: 改动已应用，但报错数没变——可能语言服务还没刷新，稍等再跑一次「查看报错变化」',
    );
    return;
  }

  void vscode.window.showInformationMessage(
    `Tandem: 修掉 ${diff.fixedCount} 条报错，新增 0。Ctrl+Z 可撤回这次修改`,
  );
}

// ---------------------------------------------------------------- 恢复

export async function revertFromSnapshot(
  output: vscode.OutputChannel,
): Promise<void> {
  const root = vscode.workspace.workspaceFolders?.[0];
  if (!root) {
    void vscode.window.showInformationMessage('Tandem: 需要先打开一个工作区');
    return;
  }
  await restoreLatest(root.uri.fsPath, output);
}

async function restoreLatest(rootPath: string, output: vscode.OutputChannel): Promise<void> {
  const snapshots = await listSnapshots(rootPath);
  if (snapshots.length === 0) {
    void vscode.window.showInformationMessage('Tandem: 没有可用的快照');
    return;
  }

  const pick = await vscode.window.showQuickPick(
    snapshots.slice(0, 20).map((s) => ({
      label: s.name,
      description: `${s.manifest.files.length} 个文件`,
      detail: s.manifest.label,
      entry: s,
    })),
    { title: 'Tandem: 选一个快照恢复（会覆盖当前文件内容）' },
  );
  if (!pick) return;

  const confirm = await vscode.window.showWarningMessage(
    `恢复 ${pick.entry.manifest.files.length} 个文件到 ${pick.label} 的状态？当前未保存的修改会丢失。`,
    { modal: true },
    '恢复',
    '取消',
  );
  if (confirm !== '恢复') return;

  const result = await restoreSnapshot(rootPath, pick.entry);
  output.appendLine(`[snapshot] 恢复 ${result.restored.length} 个文件`);
  for (const f of result.failed) output.appendLine(`[snapshot] 失败 ${f.path}：${f.reason}`);

  void vscode.window.showInformationMessage(
    `Tandem: 已恢复 ${result.restored.length} 个文件${result.failed.length > 0 ? `，${result.failed.length} 个失败` : ''}`,
  );
}

// ---------------------------------------------------------------- 内部

function printImpactList(cause: RootCause, output: vscode.OutputChannel): void {
  const sym = cause.symbol;
  output.appendLine('');
  output.appendLine('— 影响清单 —');
  output.appendLine(
    `根因        ${sym ? `${sym.container ? `${sym.container}.` : ''}${sym.name}（${sym.file}:${(cause.defLine ?? 0) + 1}）` : '未知'}`,
  );
  output.appendLine(`关联报错    ${cause.diagnostics.length} 条`);
  output.appendLine(`涉及文件    ${cause.files.join(', ')}`);
  output.appendLine(
    `引用波及    ${cause.inboundRefs ?? '未查到'} 处 · ${cause.inboundFiles ?? 0} 个文件`,
  );
  output.appendLine('要改的位置  只有这个符号的定义处，**不会**去改那 ' + String(cause.diagnostics.length) + ' 处调用');
  output.appendLine('');
  output.appendLine('被波及的报错：');
  for (const d of cause.diagnostics.slice(0, 20)) {
    output.appendLine(`  ${d.file}:${d.line}  ${d.message.slice(0, 80)}`);
  }
  if (cause.diagnostics.length > 20) {
    output.appendLine(`  … 还有 ${cause.diagnostics.length - 20} 条`);
  }
}

interface LocatedTarget {
  doc: vscode.TextDocument;
  startLine: number;
  endLine: number;
  code: string;
}

async function locateDefinition(cause: RootCause, root: vscode.Uri): Promise<LocatedTarget | undefined> {
  if (!cause.symbol || cause.defLine === undefined) return undefined;
  try {
    const uri = vscode.Uri.joinPath(root, cause.symbol.file);
    const doc = await vscode.workspace.openTextDocument(uri);
    const symbols = await symbolsOf(uri);
    const located = findInnermost(symbols, new vscode.Position(cause.defLine, 0));
    if (!located) return undefined;
    return {
      doc,
      startLine: located.symbol.range.start.line,
      endLine: located.symbol.range.end.line,
      code: doc.getText(located.symbol.range),
    };
  } catch {
    return undefined;
  }
}

function collectDiagnostics(scope: 'workspace' | 'all'): RawDiagnostic[] {
  const out: RawDiagnostic[] = [];
  for (const [uri, diags] of vscode.languages.getDiagnostics()) {
    if (diags.length === 0) continue;
    if (scope !== 'all' && !vscode.workspace.getWorkspaceFolder(uri)) continue;
    const file = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
    for (const d of diags) {
      out.push({
        file,
        code: d.code,
        message: d.message,
        severity: mapSeverity(d.severity),
      });
    }
  }
  return out;
}

function mapSeverity(s: vscode.DiagnosticSeverity): Severity {
  switch (s) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    default:
      return 'hint';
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
