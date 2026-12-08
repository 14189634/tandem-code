/**
 * 讲解面板（M3 起，M4/M5 复用）
 *
 * 一个复用的 Webview 面板，用来显示模型输出、结构说明、方案卡片。
 *
 * 三个设计点：
 * 1. **追加而不是替换**：连续问几个问题应该攒在同一个面板里，而不是互相冲掉。
 * 2. **内容先转义再渲染**：见 markdown.ts。模型的输出当数据，不当 HTML。
 * 3. **动作通过 postMessage 回传**：面板里的按钮不直接改代码，
 *    只把"用户点了哪个方案"告诉扩展侧，由扩展侧决定下一步。
 */

import * as vscode from 'vscode';
import { escapeHtml, renderMarkdown } from './markdown';

export interface PanelAction {
  /** 回传的标识，如 use-option-0 */
  id: string;
  label: string;
  /** 次要样式（描边按钮） */
  secondary?: boolean;
}

/** 方案卡片。字段刻意和 suggest/options.ts 的 SuggestOption 对齐 */
export interface PanelOption {
  title: string;
  summary: string;
  cost: string;
  risk: string;
  code: string;
  language?: string;
  /** 推荐方案会加个角标 */
  recommended?: boolean;
}

export interface PanelSection {
  title: string;
  markdown: string;
  /** 元信息：模型名、耗时、字数 */
  meta?: string;
  /** 结构化方案卡片；有它就优先于 markdown 渲染 */
  options?: PanelOption[];
  /** 卡片下方或正文下方的按钮 */
  actions?: PanelAction[];
}

export interface ShowOptions {
  /** true = 清掉之前的内容，只留这一节 */
  replace?: boolean;
}

type ActionHandler = (actionId: string) => void;

export class ExplainPanel {
  private static instance: ExplainPanel | undefined;
  private static handler: ActionHandler | undefined;

  /** 注册全局动作回调（M4/M5 用）。同一时刻只有一个处理者 */
  static onAction(handler: ActionHandler | undefined): void {
    ExplainPanel.handler = handler;
  }

  private readonly panel: vscode.WebviewPanel;
  private sections: PanelSection[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  private constructor(panel: vscode.WebviewPanel) {
    this.panel = panel;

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
        'Tandem',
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

    if (m.type === 'action' && typeof m.id === 'string') {
      ExplainPanel.handler?.(m.id);
      return;
    }

    if (m.type === 'reveal') {
      const file = typeof m.file === 'string' ? m.file : undefined;
      const line = typeof m.line === 'number' ? m.line : undefined;
      if (!file || !line) return;
      await this.revealInEditor(file, line);
    }
  }

  private async revealInEditor(file: string, line: number): Promise<void> {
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

  .opt {
    border: 1px solid var(--vscode-panel-border);
    border-radius: 6px;
    padding: 12px 14px;
    margin: 12px 0;
  }
  .opt-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 6px; }
  .opt-title { font-weight: 600; font-size: 1.02em; }
  .badge {
    font-size: 0.75em; padding: 1px 6px; border-radius: 9px;
    background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
  }
  .opt-summary { margin: 4px 0 8px; }
  .opt-facts { font-size: 0.88em; opacity: 0.8; margin: 0 0 8px; }
  .opt-facts div { margin: 2px 0; }
  .fact-k { opacity: 0.7; }
  details { margin: 8px 0; }
  summary { cursor: pointer; opacity: 0.75; font-size: 0.9em; user-select: none; }
  summary:hover { opacity: 1; }

  button {
    font-family: var(--vscode-font-family);
    font-size: 0.92em;
    padding: 4px 12px;
    border: none; border-radius: 4px;
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    cursor: pointer;
    margin-right: 8px;
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .actions { margin-top: 10px; }
</style>
</head>
<body>
${body}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  document.addEventListener('click', (e) => {
    const act = e.target.closest('[data-action]');
    if (act) {
      e.preventDefault();
      vscode.postMessage({ type: 'action', id: act.getAttribute('data-action') });
      return;
    }
    const jump = e.target.closest('[data-file][data-line]');
    if (jump) {
      e.preventDefault();
      vscode.postMessage({
        type: 'reveal',
        file: jump.getAttribute('data-file'),
        line: Number(jump.getAttribute('data-line')),
      });
    }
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
  const body = section.options ? renderOptions(section.options) : renderMarkdown(section.markdown);
  const actions = section.actions?.length ? renderActions(section.actions) : '';
  return `<section>
  <div class="section-title">${title}</div>
  ${meta}
  <div class="body">${body}</div>
  ${actions}
</section>`;
}

function renderOptions(options: readonly PanelOption[]): string {
  return options
    .map((o, i) => {
      const badge = o.recommended ? '<span class="badge">推荐</span>' : '';
      const lang = o.language ? ` data-lang="${escapeHtml(o.language)}"` : '';
      const codeBlock = o.code
        ? `<details><summary>展开代码（${o.code.split('\n').length} 行）</summary><pre${lang}><code>${escapeHtml(o.code)}</code></pre></details>`
        : '';
      return `<div class="opt">
  <div class="opt-head"><span class="opt-title">${escapeHtml(o.title)}</span>${badge}</div>
  <div class="opt-summary">${escapeHtml(o.summary)}</div>
  <div class="opt-facts">
    <div><span class="fact-k">代价</span> ${escapeHtml(o.cost || '未说明')}</div>
    <div><span class="fact-k">风险</span> ${escapeHtml(o.risk || '未说明')}</div>
  </div>
  ${codeBlock}
  <div class="actions">
    <button data-action="use-option-${i}">就按这个改</button>
  </div>
</div>`;
    })
    .join('\n');
}

function renderActions(actions: readonly PanelAction[]): string {
  const buttons = actions
    .map(
      (a) =>
        `<button class="${a.secondary ? 'secondary' : ''}" data-action="${escapeHtml(a.id)}">${escapeHtml(a.label)}</button>`,
    )
    .join('');
  return `<div class="actions">${buttons}</div>`;
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i += 1) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
