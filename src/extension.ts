import * as vscode from 'vscode';
import { clearApiKey, promptAndStoreApiKey } from './config';
import { registerDiagnostics } from './commands/diagnostics';
import { registerAttribute } from './commands/attribute';
import { registerDiagnosticsWatcher } from './verify/watcher';

const OUTPUT_NAME = 'Tandem Code';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel(OUTPUT_NAME);
  context.subscriptions.push(output);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.text = '$(eye) Tandem';
  status.tooltip = '共驾 Tandem Code · 点击运行诊断';
  status.command = 'tandem.diagnostics';
  status.show();
  context.subscriptions.push(status);

  context.subscriptions.push(
    vscode.commands.registerCommand('tandem.setApiKey', () => promptAndStoreApiKey(context, output)),
    vscode.commands.registerCommand('tandem.clearApiKey', () => clearApiKey(context, output)),
    registerDiagnostics(context, output, status),
    registerDiagnosticsWatcher(context, output),
    registerAttribute(context, output),
  );

  output.appendLine(`[activate] Tandem Code 已激活 · VS Code ${vscode.version} · Node ${process.versions.node}`);
}

export function deactivate(): void {
  // 无需要清理的资源：所有 Disposable 已由 context.subscriptions 统一释放
}
