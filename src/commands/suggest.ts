/**
 * 「方案建议」命令注册（M4）
 *
 * 面板里的「就按这个改」按钮通过 ExplainPanel.onAction 回到这里，
 * 由 useOption 决定下一步（M4 只做 diff 预览，不落盘）。
 */

import * as vscode from 'vscode';
import { registerPreviewProvider } from '../suggest/preview';
import { suggestOptions, useOption } from '../suggest/suggest';
import { ExplainPanel } from '../ui/panel';

export function registerSuggest(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): vscode.Disposable {
  ExplainPanel.onAction((id) => {
    if (id.startsWith('use-option-')) {
      const idx = Number(id.slice('use-option-'.length));
      if (Number.isInteger(idx) && idx >= 0) void useOption(ctx, output, idx);
    }
  });

  return vscode.Disposable.from(
    vscode.commands.registerCommand('tandem.suggestOptions', () => suggestOptions(ctx, output)),
    registerPreviewProvider(),
  );
}
