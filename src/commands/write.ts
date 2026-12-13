/**
 * 「写」类命令注册（M5）
 *
 * 三个入口 + 一个 CodeLens provider。
 * 注意：所有命令都只**生成并预览**，落盘必须再走 applyPending 且由用户点确认。
 */

import * as vscode from 'vscode';
import { TandemCodeLensProvider } from '../write/codelens';
import { applyPending, generateFromMarker, rewriteSelection } from '../write/generate';
import { selfTest } from './selftest';

export function registerWrite(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): vscode.Disposable {
  const provider = new TandemCodeLensProvider();

  return vscode.Disposable.from(
    vscode.commands.registerCommand('tandem.implementMarker', (line?: unknown) =>
      generateFromMarker(ctx, output, typeof line === 'number' ? line : undefined),
    ),
    vscode.commands.registerCommand('tandem.rewriteSelection', () => rewriteSelection(ctx, output)),
    vscode.commands.registerCommand('tandem.applyPending', () => applyPending(output)),
    vscode.commands.registerCommand('tandem.selfTest', () => selfTest(output)),
    // 文档变化时 VS Code 会自己重新调用 provideCodeLenses，不需要额外监听
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, provider),
  );
}
