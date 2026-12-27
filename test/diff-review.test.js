import assert from 'node:assert/strict';
import test from 'node:test';
import { extractSnippetFromParsed, formatDiffReviewPrompt, formatLineRef, parseUnifiedDiff } from '../public/diff-review.js';

const diff = [
  'diff --git a/src/foo.js b/src/foo.js', '--- a/src/foo.js', '+++ b/src/foo.js',
  '@@ -8,2 +9,3 @@ function foo()', ' same', '-old', '\\ No newline at end of file', '+new', '+',
  '@@ -22 +24 @@', '---old code', '+++new code', '\\ No newline at end of file',
].join('\r\n') + '\r\n';

test('parseUnifiedDiff tracks both sides, omitted counts, blank additions and inline markers', () => {
  const parsed = parseUnifiedDiff(diff);
  assert.equal(parsed.isBinaryOrNotice, false);
  assert.equal(parsed.noticeText, '');
  assert.deepEqual(parsed.metaLines, diff.split('\r\n').slice(0, 3));
  const [first, second] = parsed.hunks;
  assert.deepEqual({ ...first, lines: undefined }, {
    header: '@@ -8,2 +9,3 @@ function foo()', oldStart: 8, oldCount: 2,
    newStart: 9, newCount: 3, context: 'function foo()', lines: undefined,
  });
  assert.deepEqual(first.lines[0], {
    index: 0, type: 'ctx', oldLine: 8, newLine: 9, content: 'same', raw: ' same', anchorKey: 'new:9',
  });
  assert.deepEqual(first.lines.slice(1).map(line => [line.index, line.type, line.oldLine, line.newLine, line.content, line.anchorKey]), [
    [1, 'del', 9, null, 'old', 'old:9'], [2, 'noeol', null, null, 'No newline at end of file', 'old:9'],
    [3, 'add', null, 10, 'new', 'new:10'], [4, 'add', null, 11, '', 'new:11'],
  ]);
  assert.equal(second.oldCount, 1);
  assert.equal(second.newCount, 1);
  assert.equal(second.context, '');
  assert.deepEqual(second.lines.map(line => [line.index, line.raw, line.anchorKey]), [
    [5, '---old code', 'old:22'], [6, '+++new code', 'new:24'], [7, '\\ No newline at end of file', 'new:24'],
  ]);
});

test('parseUnifiedDiff recognizes binary and non-git workspace notices', () => {
  const notices = [
    '+++ foo.js (added, 120 bytes)', '--- foo.js (deleted)', '~~~ foo.js (modified, 15 bytes)',
    '(binary file, 25 bytes)', '(new file, 100000 bytes — preview omitted)',
    '(directory or non-regular file)', 'Binary files a/image and b/image differ', 'GIT binary patch',
  ];
  for (const line of notices) {
    const prefix = line.startsWith('(directory') ? '--- /dev/null\n+++ b/folder\n@@ -0,0 +0,0 @@\n' : '';
    const parsed = parseUnifiedDiff(prefix + line);
    assert.equal(parsed.isBinaryOrNotice, true, line);
    assert.equal(parsed.noticeText, line);
  }
  assert.deepEqual(parseUnifiedDiff(''), { metaLines: [], hunks: [], isBinaryOrNotice: false, noticeText: '' });
  assert.equal(parseUnifiedDiff('@@ -0,0 +1,1 @@\n+a').hunks[0].lines[0].newLine, 1);
  assert.equal(parseUnifiedDiff('@@ -1,1 +0,0 @@\n-a').hunks[0].lines[0].oldLine, 1);
  assert.equal(parseUnifiedDiff('@@ -0,0 +1,0 @@').isBinaryOrNotice, false);
});

test('formatLineRef localizes single lines and ranges', () => {
  assert.equal(formatLineRef({ side: 'new', startLine: 42 }), 'L42');
  assert.equal(formatLineRef({ side: 'new', startLine: 40, endLine: 45 }), 'L40-L45');
  assert.equal(formatLineRef({ side: 'old', startLine: 38, endLine: 38 }), '旧版 L38');
  assert.equal(formatLineRef({ side: 'old', startLine: 35, endLine: 39 }), '旧版 L35-L39');
  assert.equal(formatLineRef({ side: 'old', startLine: 38, lang: 'en' }), 'old L38');
});

test('extractSnippetFromParsed clamps inclusive indices and skips no-newline markers', () => {
  const parsed = parseUnifiedDiff(diff);
  assert.equal(extractSnippetFromParsed(parsed, { startIndex: -2, endIndex: 99, maxLines: 4 }), ' same\n-old\n+new\n+');
  assert.equal(extractSnippetFromParsed(parsed, { startIndex: 5, endIndex: 3 }), '+new\n+\n---old code');
  assert.equal(extractSnippetFromParsed(parsed, { startIndex: 2, endIndex: 2 }), '');
  assert.equal(extractSnippetFromParsed(parsed, { startIndex: 0, endIndex: 5, maxLines: 0 }), '');
  const large = parseUnifiedDiff('@@ -0,0 +1,15 @@\n' + Array.from({ length: 15 }, (_, i) => '+' + i).join('\n'));
  assert.equal(extractSnippetFromParsed(large, { startIndex: 0, endIndex: 99 }).split('\n').length, 12);
});

test('formatDiffReviewPrompt groups files by first appearance and orders lines in both languages', () => {
  const comments = [
    { path: 'src/foo.js', side: 'new', startLine: 42, endLine: 45, snippet: '+const x = 1;', body: '说明来源。\n覆盖边界。' },
    { path: 'src/bar.js', side: 'new', startLine: 1, body: 'Update naming.' },
    { path: 'src/foo.js', side: 'old', startLine: 38, snippet: '+```', body: '保留这一行。' },
  ];
  const zh = formatDiffReviewPrompt({ comments, summaryNote: '  回归检查  ' });
  assert.match(zh, /逐条.*测试/);
  assert.match(zh, /\n\n回归检查\n\n### src\/foo.js/);
  assert.ok(zh.indexOf('[src/foo.js · 旧版 L38]') < zh.indexOf('[src/foo.js · L42-L45]'));
  assert.ok(zh.indexOf('[src/foo.js · L42-L45]') < zh.indexOf('### src/bar.js'));
  assert.ok(zh.includes('```diff\n+const x = 1;\n```\n\n> 说明来源。\n> 覆盖边界。'));
  assert.ok(zh.includes('````diff\n+```\n````'));
  const en = formatDiffReviewPrompt({ comments, language: 'en' });
  assert.match(en, /run the relevant tests/);
  assert.ok(en.includes('[src/foo.js · old L38]'));
  assert.equal(comments[0].startLine, 42);
  assert.doesNotMatch(formatDiffReviewPrompt({ comments: [] }), /### /);
});
