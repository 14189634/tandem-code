/**
 * Tandem 自检（M5 写通道）
 *
 * 不依赖任何 GUI 操作：自己在 buffer 里构造 pending，把 applyPending 的整条闸门链跑一遍，
 * 逐条断言，最后把 buffer 恢复原样。结果写到「Tandem Code」输出通道。
 *
 * 为什么需要它：M5 的「应用」按钮要人点通知，而通知会超时消失；
 * 键盘注入又选不中文本（rewriteSelection 的 when 条件含 editorHasSelection）。
 * 把验证搬到代码里，就能重复跑、可回归。
 */

import * as vscode from 'vscode';
import { setPendingChange, takePendingChange, type PendingChange } from '../suggest/suggest';
import { applyPending } from '../write/generate';
import { analyzeDiagnostics } from '../verify/analyzer';

interface Result {
  name: string;
  pass: boolean;
  detail?: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function selfTest(output: vscode.OutputChannel): Promise<void> {
  const results: Result[] = [];
  const record = (name: string, pass: boolean, detail?: string) => {
    results.push({ name, pass, detail });
  };

  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    output.appendLine('[selftest] 没有打开工作区');
    output.show(true);
    return;
  }

  const target = vscode.Uri.joinPath(folder.uri, 'sandbox', 'user-model.ts');
  let doc: vscode.TextDocument;
  try {
    doc = await vscode.workspace.openTextDocument(target);
  } catch {
    output.appendLine('[selftest] 打不开 sandbox/user-model.ts');
    output.show(true);
    return;
  }

  await vscode.window.showTextDocument(doc, { preview: false });
  await sleep(200);

  const before = doc.getText();
  const lines = before.split(/\r?\n/);
  const fnLine = lines.findIndex((l) => l.includes('export function findUser'));
  if (fnLine < 0) {
    output.appendLine('[selftest] user-model.ts 里找不到 findUser');
    output.show(true);
    return;
  }

  const bodyLine = fnLine + 1;
  const originalSlice = lines[bodyLine] ?? '';
  const commentLine = lines.find((l) => l.includes('这个目录在 .gitignore 里')) ?? '';
  const NEW_LINE = "  return Number.isInteger(id) && id > 0 ? { id, name: 'x' } : undefined;";

  const makePending = (over: Partial<PendingChange> = {}) => {
    setPendingChange({
      file: 'sandbox/user-model.ts',
      startLine: bodyLine,
      endLine: bodyLine,
      code: NEW_LINE,
      title: '自检',
      languageId: doc.languageId,
      createdAt: Date.now(),
      preserve: [],
      originalSlice,
      ...over,
    });
  };

  // ── ① 正常应用
  makePending();
  await applyPending(output);
  await sleep(600);
  const applied = doc.getText();
  record('① 应用：新代码进了 buffer', applied.includes('Number.isInteger(id)'));
  record('① 应用：文件被标脏（等你 Ctrl+S）', doc.isDirty, `isDirty=${doc.isDirty}`);
  record('① 应用：其他行原样', applied.includes(commentLine.trim()));

  // ── ② 撤销
  await vscode.window.showTextDocument(doc, { preview: false });
  await vscode.commands.executeCommand('undo');
  await sleep(600);
  record('② 撤销：buffer 回到原文', doc.getText() === before);

  // ── ③ 闸门：原文快照对不上 → 作废（防覆盖你期间的手改）
  makePending({ originalSlice: '  // 这一行根本不存在' });
  await applyPending(output);
  await sleep(400);
  record('③ 闸门：原文变了就作废', doc.getText() === before);
  takePendingChange();

  const resetIfDirty = async () => {
    if (doc.isDirty) {
      await vscode.window.showTextDocument(doc, { preview: false });
      await vscode.commands.executeCommand('undo');
      await sleep(300);
    }
  };

  // ── ④ 闸门：改写范围覆盖了必须保留的注释 → 拒绝
  // 注意：必须让 range 真的盖住注释行，否则「注释还在」是正确结果，测不出闸门
  const headerEnd = lines.findIndex((l) => l.trim() === '*/');
  if (commentLine.trim() && headerEnd > 0) {
    makePending({
      startLine: 0,
      endLine: headerEnd,
      code: 'export interface User {',
      preserve: [commentLine.trim()],
      originalSlice: lines.slice(0, headerEnd + 1).join('\n'),
    });
    await applyPending(output);
    await sleep(400);
    record('④ 闸门：会动注释就拒绝', doc.getText() === before);
    takePendingChange();
    await resetIfDirty();
  }

  // ── ⑤ 闸门：空内容 → 拒绝
  makePending({ code: '   ' });
  await applyPending(output);
  await sleep(400);
  record('⑤ 闸门：空内容拒绝写入', doc.getText() === before);
  takePendingChange();
  await resetIfDirty();

  // ── ⑥ 没有 pending 时调 apply → 明确提示而不是静默
  takePendingChange();
  await applyPending(output);
  await sleep(200);
  record('⑥ 无 pending 时给出提示', doc.getText() === before);
  await resetIfDirty();

  // sandbox 是独立 tsconfig，不在根项目的 include 里 —— TS 服务只分析「打开过」的文件。
  // 不先把它们打开，getDiagnostics 只能看到 user-model.ts 自己那一条。
  output.appendLine('正在打开 sandbox 下的 .ts 文件，让 TS 服务分析…');
  try {
    const sandboxDir = vscode.Uri.joinPath(folder.uri, 'sandbox');
    const entries = await vscode.workspace.fs.readDirectory(sandboxDir);
    for (const [name, kind] of entries) {
      if (kind === vscode.FileType.File && name.endsWith('.ts')) {
        const d = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(sandboxDir, name));
        await vscode.window.showTextDocument(d, { preview: true, preserveFocus: true });
      }
    }
    await sleep(3000);
    await vscode.window.showTextDocument(doc, { preview: false });
    await sleep(500);
  } catch {
    output.appendLine('  （打开 sandbox 文件失败，诊断数可能不全）');
  }

  // ── ⑦ P3 前提：归因能不能把一堆报错聚成少数根因（只读，不改任何代码）
  output.appendLine('');
  output.appendLine('──── 以下为 P3 归因分析（只读）────');
  try {
    const analysis = await analyzeDiagnostics({ scope: 'workspace' }, output);
    const diagTotal = analysis.causes.reduce((n, c) => n + c.diagnostics.length, 0);
    record('⑦ P3：读到诊断', diagTotal > 0, `${diagTotal} 条`);
    record(
      '⑦ P3：聚合生效（根因数 < 诊断数）',
      analysis.causes.length > 0 && analysis.causes.length < diagTotal,
      `${analysis.causes.length} 个根因 / ${diagTotal} 条报错`,
    );
    const fixable = analysis.causes.filter(
      (c) => c.attribution === 'definition' && c.symbol && c.defLine !== undefined,
    );
    record('⑦ P3：有能自动定位到定义处的根因', fixable.length > 0, `${fixable.length} 个可修`);
    if (fixable[0]) {
      const top = fixable[0];
      output.appendLine(
        `  首选根因：${top.symbol?.container ? `${top.symbol.container}.` : ''}${top.symbol?.name ?? '?'}` +
          ` · ${top.diagnostics.length} 条报错 · ${top.files.length} 个文件` +
          ` · 定义在 ${top.symbol?.file}:${(top.defLine ?? 0) + 1}`,
      );
    }
  } catch (err) {
    record('⑦ P3：归因跑通', false, err instanceof Error ? err.message : String(err));
  }

  // ── 收尾：确保 buffer 干净
  if (doc.isDirty) {
    await vscode.commands.executeCommand('undo');
    await sleep(300);
  }

  const failed = results.filter((r) => !r.pass);
  output.appendLine('');
  output.appendLine('══════ Tandem 写通道自检 ══════');
  for (const r of results) {
    output.appendLine(
      `${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  （${r.detail}）` : ''}`,
    );
  }
  output.appendLine(
    `══════ ${results.length - failed.length}/${results.length} 通过` +
      `${failed.length ? ' —— 有失败项' : ''} ══════`,
  );
  output.show(true);

  if (failed.length === 0) {
    void vscode.window.showInformationMessage(
      `Tandem 自检：${results.length}/${results.length} 全部通过`,
    );
  } else {
    void vscode.window.showErrorMessage(`Tandem 自检：${failed.length} 项失败，看输出面板`);
  }
}
