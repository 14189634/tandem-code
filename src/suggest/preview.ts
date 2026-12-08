/**
 * 差异预览（M4）
 *
 * 用一个只读的虚拟文档承接"改完之后长什么样"，然后交给 VS Code 原生 diff 视图。
 * 好处：不需要自己画 diff，而且用户看到的和提交前会看到的完全一样。
 *
 * 这个 provider 只在内存里存字符串，不碰磁盘。
 */

import * as vscode from 'vscode';

export const PREVIEW_SCHEME = 'tandem-preview';

const store = new Map<string, string>();

export const previewProvider: vscode.TextDocumentContentProvider = {
  provideTextDocumentContent(uri: vscode.Uri): string {
    return store.get(uri.toString()) ?? '（预览已失效，请重新点一次方案）';
  },
};

export function previewUri(fileName: string, token: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: PREVIEW_SCHEME,
    path: `/${fileName}`,
    query: `v=${token}`,
  });
}

export function setPreviewContent(uri: vscode.Uri, content: string): void {
  store.set(uri.toString(), content);
}

export function clearPreviewContent(uri: vscode.Uri): void {
  store.delete(uri.toString());
}

/** 注册 provider，返回 Disposable */
export function registerPreviewProvider(): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, previewProvider);
}
