// Kilonova — Zero-dependency, XSS-safe Markdown & Diff renderer (ES Module)

const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(str) {
  if (str == null) return '';
  return String(str).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

function sanitizeUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) {
    return escapeHtml(trimmed);
  }
  return '';
}

/**
 * Render unified diff text into tinted HTML lines.
 */
export function renderDiffLines(diffText) {
  if (!diffText) {
    return '<div class="diff-empty-code">暂无可显示的差异内容</div>';
  }
  const lines = String(diffText).replace(/\r\n/g, '\n').split('\n');
  return lines
    .map((line) => {
      const escaped = escapeHtml(line) || '&nbsp;';
      if (line.startsWith('+++') || line.startsWith('---')) {
        return `<span class="diff-line diff-meta">${escaped}</span>`;
      }
      if (line.startsWith('@@')) {
        return `<span class="diff-line diff-hunk">${escaped}</span>`;
      }
      if (line.startsWith('+')) {
        return `<span class="diff-line diff-add">${escaped}</span>`;
      }
      if (line.startsWith('-')) {
        return `<span class="diff-line diff-del">${escaped}</span>`;
      }
      if (line.startsWith('diff --git') || line.startsWith('index ')) {
        return `<span class="diff-line diff-meta">${escaped}</span>`;
      }
      return `<span class="diff-line diff-ctx">${escaped}</span>`;
    })
    .join('\n');
}

/**
 * Highlight @antigravity, @agy, @codex, @all mentions in already-escaped inline HTML
 * without touching HTML tags or inline <code> spans.
 */
export function highlightMentions(html) {
  // Split by HTML tags and keep them untouched
  const parts = html.split(/(<[^>]+>)/g);
  let insideCode = 0;

  return parts
    .map((part) => {
      if (part.startsWith('<')) {
        if (/^<code\b/i.test(part)) insideCode += 1;
        else if (/^<\/code>/i.test(part)) insideCode = Math.max(0, insideCode - 1);
        return part;
      }
      if (insideCode > 0) return part;

      return part.replace(
        /(^|[\s([{"'，。！？、；：])(@(?:antigravity|agy|codex|all))(?=$|[\s.,!?;:)\]}"'，。！？、；：])/gi,
        (match, prefix, mention) => {
          const lower = mention.toLowerCase();
          let cls = 'mention-pill';
          if (lower === '@agy' || lower === '@antigravity') {
            cls += ' mention-agy';
          } else if (lower === '@codex') {
            cls += ' mention-codex';
          } else {
            cls += ' mention-all';
          }
          return `${prefix}<span class="${cls}">${mention}</span>`;
        }
      );
    })
    .join('');
}

/**
 * Render inline Markdown (already raw text, NOT yet HTML-escaped).
 */
function renderInline(rawText) {
  if (!rawText) return '';

  // Protect inline code spans first
  const codeTokens = [];
  let text = String(rawText).replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code class="md-inline-code">${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Escape remaining raw HTML
  text = escapeHtml(text);

  // Links: [label](url)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const safeUrl = sanitizeUrl(url);
    if (!safeUrl) return label;
    return `<a class="md-link" href="${safeUrl}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // Bold + Italic
  text = text.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  // Bold
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  // Italic
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  // Strikethrough
  text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

  // Highlight @mentions before restoring code spans
  text = highlightMentions(text);

  // Restore inline code spans
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');

  return text;
}

function buildCodeBlock(lang, rawCode) {
  const cleanLang = (lang || '').trim().toLowerCase();
  const displayLang = cleanLang || 'text';
  const isDiff = cleanLang === 'diff' || cleanLang === 'patch';
  const codeBody = isDiff ? renderDiffLines(rawCode) : escapeHtml(rawCode);

  return [
    `<div class="md-code-block" data-lang="${escapeHtml(displayLang)}">`,
    `<div class="md-code-header">`,
    `<span class="md-code-lang">${escapeHtml(displayLang)}</span>`,
    `<button type="button" class="md-copy-btn" data-action="copy-code" title="复制代码">复制</button>`,
    `</div>`,
    `<pre class="md-pre${isDiff ? ' md-pre-diff' : ''}"><code class="md-code">${codeBody}</code></pre>`,
    `</div>`,
  ].join('');
}

function isTableDivider(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

/**
 * Render full Markdown into sanitized HTML.
 * Gracefully handles incomplete/unclosed fenced code blocks during live SSE streaming.
 */
export function renderMarkdown(rawMarkdown) {
  if (rawMarkdown == null || rawMarkdown === '') return '';

  const normalized = String(rawMarkdown).replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Skip empty lines
    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = line.match(/^\s*(```|~~~)([^\s`~]*)\s*$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1];
      const lang = fenceMatch[2] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        if (lines[i].trim().startsWith(fenceChar)) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push(buildCodeBlock(lang, codeLines.join('\n')));
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push('<hr class="md-hr" />');
      i += 1;
      continue;
    }

    // Heading (# .. ######)
    const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      blocks.push(`<h${level} class="md-h md-h${level}">${renderInline(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const headers = splitTableRow(line);
      const alignments = splitTableRow(lines[i + 1]).map((cell) => {
        if (cell.startsWith(':') && cell.endsWith(':')) return 'center';
        if (cell.endsWith(':')) return 'right';
        return 'left';
      });
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = headers
        .map(
          (h, idx) =>
            `<th style="text-align:${alignments[idx] || 'left'}">${renderInline(h)}</th>`
        )
        .join('');
      const tbody = bodyRows
        .map((row) => {
          const cells = headers
            .map(
              (_, idx) =>
                `<td style="text-align:${alignments[idx] || 'left'}">${renderInline(row[idx] || '')}</td>`
            )
            .join('');
          return `<tr>${cells}</tr>`;
        })
        .join('');
      blocks.push(
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`
      );
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(`<blockquote class="md-blockquote">${renderMarkdown(quoteLines.join('\n'))}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        let itemText = lines[i].replace(/^\s*[-*+]\s+/, '');
        const taskMatch = itemText.match(/^\[( |x|X)\]\s+(.*)$/);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          items.push(
            `<li class="md-task-item"><span class="md-checkbox${checked ? ' checked' : ''}">${checked ? '✓' : ''}</span><span>${renderInline(taskMatch[2])}</span></li>`
          );
        } else {
          items.push(`<li>${renderInline(itemText)}</li>`);
        }
        i += 1;
      }
      blocks.push(`<ul class="md-list md-ul">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, '');
        items.push(`<li>${renderInline(itemText)}</li>`);
        i += 1;
      }
      blocks.push(`<ol class="md-list md-ol">${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (gather until blank line or next block construct)
    const paraLines = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]) &&
      !/^\s*(```|~~~)/.test(lines[i]) &&
      !/^\s*#{1,6}\s+/.test(lines[i]) &&
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }

    if (paraLines.length > 0) {
      const htmlLines = paraLines.map((l) => renderInline(l)).join('<br />');
      blocks.push(`<p class="md-p">${htmlLines}</p>`);
    }
  }

  return blocks.join('\n');
}
