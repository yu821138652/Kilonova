const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: (.*))?$/;
const notice = /^(?:Binary files?\b|GIT binary patch$|\((?:binary file|new file|diff)[, )]|\(directory or non-regular file\)$|\+\+\+ .* \(added, |--- .* \(deleted\)$|~~~ .* \(modified, )/i;

export function parseUnifiedDiff(diffText) {
  const result = { metaLines: [], hunks: [], isBinaryOrNotice: false, noticeText: '' };
  const rows = String(diffText ?? '').split(/\r?\n/);
  if (rows.at(-1) === '') rows.pop();

  let hunk;
  let oldLine;
  let newLine;
  let index = 0;
  for (const raw of rows) {
    const match = hunkHeader.exec(raw);
    if (match) {
      const [, oldStart, oldCount = '1', newStart, newCount = '1', context = ''] = match;
      oldLine = Number(oldStart);
      newLine = Number(newStart);
      hunk = { header: raw, oldStart: oldLine, oldCount: Number(oldCount),
        newStart: newLine, newCount: Number(newCount), context, lines: [] };
      result.hunks.push(hunk);
      continue;
    }

    if (hunk && raw === '\\ No newline at end of file') {
      hunk.lines.push({ index: index++, type: 'noeol', oldLine: null, newLine: null,
        content: raw.slice(2), raw, anchorKey: hunk.lines.at(-1)?.anchorKey ?? '' });
      continue;
    }
    if (hunk && (oldLine < hunk.oldStart + hunk.oldCount || newLine < hunk.newStart + hunk.newCount)) {
      const type = { '+': 'add', '-': 'del', ' ': 'ctx' }[raw[0]];
      if (type) {
        const oldNumber = type === 'add' ? null : oldLine++;
        const newNumber = type === 'del' ? null : newLine++;
        hunk.lines.push({ index: index++, type, oldLine: oldNumber, newLine: newNumber,
          content: raw.slice(1), raw, anchorKey: type === 'del' ? `old:${oldNumber}` : `new:${newNumber}` });
        continue;
      }
    }
    hunk = undefined;
    result.metaLines.push(raw);
    if (notice.test(raw) && !result.noticeText) result.noticeText = raw;
  }
  result.isBinaryOrNotice = Boolean(result.noticeText) && result.hunks.every(item => !item.lines.length);
  return result;
}

export function formatLineRef({ side, startLine, endLine = startLine, lang = 'zh' }) {
  const prefix = side === 'old' ? (lang === 'en' ? 'old ' : '旧版 ') : '';
  return `${prefix}L${startLine}${endLine === startLine ? '' : `-L${endLine}`}`;
}

export function extractSnippetFromParsed(parsed, { startIndex, endIndex, maxLines = 12 }) {
  const lines = parsed.hunks.flatMap(hunk => hunk.lines);
  if (!lines.length || !(maxLines >= 1)) return '';
  const clamp = value => Math.min(lines.length - 1, Math.max(0, Math.trunc(value) || 0));
  const start = clamp(startIndex ?? 0);
  const end = clamp(endIndex ?? start);
  return lines.slice(Math.min(start, end), Math.max(start, end) + 1)
    .filter(line => line.type !== 'noeol').slice(0, maxLines).map(line => line.raw).join('\n');
}

export function formatDiffReviewPrompt({ comments, summaryNote = '', language = 'zh' }) {
  const en = language === 'en';
  const sections = [en ? '## Diff review' : '## Diff 审查', en
    ? 'Address each inline review comment, then run the relevant tests and report the results.'
    : '逐条处理以下 Diff 批注，运行相关测试并报告结果。'];
  if (summaryNote.trim()) sections.push(summaryNote.trim());
  const byPath = new Map();
  for (const comment of comments) {
    if (!byPath.has(comment.path)) byPath.set(comment.path, []);
    byPath.get(comment.path).push(comment);
  }
  for (const [path, fileComments] of byPath) {
    sections.push(`### ${path}`);
    for (const item of fileComments.sort((a, b) => a.startLine - b.startLine)) {
      sections.push(`[${path} · ${formatLineRef({ ...item, lang: language })}]`);
      if (item.snippet?.trim()) {
        const fence = '`'.repeat(Math.max(3, ...Array.from(item.snippet.matchAll(/`+/g), match => match[0].length + 1)));
        sections.push(`${fence}diff\n${item.snippet}\n${fence}`);
      }
      sections.push(item.body.split(/\r?\n/).map(line => `> ${line}`).join('\n'));
    }
  }
  return sections.join('\n\n');
}
