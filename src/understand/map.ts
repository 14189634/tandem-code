/**
 * 结构地图面板（M3）
 *
 * 一屏看完一个文件的结构：所有符号按层级平铺，带行号和中文类型。
 * 光标在哪，哪一行就高亮 —— 不用滚动代码就能知道自己在文件的什么位置。
 *
 * 只读。点一下跳转，不改任何东西。
 */

import * as vscode from 'vscode';
import { activeIndex, flatten, kindLabel, summarizeByKind, type FlatSymbol, type SymbolNode } from './outline';

const REFRESH_DEBOUNCE_MS = 400;

export class MapPanel {
  private static instance: MapPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private flat: FlatSymbol[] = [];
  private docUri: string | undefined;
  private docLabel = '';
  private timer: NodeJS.Timeout | undefined;

  private constructor(panel: vscode.WebviewPanel) {
    this.panel = panel;

    panel.webview.onDidReceiveMessage(
      (msg: unknown) => {
        if (typeof msg !== 'object' || msg === null) return;
        const m = msg as Record<string, unknown>;
        if (m.type === 'reveal' && typeof m.line === 'number') {
          void this.revealLine(m.line);
        }
      },
      undefined,
      this.disposables,
    );

    // 光标跟着动
    vscode.window.onDidChangeTextEditorSelection(
      (e) => {
        if (e.textEditor.document.uri.toString() !== this.docUri) return;
        const idx = activeIndex(this.flat, e.selections[0]?.active.line ?? 0);
        void this.panel.webview.postMessage({ type: 'active', index: idx });
      },
      undefined,
      this.disposables,
    );

    // 文件改了，结构可能变
    vscode.workspace.onDidChangeTextDocument(
      (e) => {
        if (e.document.uri.toString() !== this.docUri) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void this.rebuild();
        }, REFRESH_DEBOUNCE_MS);
      },
      undefined,
      this.disposables,
    );

    panel.onDidDispose(
      () => {
        MapPanel.instance = undefined;
        if (this.timer) clearTimeout(this.timer);
        for (const d of this.disposables) d.dispose();
        this.disposables.length = 0;
      },
      undefined,
      this.disposables,
    );
  }

  /** 打开或刷新结构地图，定位到光标所在符号 */
  static show(doc: vscode.TextDocument, cursorLine: number): void {
    if (!MapPanel.instance) {
      const panel = vscode.window.createWebviewPanel(
        'tandem.outline',
        'Tandem 结构地图',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
      );
      MapPanel.instance = new MapPanel(panel);
    }
    const self = MapPanel.instance;
    self.docUri = doc.uri.toString();
    self.docLabel = vscode.workspace.asRelativePath(doc.uri, false).replace(/\\/g, '/');
    void self.load(doc, cursorLine, true);
  }

  static disposeIfOpen(): void {
    MapPanel.instance?.panel.dispose();
  }

  // ---------------------------------------------------------------- 内部

  private async rebuild(): Promise<void> {
    if (!this.docUri) return;
    const editor = vscode.window.visibleTextEditors.find(
      (e) => e.document.uri.toString() === this.docUri,
    );
    if (!editor) return;
    await this.load(editor.document, editor.selection.active.line, false);
  }

  private async load(doc: vscode.TextDocument, cursorLine: number, initial: boolean): Promise<void> {
    const raw = await this.symbolsOf(doc.uri);
    this.flat = flatten(raw);
    const summary = summarizeByKind(this.flat);
    const idx = activeIndex(this.flat, cursorLine);

    this.panel.title = `结构 · ${this.docLabel}`;
    this.panel.webview.html = this.render(summary, idx);
    if (initial) this.panel.reveal(undefined, true);
  }

  private async symbolsOf(uri: vscode.Uri): Promise<SymbolNode[]> {
    try {
      const result = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
        'vscode.executeDocumentSymbolProvider',
        uri,
      );
      if (!Array.isArray(result)) return [];
      return result.filter((s) => s !== undefined && s !== null).map(toNode);
    } catch {
      return [];
    }
  }

  private async revealLine(line1Based: number): Promise<void> {
    if (!this.docUri) return;
    const uri = vscode.Uri.parse(this.docUri);
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });
      const pos = new vscode.Position(Math.max(0, line1Based - 1), 0);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    } catch {
      void vscode.window.showWarningMessage('Tandem: 跳转失败，文件可能已被移动或删除');
    }
  }

  private render(summary: string, activeIdx: number): string {
    const nonce = makeNonce();
    const rows = this.flat
      .map((s, i) => {
        const cls = i === activeIdx ? 'sym active' : 'sym';
        const indent = 8 + s.depth * 14;
        return `<div class="${cls}" data-line="${s.line}" style="padding-left:${indent}px">
  <span class="ln">${s.line}</span>
  <span class="nm">${escapeHtml(s.name)}</span>
  <span class="kd">${escapeHtml(s.kind)}</span>
  <span class="sp">${s.span}</span>
</div>`;
      })
      .join('\n');

    const empty =
      this.flat.length === 0
        ? '<p class="empty">这个文件没有可识别的符号（语言服务可能还没就绪，或者文件不是代码）</p>'
        : '';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  body {
    margin: 0; padding: 0;
    font-family: var(--vscode-editor-font-family);
    font-size: 12.5px;
    color: var(--vscode-editor-foreground);
    background: var(--vscode-editor-background);
  }
  .head {
    position: sticky; top: 0; z-index: 2;
    padding: 7px 12px;
    background: var(--vscode-editor-background);
    border-bottom: 1px solid var(--vscode-panel-border);
    font-size: 11.5px; opacity: 0.75;
  }
  .list { padding: 4px 0 40px; }
  .sym {
    display: flex; align-items: baseline; gap: 8px;
    padding: 2px 12px 2px 0;
    cursor: pointer;
    white-space: nowrap;
    line-height: 1.45;
  }
  .sym:hover { background: var(--vscode-list-hoverBackground); }
  .sym.active {
    background: var(--vscode-list-activeSelectionBackground);
    color: var(--vscode-list-activeSelectionForeground);
  }
  .ln {
    flex: 0 0 auto; width: 34px; text-align: right;
    opacity: 0.45; font-variant-numeric: tabular-nums;
  }
  .nm { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; }
  .kd { flex: 0 0 auto; opacity: 0.5; font-size: 11px; }
  .sp {
    flex: 0 0 auto; margin-left: auto;
    opacity: 0.32; font-size: 11px; font-variant-numeric: tabular-nums;
  }
  .empty { padding: 16px; opacity: 0.6; }
</style>
</head>
<body>
<div class="head">${escapeHtml(this.docLabel)} · ${escapeHtml(summary)} · 共 ${this.flat.length} 项</div>
<div class="list">
${rows}
${empty}
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const rows = Array.from(document.querySelectorAll('.sym'));

  function setActive(index) {
    rows.forEach((el, i) => el.classList.toggle('active', i === index));
    const el = rows[index];
    if (el && !isVisible(el)) el.scrollIntoView({ block: 'nearest' });
  }
  function isVisible(el) {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  }

  document.querySelector('.list').addEventListener('click', (e) => {
    const el = e.target.closest('.sym');
    if (!el) return;
    vscode.postMessage({ type: 'reveal', line: Number(el.dataset.line) });
  });

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg && msg.type === 'active') setActive(msg.index);
  });

  const initial = rows.findIndex((el) => el.classList.contains('active'));
  if (initial >= 0) rows[initial].scrollIntoView({ block: 'center' });
</script>
</body>
</html>`;
  }
}

function toNode(sym: vscode.DocumentSymbol): SymbolNode {
  return {
    name: sym.name,
    kind: sym.kind,
    line: sym.range.start.line,
    endLine: sym.range.end.line,
    children: sym.children.filter((c) => c !== undefined && c !== null).map(toNode),
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i += 1) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

/** 供命令层复用：当前可见编辑器里最合适的那一个 */
export function pickEditor(): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;
  if (active) return active;
  return vscode.window.visibleTextEditors[0];
}

export { kindLabel };
