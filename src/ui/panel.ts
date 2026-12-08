/**
 * 讲解面板（M3）
 *
 * 一个复用的 Webview 面板，用来显示模型输出和结构地图。
 * M4 的方案建议、M5 的改写预览都会复用这个面板。
 *
 * 两个设计点：
 * 1. **追加而不是替换**：连续问几个问题应该攒在同一个面板里，而不是互相冲掉。
 *    （可以显式传 replace: true 强制替换）
 * 2. **内容先转义再渲染**：见 markdown.ts。模型的输出当数据，不当 HTML。
 */

import * as vscode from 'vscode';
import { escapeHtml, renderMarkdown } from './markdown';

export interface PanelSection {
  title: string;
  markdown: string;
  /** 元信息：模型名、耗时、字数 */
  meta?: string;
}

export interface ShowOptions {
  /** true = 清掉之前的内容，只留这一节 */
  replace?: boolean;
}

export class ExplainPanel {
  private static instance: ExplainPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private sections: PanelSection[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  private constructor(panel: vscode.WebviewPanel) {
    this.panel = panel;
    panel.iconPath = undefined;

    panel.webview.onDidReceiveMessage(
      (msg: unknown) => {
        void this.handleMessage(msg);
      },
      undefined,
      this.disposables,
    );

    panel.onDidDispose(
      () => {
        ExplainPanel.instance = undefined;
        for (const d of this.disposables) d.dispose();
        this.disposables.length = 0;
      },
      undefined,
      this.disposables,
    );
  }

  static show(section: PanelSection, options: ShowOptions = {}): void {
    if (!ExplainPanel.instance) {
      const panel = vscode.window.createWebviewPanel(
        'tandem.explain',
        'Tandem 讲解',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
      );
      ExplainPanel.instance = new ExplainPanel(panel);
    }
    const self = ExplainPanel.instance;
    if (options.replace) self.sections = [];
    self.sections.push(section);
    self.panel.webview.html = self.render();
    self.panel.reveal(undefined, true);
  }

  static disposeIfOpen(): void {
    ExplainPanel.instance?.panel.dispose();
  }

  // ---------------------------------------------------------------- 内部

  private async handleMessage(msg: unknown): Promise<void> {
    if (typeof msg !== 'object' || msg === null) return;
    const m = msg as Record<string, unknown>;
    if (m.type !== 'reveal') return;

    const file = typeof m.file === 'string' ? m.file : undefined;
    const line = typeof m.line === 'number' ? m.line : undefined;
    if (!file || !line) return;

    const root = vscode.workspace.workspaceFolders?.[0];
    if (!root) return;

    try {
      const uri = vscode.Uri.joinPath(root.uri, file);
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc, { preview: false });
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    } catch {
      void vscode.window.showWarningMessage(`Tandem: 打不开 ${file}`);
    }
  }

  private render(): string {
    const nonce = makeNonce();
    const body = this.sections.map((s) => renderSection(s)).join('\n');
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  body {
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-editor-foreground);
    background: var(--vscode-editor-background);
    padding: 12px 20px 60px;
    line-height: 1.65;
    max-width: 900px;
  }
  section { border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 18px; margin-bottom: 18px; }
  section:last-child { border-bottom: none; }
  .section-title {
    font-size: 1.05em; font-weight: 600; margin: 0 0 4px;
    color: var(--vscode-textLink-foreground);
  }
  .meta { font-size: 0.82em; opacity: 0.62; margin-bottom: 10px; font-variant-numeric: tabular-nums; }
  h1,h2,h3,h4 { font-size: 1em; font-weight: 600; margin: 14px 0 6px; }
  h1 { font-size: 1.1em; }
  h2 { font-size: 1.05em; }
  p { margin: 6px 0; }
  ul { margin: 6px 0; padding-left: 22px; }
  li { margin: 3px 0; }
  p.li { padding-left: 6px; }
  code {
    font-family: var(--vscode-editor-font-family);
    background: var(--vscode-textCodeBlock-background);
    padding: 1px 4px; border-radius: 3px; font-size: 0.92em;
  }
  pre {
    background: var(--vscode-textCodeBlock-background);
    padding: 10px 12px; border-radius: 4px; overflow-x: auto; margin: 10px 0;
  }
  pre code { background: none; padding: 0; font-size: 0.9em; line-height: 1.5; }
  strong { font-weight: 600; }
  .muted { opacity: 0.6; }
  .jump { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: underline; }
  .jump:hover { color: var(--vscode-textLink-activeForeground); }
</style>
</head>
<body>
${body}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-file][data-line]');
    if (!el) return;
    e.preventDefault();
    vscode.postMessage({
      type: 'reveal',
      file: el.getAttribute('data-file'),
      line: Number(el.getAttribute('data-line')),
    });
  });
  window.scrollTo(0, document.body.scrollHeight);
</script>
</body>
</html>`;
  }
}

function renderSection(section: PanelSection): string {
  const title = escapeHtml(section.title);
  const meta = section.meta ? `<div class="meta">${escapeHtml(section.meta)}</div>` : '';
  return `<section>
  <div class="section-title">${title}</div>
  ${meta}
  <div class="body">${renderMarkdown(section.markdown)}</div>
</section>`;
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i += 1) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
