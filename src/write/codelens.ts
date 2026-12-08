/**
 * `@tandem` 标记的 CodeLens（M5）
 *
 * 在每一行 `@tandem` 注释上方挂一个可点的按钮。
 * 只在真的有标记的文件里返回内容，其余文件返回空数组（开销可忽略）。
 *
 * 这是「注释驱动」的入口：你在注释里写要求，这一行就是触发点。
 */

import * as vscode from 'vscode';
import { findMarkers } from './edit';

export class TandemCodeLensProvider implements vscode.CodeLensProvider {
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const text = document.getText();
    // 快速短路：绝大多数文件没有 @tandem
    if (!text.includes('@tandem')) return [];

    const markers = findMarkers(text);
    if (markers.length === 0) return [];

    return markers.map((m) => {
      const lineText = document.lineAt(Math.min(m.line, document.lineCount - 1)).text;
      const range = new vscode.Range(m.line, 0, m.line, lineText.length);
      const label = m.instruction ? `生成实现：${clip(m.instruction, 28)}` : '生成实现（注释里没写要求）';
      return new vscode.CodeLens(range, {
        title: `$(sparkle) ${label}`,
        command: 'tandem.implementMarker',
        arguments: [m.line],
        tooltip: 'Tandem 会按这行注释生成实现，先出 diff 给你确认',
      });
    });
  }
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
