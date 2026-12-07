/**
 * 报错差分的 VS Code 集成层（M1）
 *
 * 职责边界：
 *  - 采集 vscode.languages.getDiagnostics()
 *  - 800ms 防抖（打字时诊断会高频抖动，不防抖状态栏会疯闪）
 *  - 状态栏呈现 + 命令注册
 *  - 基线持久化到 workspaceState（每个工作区独立）
 *
 * 所有判断逻辑都在 diagnostics.ts 的纯函数里，这里只做 IO 和 UI。
 */

import * as vscode from 'vscode';
import {
  buildSnapshot,
  describeDiff,
  diffSnapshots,
  formatSummary,
  type DiffResult,
  type RawDiagnostic,
  type Severity,
  type Snapshot,
} from './diagnostics';

const STATE_BASELINE = 'tandem.diagnostics.baseline';

/** 激活后多久自动记基线：给语言服务一点时间把第一轮诊断吐完 */
const AUTO_BASELINE_DELAY_MS = 5000;

/** 新报错轻提示的节流：30 秒内不重复提示，避免打字时被刷屏 */
const NOTICE_THROTTLE_MS = 30_000;

export function registerDiagnosticsWatcher(
  ctx: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): vscode.Disposable {
  // 和通道诊断那个状态栏项分开：那个显示延迟，这个显示报错数量，优先级 99 排在它左边
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  status.command = 'tandem.showDiagnosticDiff';
  status.show();

  let timer: NodeJS.Timeout | undefined;
  let lastNoticeAt = 0;
  let lastDiff: DiffResult | undefined;
  let lastCollected = 0;

  const cfg = () => vscode.workspace.getConfiguration('tandem.diagnostics');
  const isEnabled = () => cfg().get<boolean>('enabled') ?? true;
  const scope = (): 'workspace' | 'all' => (cfg().get<string>('scope') === 'all' ? 'all' : 'workspace');
  const debounceMs = () => Math.max(200, cfg().get<number>('debounceMs') ?? 800);

  // -------------------------------------------------------------- 采集

  function collect(): RawDiagnostic[] {
    const out: RawDiagnostic[] = [];
    const all = scope() === 'all';

    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      if (diags.length === 0) continue;
      if (!all) {
        // 只看自己项目里的文件：依赖库、SDK 的报错不归我们管，量还大
        if (!vscode.workspace.getWorkspaceFolder(uri)) continue;
      }
      const file = vscode.workspace.asRelativePath(uri, false);
      for (const d of diags) {
        out.push({
          file,
          code: d.code,
          message: d.message,
          severity: mapSeverity(d.severity),
        });
      }
    }

    lastCollected = out.length;
    return out;
  }

  // -------------------------------------------------------------- 基线

  function readBaseline(): Snapshot | undefined {
    const raw = ctx.workspaceState.get<Snapshot>(STATE_BASELINE);
    if (!raw || !Array.isArray(raw.entries) || typeof raw.savedAt !== 'number') return undefined;
    return raw;
  }

  async function writeBaseline(snap: Snapshot): Promise<void> {
    await ctx.workspaceState.update(STATE_BASELINE, snap);
  }

  // -------------------------------------------------------------- 呈现

  function renderNoBaseline(snapshot: Snapshot): void {
    status.text = `$(eye) ${snapshot.errorCount}`;
    status.backgroundColor = undefined;
    status.tooltip = [
      'Tandem · 还没有基线',
      `当前 ${snapshot.total} 条（${snapshot.errorCount} 错误 · ${snapshot.warningCount} 警告）`,
      '点击把当前状态记为基线，之后每次改代码就能看到变化',
    ].join('\n');
  }

  function render(diff: DiffResult): void {
    const before = diff.baseline.errorCount;
    const now = diff.current.errorCount;

    if (diff.unchanged) {
      status.text = `$(check) ${now}`;
      status.backgroundColor = undefined;
    } else if (diff.addedCount > 0) {
      status.text = `$(error) ${before} → ${now}`;
      status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    } else {
      status.text = `$(arrow-down) ${before} → ${now}`;
      status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }

    const tooltip: string[] = [
      `Tandem · ${formatSummary(diff)}`,
      `基线 ${diff.baseline.total} 条 · 当前 ${diff.current.total} 条`,
      `修掉 ${diff.fixedCount} · 新增 ${diff.addedCount} · 遗留 ${diff.persistedCount}`,
    ];
    if (diff.addedCount > 0) tooltip.push('', '有新增报错 —— 先确认是不是刚才那次修改引起的');
    tooltip.push('', '点击查看详情');
    status.tooltip = tooltip.join('\n');
  }

  // -------------------------------------------------------------- 主循环

  function refresh(options: { notify?: boolean } = {}): DiffResult | undefined {
    if (!isEnabled()) {
      status.hide();
      lastDiff = undefined;
      return undefined;
    }
    status.show();

    const current = buildSnapshot(collect(), Date.now());
    const baseline = readBaseline();

    if (!baseline) {
      renderNoBaseline(current);
      lastDiff = undefined;
      return undefined;
    }

    const diff = diffSnapshots(baseline, current);
    lastDiff = diff;
    render(diff);

    if (options.notify && diff.addedCount > 0) {
      const now = Date.now();
      if (now - lastNoticeAt > NOTICE_THROTTLE_MS) {
        lastNoticeAt = now;
        // 用临时状态栏消息而不是弹窗：打字时弹窗会打断心流
        vscode.window.setStatusBarMessage(
          `Tandem：检测到 ${diff.addedCount} 个新报错 · Ctrl+Z 可撤销刚才的修改`,
          8000,
        );
      }
    }

    return diff;
  }

  function schedule(notify: boolean): void {
    if (!isEnabled()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      refresh({ notify });
    }, debounceMs());
  }

  // -------------------------------------------------------------- 命令

  async function recordBaseline(): Promise<void> {
    const snapshot = buildSnapshot(collect(), Date.now());
    await writeBaseline(snapshot);
    output.appendLine(
      `[diag] 基线已记录：${snapshot.total} 条（${snapshot.errorCount} 错误 · ${snapshot.warningCount} 警告）`,
    );
    refresh();
    void vscode.window.showInformationMessage(
      `Tandem：已把当前 ${snapshot.errorCount} 个错误、${snapshot.warningCount} 个警告记为基线`,
    );
  }

  async function showDiff(): Promise<void> {
    const diff = lastDiff ?? refresh();
    if (!diff) {
      const snapshot = buildSnapshot(collect(), Date.now());
      const pick = await vscode.window.showInformationMessage(
        `Tandem：还没有基线。要把当前 ${snapshot.errorCount} 个错误记为基线吗？`,
        '记基线',
        '取消',
      );
      if (pick === '记基线') await recordBaseline();
      return;
    }
    output.show(true);
    for (const line of describeDiff(diff)) output.appendLine(line);
  }

  async function clearBaseline(): Promise<void> {
    await ctx.workspaceState.update(STATE_BASELINE, undefined);
    output.appendLine('[diag] 基线已清除');
    refresh();
    void vscode.window.showInformationMessage('Tandem：报错基线已清除');
  }

  const disposables: vscode.Disposable[] = [
    status,
    vscode.commands.registerCommand('tandem.snapshotDiagnostics', recordBaseline),
    vscode.commands.registerCommand('tandem.showDiagnosticDiff', showDiff),
    vscode.commands.registerCommand('tandem.clearDiagnosticsBaseline', clearBaseline),
    vscode.languages.onDidChangeDiagnostics(() => schedule(true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('tandem.diagnostics')) refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => refresh()),
  ];

  // 首次激活：先渲染一次当前数量
  refresh();

  // 没有基线时，等语言服务稳定后自动记一条空/现状基线 —— 这样开箱就能看到「改前 → 改后」
  if (cfg().get<boolean>('autoBaseline') ?? true) {
    const auto = setTimeout(() => {
      if (readBaseline()) return;
      void recordBaseline().then(() => {
        output.appendLine('[diag] 已自动建立初始基线（可在设置 tandem.diagnostics.autoBaseline 关闭）');
      });
    }, AUTO_BASELINE_DELAY_MS);
    disposables.push({ dispose: () => clearTimeout(auto) });
  }

  return vscode.Disposable.from(...disposables);
}

function mapSeverity(s: vscode.DiagnosticSeverity): Severity {
  switch (s) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    default:
      return 'hint';
  }
}
