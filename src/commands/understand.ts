/**
 * 「理解」类命令注册（M3）
 *
 * 四个动作全是只读的：解释完代码原样在那里，没有任何编辑提案。
 */

import * as vscode from 'vscode';
import { explainDiagnostic, explainFile, explainSelection } from '../understand/explain';
import { MapPanel, pickEditor } from '../understand/map';

export function registerUnderstand(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): vscode.Disposable {
  return vscode.Disposable.from(
    vscode.commands.registerCommand('tandem.explainSelection', () => explainSelection(ctx, output)),
    vscode.commands.registerCommand('tandem.explainFile', () => explainFile(ctx, output)),
    vscode.commands.registerCommand('tandem.explainDiagnostic', () => explainDiagnostic(ctx, output)),
    vscode.commands.registerCommand('tandem.outline', () => {
      const editor = pickEditor();
      if (!editor) {
        void vscode.window.showInformationMessage('Tandem: 先打开一个文件');
        return;
      }
      MapPanel.show(editor.document, editor.selection.active.line);
    }),
  );
}
