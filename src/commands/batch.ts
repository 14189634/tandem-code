/**
 * 「批量修复」与「快照恢复」命令注册（M6）
 *
 * batchFix 的入口可见性由 package.json 的 enablement 控制：
 * `config.tandem.p3.enabled` 为 false 时命令面板里根本不出现。
 * 命令内部还会再检查一次 —— 快捷键和程序化调用绕得过 enablement。
 */

import * as vscode from 'vscode';
import { batchFix, revertFromSnapshot } from '../write/batch';

export function registerBatch(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): vscode.Disposable {
  return vscode.Disposable.from(
    vscode.commands.registerCommand('tandem.batchFix', () => batchFix(ctx, output)),
    vscode.commands.registerCommand('tandem.revertSnapshot', () => revertFromSnapshot(output)),
  );
}
