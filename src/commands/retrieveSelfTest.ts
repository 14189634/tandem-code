/**
 * 「Tandem: 检索自检（v0.2）」命令
 *
 * 用户能点的自检入口：给一句话问题 → 模型带着 6 个只读工具自己查工作区 →
 * 最终答案进讲解面板，完整轨迹进「Tandem Code」输出通道。
 *
 * 全程只读：不改文件、不改 buffer、不产生编辑提案。
 */

import * as vscode from 'vscode';
import { runRetrieve } from '../retrieve/runner';
import { ExplainPanel } from '../ui/panel';

export async function runRetrieveSelfTest(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const input = await vscode.window.showInputBox({
    title: 'Tandem: 检索自检（v0.2）',
    prompt: '想问工作区的什么问题？比如：这个项目的配置是从哪里读的？',
    placeHolder: '这个项目的配置是从哪里读的？',
    ignoreFocusOut: true,
  });
  if (input === undefined) {
    output.appendLine('[retrieve] 已取消（未输入问题）');
    return;
  }

  const question = input.trim();
  if (question.length === 0) {
    void vscode.window.showInformationMessage('Tandem: 问题为空，已取消');
    return;
  }

  output.show(true);
  output.appendLine('');
  output.appendLine(`[retrieve] 问题：${question}`);

  const ac = new AbortController();
  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Tandem: 正在检索工作区…',
        cancellable: true,
      },
      (progress, token) => {
        token.onCancellationRequested(() => ac.abort());
        progress.report({ message: '模型可能在多轮查证，轨迹见输出面板' });
        return runRetrieve(ctx, { question, output, signal: ac.signal });
      },
    );

    const stopText = result.stop ? `预算耗尽（${result.stop}）` : '正常完成';
    const meta =
      `v0.2 检索 · ${result.rounds} 轮 · ${result.linesRead} 行 · ` +
      `${(result.elapsedMs / 1000).toFixed(1)} s · ${stopText}`;
    const answer = result.text.trim();

    ExplainPanel.show({
      title: '检索自检（v0.2）',
      markdown:
        answer.length > 0
          ? answer
          : '（模型没有给出正文回答；完整轨迹见输出面板「Tandem Code」）',
      meta,
    });

    output.appendLine('[retrieve] 自检结束 · 答案已在「Tandem」面板显示，完整轨迹在上方');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (ac.signal.aborted) {
      output.appendLine('[retrieve] 自检已取消（用户中止）');
      void vscode.window.showInformationMessage('Tandem: 检索自检已取消');
      return;
    }
    output.appendLine(`[retrieve] 自检失败：${msg}`);
    void vscode.window.showErrorMessage(`Tandem 检索自检失败：${msg}`);
  }
}
