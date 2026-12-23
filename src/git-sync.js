import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_DIFF_BYTES_PER_FILE = 24 * 1024;
const MAX_DIFF_FILES = 100;
const MAX_UNTRACKED_READ_BYTES = 32 * 1024;
const MAX_NON_GIT_FILES = 2000;
const MAX_NON_GIT_DEPTH = 8;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.cache',
]);

async function runGit(cwd, args, { maxBuffer = 8 * 1024 * 1024 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      { cwd, maxBuffer, windowsHide: true },
    );
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err) {
    return {
      ok: false,
      stdout: err?.stdout ?? '',
      stderr: err?.stderr ?? err?.message ?? '',
      code: err?.code,
    };
  }
}

function truncateText(text, maxBytes = MAX_DIFF_BYTES_PER_FILE) {
  if (!text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  return `${buf.toString('utf8')}\n... (diff truncated)`;
}

function countDiffStats(diffText) {
  let additions = 0;
  let deletions = 0;
  if (!diffText) return { additions, deletions };
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

function isLikelyBinary(buffer) {
  const len = Math.min(buffer.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

async function buildUntrackedFileDiff(projectPath, relPath) {
  const fullPath = path.join(projectPath, relPath);
  try {
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) {
      return { additions: 0, deletions: 0, diff: `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +0,0 @@\n(directory or non-regular file)` };
    }
    if (stat.size > MAX_UNTRACKED_READ_BYTES) {
      return {
        additions: 0,
        deletions: 0,
        diff: `--- /dev/null\n+++ b/${relPath}\n(new file, ${stat.size} bytes — preview omitted)`,
      };
    }
    const buf = await fs.readFile(fullPath);
    if (isLikelyBinary(buf)) {
      return {
        additions: 0,
        deletions: 0,
        diff: `--- /dev/null\n+++ b/${relPath}\n(binary file, ${stat.size} bytes)`,
      };
    }
    const content = buf.toString('utf8');
    const lines = content.length === 0 ? [] : content.replace(/\r\n/g, '\n').split('\n');
    const addedLines = lines.map((line) => `+${line}`).join('\n');
    const diff = truncateText(
      `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${addedLines}`,
    );
    return { additions: lines.length, deletions: 0, diff };
  } catch {
    return { additions: 0, deletions: 0, diff: '' };
  }
}

function mapPorcelainStatus(xy) {
  const x = xy[0] || ' ';
  const y = xy[1] || ' ';
  if (xy === '??') return 'A';
  if (x === 'R' || y === 'R') return 'R';
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'A' || y === 'A') return 'A';
  return 'M';
}

function parsePorcelainLine(line) {
  if (!line || line.length < 4) return null;
  const xy = line.slice(0, 2);
  let filePath = line.slice(3).trim();
  // Handle renames: "old -> new"
  if ((xy[0] === 'R' || xy[1] === 'R') && filePath.includes(' -> ')) {
    filePath = filePath.split(' -> ').pop().trim();
  }
  if (filePath.startsWith('"') && filePath.endsWith('"')) {
    filePath = filePath.slice(1, -1);
  }
  return { xy, status: mapPorcelainStatus(xy), path: filePath };
}

async function scanNonGitWorkspace(projectPath) {
  const files = {};
  let count = 0;

  async function walk(currentDir, depth) {
    if (depth > MAX_NON_GIT_DEPTH || count >= MAX_NON_GIT_FILES) return;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (count >= MAX_NON_GIT_FILES) break;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.stat(fullPath);
          const relPath = path.relative(projectPath, fullPath).split(path.sep).join('/');
          files[relPath] = {
            size: stat.size,
            mtimeMs: Math.round(stat.mtimeMs),
          };
          count += 1;
        } catch {
          // Ignore transient unreadable files
        }
      }
    }
  }

  await walk(projectPath, 0);
  return files;
}

function diffNonGitSnapshots(prevFiles = {}, curFiles = {}) {
  const changedFiles = [];
  const allPaths = new Set([...Object.keys(prevFiles), ...Object.keys(curFiles)]);

  for (const relPath of Array.from(allPaths).sort()) {
    const prev = prevFiles[relPath];
    const cur = curFiles[relPath];
    if (!prev && cur) {
      changedFiles.push({
        path: relPath,
        status: 'A',
        additions: 0,
        deletions: 0,
        diff: `+++ ${relPath} (added, ${cur.size} bytes)`,
      });
    } else if (prev && !cur) {
      changedFiles.push({
        path: relPath,
        status: 'D',
        additions: 0,
        deletions: 0,
        diff: `--- ${relPath} (deleted)`,
      });
    } else if (prev && cur && (prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs)) {
      const delta = cur.size - prev.size;
      const sign = delta >= 0 ? `+${delta}` : `${delta}`;
      changedFiles.push({
        path: relPath,
        status: 'M',
        additions: 0,
        deletions: 0,
        diff: `~~~ ${relPath} (modified, ${cur.size} bytes, delta ${sign}B)`,
      });
    }
  }

  return changedFiles;
}

function formatFilesSummary(files, { prefix = '' } = {}) {
  if (!files || files.length === 0) {
    return prefix ? `${prefix}：当前无未提交文件变更` : '当前工作区干净，无未提交变更';
  }
  const totalAdd = files.reduce((sum, f) => sum + (f.additions || 0), 0);
  const totalDel = files.reduce((sum, f) => sum + (f.deletions || 0), 0);
  const preview = files
    .slice(0, 10)
    .map((f) => `${f.status} ${f.path}`)
    .join(', ');
  const more = files.length > 10 ? ` 等共 ${files.length} 个文件` : '';
  const stats = (totalAdd > 0 || totalDel > 0) ? ` (+${totalAdd}/-${totalDel})` : '';
  return `${prefix ? `${prefix}: ` : ''}${files.length} 个文件变动${stats}: ${preview}${more}`;
}

export async function isGitRepository(projectPath) {
  const res = await runGit(projectPath, ['rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

/**
 * Inspect current workspace diff (Git preferred, non-Git mtime/size fallback).
 */
export async function inspectWorkspaceDiff(projectPath, previousSnapshot = null) {
  const gitRepo = await isGitRepository(projectPath);

  if (!gitRepo) {
    const curFiles = await scanNonGitWorkspace(projectPath);
    const files = previousSnapshot && previousSnapshot.isGit === false
      ? diffNonGitSnapshots(previousSnapshot.files || {}, curFiles)
      : [];
    const summary = previousSnapshot && previousSnapshot.isGit === false
      ? (files.length > 0
        ? formatFilesSummary(files, { prefix: '非 Git 工作区变更' })
        : '非 Git 目录：自上次同步以来无文件变更')
      : `非 Git 目录（已扫描 ${Object.keys(curFiles).length} 个文件，点击同步可追踪外部修改）`;

    return {
      isGit: false,
      branch: null,
      files,
      summary,
      _snapshot: {
        isGit: false,
        capturedAt: new Date().toISOString(),
        files: curFiles,
      },
    };
  }

  const branchRes = await runGit(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headRes = await runGit(projectPath, ['rev-parse', 'HEAD']);
  const hasHead = headRes.ok && Boolean(headRes.stdout.trim());
  const head = hasHead ? headRes.stdout.trim() : null;
  let branch = branchRes.ok ? branchRes.stdout.trim() : null;
  if (!branch || !hasHead) {
    const sym = await runGit(projectPath, ['symbolic-ref', '--short', 'HEAD']);
    branch = sym.ok && sym.stdout.trim() ? sym.stdout.trim() : 'HEAD';
  }

  const statusRes = await runGit(projectPath, ['status', '--porcelain=v1', '-uall']);
  const rawLines = statusRes.ok
    ? statusRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
    : [];

  const files = [];
  const fileFingerprints = {};

  const omitted = Math.max(0, rawLines.length - MAX_DIFF_FILES);
  for (const line of rawLines.slice(0, MAX_DIFF_FILES)) {
    const parsed = parsePorcelainLine(line);
    if (!parsed || !parsed.path) continue;

    let diffText = '';
    let additions = 0;
    let deletions = 0;

    if (parsed.xy === '??') {
      const untracked = await buildUntrackedFileDiff(projectPath, parsed.path);
      diffText = untracked.diff;
      additions = untracked.additions;
      deletions = untracked.deletions;
    } else if (hasHead) {
      const diffRes = await runGit(projectPath, ['diff', 'HEAD', '--', parsed.path]);
      diffText = truncateText(diffRes.stdout);
      ({ additions, deletions } = countDiffStats(diffText));
    } else {
      const staged = await runGit(projectPath, ['diff', '--cached', '--', parsed.path]);
      const unstaged = await runGit(projectPath, ['diff', '--', parsed.path]);
      diffText = truncateText([staged.stdout, unstaged.stdout].filter(Boolean).join('\n'));
      ({ additions, deletions } = countDiffStats(diffText));
    }

    const fingerprint = crypto
      .createHash('sha1')
      .update(`${parsed.xy}:${parsed.path}:${diffText}`)
      .digest('hex')
      .slice(0, 12);
    fileFingerprints[parsed.path] = { xy: parsed.xy, status: parsed.status, hash: fingerprint };

    files.push({
      path: parsed.path,
      status: parsed.status,
      additions,
      deletions,
      diff: diffText,
    });
  }

  const limitNotice = omitted ? `仅检查前 ${MAX_DIFF_FILES} 个变更文件，另有 ${omitted} 个未展开。` : '';
  const summary = [formatFilesSummary(files), limitNotice].filter(Boolean).join('\n');
  return {
    isGit: true,
    branch,
    files,
    summary,
    limitNotice,
    _snapshot: {
      isGit: true,
      capturedAt: new Date().toISOString(),
      head,
      branch,
      fileFingerprints,
    },
  };
}

/**
 * Strip internal snapshot field for HTTP/SSE API payloads.
 */
export function toPublicDiff(diffReport) {
  return {
    isGit: Boolean(diffReport.isGit),
    branch: diffReport.branch ?? null,
    files: Array.isArray(diffReport.files) ? diffReport.files : [],
    summary: diffReport.summary || '',
  };
}

/**
 * Compare current workspace state against the previous room snapshot to detect
 * external solo changes (both new git commits and uncommitted file edits).
 */
export async function syncWorkspaceChanges(projectPath, previousSnapshot = null) {
  const report = await inspectWorkspaceDiff(projectPath, previousSnapshot);
  const currentSnapshot = report._snapshot;
  const publicDiff = toPublicDiff(report);

  // Non-Git workspace
  if (!currentSnapshot.isGit) {
    if (!previousSnapshot || previousSnapshot.isGit !== false) {
      return {
        changed: false,
        summary: `已建立非 Git 工作区基线（${Object.keys(currentSnapshot.files).length} 个文件）。后续外部修改将在下次同步时自动识别。`,
        diff: publicDiff,
        snapshot: currentSnapshot,
      };
    }

    if (publicDiff.files.length === 0) {
      return {
        changed: false,
        summary: '自上次同步以来未检测到外部文件变更。',
        diff: publicDiff,
        snapshot: currentSnapshot,
      };
    }

    return {
      changed: true,
      summary: formatFilesSummary(publicDiff.files, { prefix: '检测到外部工作区变更' }),
      diff: publicDiff,
      snapshot: currentSnapshot,
    };
  }

  // Git workspace
  const summaryParts = report.limitNotice ? [report.limitNotice] : [];
  let changed = false;

  if (!previousSnapshot || previousSnapshot.isGit !== true) {
    if (publicDiff.files.length > 0) {
      changed = true;
      summaryParts.push(
        formatFilesSummary(publicDiff.files, {
          prefix: `同步工作区未提交变更 (${currentSnapshot.branch})`,
        }),
      );
    } else {
      summaryParts.push(`工作区干净 (${currentSnapshot.branch})，已建立同步基线。`);
    }
    return {
      changed,
      summary: summaryParts.join('\n'),
      diff: publicDiff,
      snapshot: currentSnapshot,
    };
  }

  // 1. Check if HEAD moved (external commits or branch switch)
  if (previousSnapshot.head && currentSnapshot.head && previousSnapshot.head !== currentSnapshot.head) {
    changed = true;
    const logRes = await runGit(projectPath, [
      'log',
      '--oneline',
      '-n',
      '10',
      `${previousSnapshot.head}..${currentSnapshot.head}`,
    ]);
    const commits = logRes.ok
      ? logRes.stdout.split(/\r?\n/).filter(Boolean)
      : [];
    if (commits.length > 0) {
      summaryParts.push(`新增外部提交 (${commits.length} 条):\n${commits.map((c) => `- ${c}`).join('\n')}`);
    } else {
      summaryParts.push(
        `HEAD 已变更: ${previousSnapshot.head.slice(0, 7)} -> ${currentSnapshot.head.slice(0, 7)} (分支 ${currentSnapshot.branch})`,
      );
    }
  } else if (!previousSnapshot.head && currentSnapshot.head) {
    changed = true;
    summaryParts.push(`检测到初始提交 (${currentSnapshot.head.slice(0, 7)} @ ${currentSnapshot.branch})`);
  }

  // 2. Check working tree differences vs previous snapshot
  const prevFp = previousSnapshot.fileFingerprints || {};
  const curFp = currentSnapshot.fileFingerprints || {};
  const deltaFiles = [];
  const allFilePaths = new Set([...Object.keys(prevFp), ...Object.keys(curFp)]);

  for (const filePath of Array.from(allFilePaths).sort()) {
    const before = prevFp[filePath];
    const after = curFp[filePath];
    if (!before && after) {
      deltaFiles.push(`${after.status} ${filePath} (新增变更)`);
    } else if (before && !after && !report.limitNotice) {
      deltaFiles.push(`${filePath} (已恢复/提交)`);
    } else if (before && after && before.hash !== after.hash) {
      deltaFiles.push(`${after.status} ${filePath} (内容更新)`);
    }
  }

  if (deltaFiles.length > 0) {
    changed = true;
    const listed = deltaFiles.slice(0, 12).join(', ');
    const extra = deltaFiles.length > 12 ? ` 等 ${deltaFiles.length} 项` : '';
    summaryParts.push(`工作区文件状态变化: ${listed}${extra}`);
  }

  if (!changed) {
    return {
      changed: false,
      summary: report.limitNotice || '自上次同步以来未检测到新的提交或工作区变更。',
      diff: publicDiff,
      snapshot: currentSnapshot,
    };
  }

  return {
    changed: true,
    summary: summaryParts.join('\n'),
    diff: publicDiff,
    snapshot: currentSnapshot,
  };
}
