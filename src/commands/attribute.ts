/**
 * 「Tandem: 分析报错根因」命令（M2）
 *
 * 只读操作：不修改任何文件，不写 workspaceState。
 * 归因结果是即时的 —— 每次跑都重新算，不缓存，避免你修完代码看到旧结论。
 */

import * as vscode from 'vscode';
import { describeAttribution, describeSymbol } from '../verify/attribution';
import { analyzeDiagnostics } from '../verify/analyzer';

export function registerAttribute(
  _ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): vscode.Disposable {
  return vscode.commands.registerCommand('tandem.attributeDiagnostics', async () => {
    output.show(true);
    const cfg = vscode.workspace.getConfiguration('tandem.diagnostics');
    const scope = cfg.get<string>('scope') === 'all' ? 'all' : 'workspace';
    const raw = cfg.get<string>('minSeverity') ?? 'error';
    const minSeverity = raw === 'all' || raw === 'warning' ? raw : 'error';

    output.appendLine('');
    output.appendLine('================ 开始归因 ================');

    let result;
    try {
      result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'Tandem: 正在分析报错根因…' },
        () => analyzeDiagnostics({ scope, minSeverity }, output),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      output.appendLine(`归因失败：${msg}`);
      void vscode.window.showErrorMessage(`Tandem 归因失败：${msg}`);
      return;
    }

    if (result.totalDiagnostics === 0) {
      // 不能断言「没有报错」：也可能是压根没读到诊断（没打开文件夹、文件不属于工作区、
      // 语言服务没接管）。analyzeDiagnostics 已把自检步骤打在上面几行，这里只做中性收尾。
      output.appendLine('本次未读到诊断，未做归因。自检见上方。');
      void vscode.window.showInformationMessage('Tandem: 未读到诊断 —— 输出面板里有自检提示');
      return;
    }

    for (const line of describeAttribution(result)) output.appendLine(line);

    const top = result.causes[0];
    if (!top) return;

    // 单根因是最理想的情况：一句话说清，不用打开面板
    if (result.causes.length === 1) {
      const what = top.symbol ? describeSymbol(top.symbol) : `${top.files.length} 个文件里的同类报错`;
      void vscode.window.showInformationMessage(
        `Tandem: 全部 ${result.totalDiagnostics} 条报错来自同一个根因 —— ${what}`,
      );
      return;
    }

    const pick = await vscode.window.showInformationMessage(
      `Tandem: ${result.totalDiagnostics} 条报错归成 ${result.causes.length} 个根因，先修第 1 个`,
      '跳到第一处',
    );
    if (pick === '跳到第一处') {
      const first = top.diagnostics[0];
      if (!first) return;
      const uri = vscode.Uri.joinPath(
        vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(''),
        first.file,
      );
      try {
        const doc = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(doc);
        const pos = new vscode.Position(Math.max(0, first.line - 1), Math.max(0, first.column - 1));
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        output.appendLine(`跳转失败：${msg}`);
      }
    }
  });
}
