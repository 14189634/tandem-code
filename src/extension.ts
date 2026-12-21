import * as vscode from 'vscode';
import { clearApiKey, promptAndStoreApiKey } from './config';
import { registerDiagnostics } from './commands/diagnostics';
import { registerAttribute } from './commands/attribute';
import { registerUnderstand } from './commands/understand';
import { registerSuggest } from './commands/suggest';
import { registerWrite } from './commands/write';
import { registerBatch } from './commands/batch';
import { runRetrieveSelfTest } from './commands/retrieveSelfTest';
import { registerDiagnosticsWatcher } from './verify/watcher';
import { ExplainPanel } from './ui/panel';
import { MapPanel } from './understand/map';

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
    registerUnderstand(context, output),
    registerSuggest(context, output),
    registerWrite(context, output),
    registerBatch(context, output),
    vscode.commands.registerCommand('tandem.retrieveSelfTest', () =>
      runRetrieveSelfTest(context, output),
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('tandem.provider')) {
        output.appendLine('[config] tandem.provider 设置已变更，下一次请求生效');
      }
    }),
  );

  output.appendLine(`[activate] Tandem Code 已激活 · VS Code ${vscode.version} · Node ${process.versions.node}`);
}

export function deactivate(): void {
  // 面板持有 webview 与监听器，扩展停用时要主动关掉，否则会留下悬挂的 webview
  ExplainPanel.onAction(undefined);
  ExplainPanel.disposeIfOpen();
  MapPanel.disposeIfOpen();
}
