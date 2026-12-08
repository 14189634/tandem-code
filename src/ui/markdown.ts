/**
 * Markdown → HTML（极简，够用就行）
 *
 * 为什么不引第三方库：这个扩展的设计前提是**零运行时依赖**。
 * 而且我们要渲染的东西是模型输出的中文说明，只需要标题、列表、代码块、行内代码、粗体。
 *
 * 安全纪律：先转义全文，再做标记替换。
 * 模型可能在输出里夹 HTML（甚至 <script>），先转义就绝不会被执行。
 * 代码块先抽出来占位，避免里面的 `#` `-` 被当成标题和列表。
 */

const PLACEHOLDER = '\u0000BLOCK';

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderMarkdown(src: string): string {
  if (src.trim().length === 0) return '<p class="muted">（空）</p>';

  const blocks: string[] = [];

  // 1. 抽出围栏代码块
  const withoutFences = src.replace(/```([\w+-]*)\r?\n([\s\S]*?)```/g, (_m, lang: string, code: string) => {
    const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : '';
    blocks.push(`<pre${langAttr}><code>${escapeHtml(code.replace(/\s+$/, ''))}</code></pre>`);
    return `${PLACEHOLDER}${blocks.length - 1}\u0000`;
  });

  // 2. 转义
  const escaped = escapeHtml(withoutFences);

  // 3. 行内标记
  const inlined = escaped
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');

  // 4. 逐行成块
  const out: string[] = [];
  let inList = false;
  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of inlined.split(/\r?\n/)) {
    const line = rawLine.trimEnd();

    if (line.trim().length === 0) {
      closeList();
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      closeList();
      const level = heading[1]?.length ?? 1;
      out.push(`<h${level}>${heading[2] ?? ''}</h${level}>`);
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${bullet[1] ?? ''}</li>`);
      continue;
    }

    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      closeList();
      out.push(`<p class="li">${ordered[1] ?? ''}</p>`);
      continue;
    }

    if (line.startsWith(PLACEHOLDER)) {
      closeList();
      out.push(line);
      continue;
    }

    closeList();
    out.push(`<p>${line}</p>`);
  }
  closeList();

  // 5. 放回代码块
  const html = out.join('\n').replace(/\u0000BLOCK(\d+)\u0000/g, (_m, i: string) => blocks[Number(i)] ?? '');
  return html;
}
