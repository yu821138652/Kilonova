#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DATA_DIR } from '../src/store.js';
import { createKilonovaServer } from '../src/server.js';
import { PACKAGE_VERSION } from '../src/version.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KILONOVA_ROOT = path.resolve(__dirname, '..');

function printHelp() {
  console.log(`
Kilonova — Where frontier coding agents collide in real time to forge better software.

Usage:
  kilonova [options]                                   Start local Web UI & Shared Hub server
  kilonova mcp [--data-dir <path>]                     Start stdio MCP Server (with MCP App pane)
  kilonova hook <agy|codex> <event> [options]          Run incremental context sync hook
  kilonova install [antigravity|codex|all] [options]   Install native client plugins & MCP config
  kilonova doctor [--data-dir <path>] [--json]         Check runtime, CLIs, plugins, hooks & data dir
  kilonova export <roomId> [--out <file>] [options]    Export a room's ledger & dialogue to Markdown

Web Server Options:
  --port, -p <port>     Port to listen on (default: 3721, env: KILONOVA_PORT)
  --host <host>         Host interface to bind (default: 127.0.0.1, env: KILONOVA_HOST)
  --data-dir <path>     Directory for Kilonova state (default: ~/.kilonova, env: KILONOVA_DATA_DIR)
  --no-open             Do not open the Web UI in your browser automatically
  --help, -h            Show this help message
  --version, -v         Show Kilonova version

Hook Events & Options:
  <client>              agy | codex
  <event>               session-start | pre-invocation | user-prompt | stop
  --cwd <path>          Working directory to match against bound rooms (default: process.cwd())
  --data-dir <path>     Override Kilonova state directory

Install Options:
  --dry-run             Preview changes without writing host configs (default)
  --apply               Write Antigravity plugin & Codex config (with .bak backup)
  --uninstall           Remove Kilonova plugin/config entries (use with --apply to commit)

Export Options:
  --out, -o <file>      Write Markdown to file instead of stdout
  --limit <n>           Only export the last N messages
  --data-dir <path>     Override Kilonova state directory

Environment overrides:
  KILONOVA_AGY_BIN      Explicit path to agy binary
  KILONOVA_CODEX_BIN    Explicit path to codex binary
`.trim());
}

function parseWebArgs(argv) {
  const opts = {
    port: Number(process.env.KILONOVA_PORT || 3721),
    host: process.env.KILONOVA_HOST || '127.0.0.1',
    dataDir: process.env.KILONOVA_DATA_DIR || DEFAULT_DATA_DIR,
    openBrowser: true,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--version' || arg === '-v') {
      opts.version = true;
    } else if (arg === '--no-open') {
      opts.openBrowser = false;
    } else if (arg === '--port' || arg === '-p') {
      const val = argv[++i];
      if (!val || Number.isNaN(Number(val))) {
        throw new Error(`Invalid --port value: ${val ?? '(missing)'}`);
      }
      opts.port = Number(val);
    } else if (arg.startsWith('--port=')) {
      const val = arg.slice('--port='.length);
      if (Number.isNaN(Number(val))) {
        throw new Error(`Invalid --port value: ${val}`);
      }
      opts.port = Number(val);
    } else if (arg === '--host') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --host');
      opts.host = val;
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
    } else if (arg === '--data-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --data-dir');
      opts.dataDir = path.resolve(val);
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = path.resolve(arg.slice('--data-dir='.length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function parseMcpArgs(argv) {
  const opts = {
    dataDir: process.env.KILONOVA_DATA_DIR || DEFAULT_DATA_DIR,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--data-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --data-dir');
      opts.dataDir = path.resolve(val);
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = path.resolve(arg.slice('--data-dir='.length));
    } else {
      throw new Error(`Unknown mcp option: ${arg}`);
    }
  }
  return opts;
}

function parseHookArgs(argv) {
  const opts = {
    client: null,
    event: null,
    cwd: process.cwd(),
    dataDir: process.env.KILONOVA_DATA_DIR || DEFAULT_DATA_DIR,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--cwd') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --cwd');
      opts.cwd = path.resolve(val);
    } else if (arg.startsWith('--cwd=')) {
      opts.cwd = path.resolve(arg.slice('--cwd='.length));
    } else if (arg === '--data-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --data-dir');
      opts.dataDir = path.resolve(val);
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = path.resolve(arg.slice('--data-dir='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown hook option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  opts.client = positional[0] || null;
  opts.event = positional[1] || null;
  return opts;
}

function parseInstallArgs(argv) {
  const opts = {
    target: 'all',
    dryRun: true,
    uninstall: false,
    dataDir: process.env.KILONOVA_DATA_DIR || DEFAULT_DATA_DIR,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--apply') {
      opts.dryRun = false;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--uninstall') {
      opts.uninstall = true;
    } else if (arg === '--data-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --data-dir');
      opts.dataDir = path.resolve(val);
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = path.resolve(arg.slice('--data-dir='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown install option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 0) {
    opts.target = positional[0];
  }
  return opts;
}

async function readStdinSafe(timeoutMs = 250) {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    let receivedAny = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onEnd);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk) => {
      receivedAny = true;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => finish();

    const timer = setTimeout(() => {
      if (!receivedAny) finish();
    }, timeoutMs);
    timer.unref?.();

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onEnd);
    process.stdin.resume();
  });
}

function openUrlInBrowser(url) {
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
  } catch {
    // Non-fatal if browser cannot be opened
  }
}

async function runMcpSubcommand(argv) {
  const opts = parseMcpArgs(argv);
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const mod = await import('../src/mcp/server.js');
  await mod.startMcpServer({ dataDir: opts.dataDir });
}

async function runHookSubcommand(argv) {
  const opts = parseHookArgs(argv);
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (!opts.client || !opts.event) {
    throw new Error('Usage: kilonova hook <agy|codex> <session-start|pre-invocation|user-prompt|stop> [--cwd <path>]');
  }
  const stdinText = await readStdinSafe();
  const mod = await import('../src/hooks/runner.js');
  const result = await mod.runHook({
    client: opts.client,
    event: opts.event,
    cwd: opts.cwd,
    dataDir: opts.dataDir,
    stdinText,
  });
  if (result?.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result?.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exit(typeof result?.exitCode === 'number' ? result.exitCode : 0);
}

async function runInstallSubcommand(argv) {
  const opts = parseInstallArgs(argv);
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const mod = await import('../src/installer.js');
  const result = await mod.runInstall({
    target: opts.target,
    dryRun: opts.dryRun,
    uninstall: opts.uninstall,
    kilonovaRoot: KILONOVA_ROOT,
    dataDir: opts.dataDir,
  });
  const out = result?.stdout ?? result?.output ?? result?.summary;
  if (typeof out === 'string' && out.length > 0) {
    process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
  }
  if (typeof result?.stderr === 'string' && result.stderr.length > 0) {
    process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
  }
  process.exit(typeof result?.exitCode === 'number' ? result.exitCode : 0);
}

function parseDoctorArgs(argv) {
  const opts = {
    dataDir: process.env.KILONOVA_DATA_DIR || DEFAULT_DATA_DIR,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--data-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --data-dir');
      opts.dataDir = path.resolve(val);
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = path.resolve(arg.slice('--data-dir='.length));
    } else {
      throw new Error(`Unknown doctor option: ${arg}`);
    }
  }
  return opts;
}

function parseExportArgs(argv) {
  const opts = {
    roomId: null,
    outFile: null,
    limit: 0,
    dataDir: process.env.KILONOVA_DATA_DIR || DEFAULT_DATA_DIR,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--out' || arg === '-o') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --out');
      opts.outFile = path.resolve(val);
    } else if (arg.startsWith('--out=')) {
      opts.outFile = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--limit') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val <= 0) throw new Error('Invalid --limit value');
      opts.limit = val;
    } else if (arg.startsWith('--limit=')) {
      const val = Number(arg.slice('--limit='.length));
      if (!Number.isInteger(val) || val <= 0) throw new Error('Invalid --limit value');
      opts.limit = val;
    } else if (arg === '--data-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --data-dir');
      opts.dataDir = path.resolve(val);
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = path.resolve(arg.slice('--data-dir='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown export option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  opts.roomId = positional[0] || null;
  return opts;
}

async function runDoctorSubcommand(argv) {
  const opts = parseDoctorArgs(argv);
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const mod = await import('../src/doctor.js');
  const result = await mod.runDoctor({ dataDir: opts.dataDir });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(result.summary);
  }
  process.exit(result.exitCode);
}

async function runExportSubcommand(argv) {
  const opts = parseExportArgs(argv);
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (!opts.roomId) {
    throw new Error('Usage: kilonova export <roomId> [--out <file>] [--limit <n>] [--data-dir <path>]');
  }
  const mod = await import('../src/export.js');
  const result = await mod.exportRoomMarkdown(opts.roomId, {
    dataDir: opts.dataDir,
    limit: opts.limit,
    outFile: opts.outFile,
  });
  if (result.outFile) {
    process.stdout.write(`Exported "${result.roomName}" (${result.messageCount} message(s)) to ${result.outFile}\n`);
  } else {
    process.stdout.write(result.markdown);
  }
  process.exit(0);
}

async function runWebServer(argv) {
  const opts = parseWebArgs(argv);
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (opts.version) {
    console.log(`kilonova v${PACKAGE_VERSION}`);
    process.exit(0);
  }

  const app = await createKilonovaServer({
    port: opts.port,
    host: opts.host,
    dataDir: opts.dataDir,
  });

  const { url } = await app.start();
  const clis = await app.orchestrator.getCliInfo();

  const agyLabel = clis.agy?.found ? `✓ ${clis.agy.path}` : '✗ not found';
  const codexLabel = clis.codex?.found ? `✓ ${clis.codex.path}` : '✗ not found';

  console.log('');
  console.log(`  ✦ Kilonova v${app.version}`);
  console.log(`  Web UI   : ${url}`);
  console.log(`  Data Dir : ${app.store.dataDir}`);
  console.log(`  agy      : ${agyLabel}`);
  console.log(`  codex    : ${codexLabel}`);
  console.log('');

  if (opts.openBrowser) {
    openUrlInBrowser(url);
  }

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[Kilonova] Received ${signal}, shutting down cleanly...`);
    await app.stop();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function main() {
  const argv = process.argv.slice(2);
  const subcommand = argv[0];

  if (subcommand === 'mcp') {
    await runMcpSubcommand(argv.slice(1));
    return;
  }
  if (subcommand === 'hook') {
    await runHookSubcommand(argv.slice(1));
    return;
  }
  if (subcommand === 'install') {
    await runInstallSubcommand(argv.slice(1));
    return;
  }
  if (subcommand === 'doctor') {
    await runDoctorSubcommand(argv.slice(1));
    return;
  }
  if (subcommand === 'export') {
    await runExportSubcommand(argv.slice(1));
    return;
  }

  await runWebServer(argv);
}

main().catch((err) => {
  console.error(`[Kilonova] ${err?.message || err}`);
  process.exit(1);
});
