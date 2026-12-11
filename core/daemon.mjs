#!/usr/bin/env node
/**
 * Anti-Claude — core/daemon.mjs
 * Self-contained, zero-dependency CDP runtime & SQLite metrics daemon for Google Antigravity Desktop (Node.js >= 22).
 *
 * Modes:
 *   node core/daemon.mjs [--user-dir <dir>]          Continuous background daemon (2.5s heartbeat + instant hot-reload)
 *   node core/daemon.mjs --once [--user-dir <dir>]   Single injection pass then exit 0
 *   node core/daemon.mjs --verify-once               Inject & verify DOM styles on live Antigravity window, print JSON
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HOME = os.homedir();

/* Optional built-in node:sqlite (Node >= 22.5 / unflagged in >= 22.13) */
let DatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync } = req('node:sqlite'));
} catch {}

/* CLI arguments */
const argv = process.argv.slice(2);
const VERIFY_ONCE = argv.includes('--verify-once');
const RUN_ONCE = VERIFY_ONCE || argv.includes('--once');
const NO_CDP_BOOTSTRAP = process.env.ANTI_CLAUDE_NO_CDP_BOOTSTRAP === '1';

function resolveArgValue(flag) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1];
  return null;
}

const STATE_DIR = path.resolve(
  process.env.ANTI_CLAUDE_STATE_DIR || path.join(HOME, '.gemini', 'antigravity', 'anti-claude')
);
const USER_DIR = path.resolve(
  resolveArgValue('--user-dir') || process.env.ANTI_CLAUDE_USER_DIR || path.join(STATE_DIR, 'user')
);
const PID_FILE = path.join(STATE_DIR, 'daemon.pid');
const UI_PREFS_FILE = path.join(STATE_DIR, 'ui-prefs.json');
const UPGRADE_STATUS_FILE = path.join(STATE_DIR, 'upgrade-status.json');
const UPDATE_CHECK_CACHE_FILE = path.join(STATE_DIR, 'update-check.json');
const DAEMON_LABEL = 'com.antigravity.anti-claude.daemon';
const BASE_CONFIG_FILE = path.join(STATE_DIR, 'base', 'config.json');
const CORE_BASE_CSS_FILE = path.join(__dirname, 'base.css');
const CORE_I18N_FILE = path.join(__dirname, 'i18n.json');
const CORE_RUNTIME_FILE = path.join(__dirname, 'runtime.js');
const PKG_FILE = path.join(REPO_ROOT, 'package.json');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DB_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i;
const PROJECT_RULE_BEGIN = '<!-- BEGIN anti-claude-project -->';
const PROJECT_RULE_END = '<!-- END anti-claude-project -->';
const PROJECT_META_REL = path.join('.anti-claude', 'project-context.json');
const PROJECT_FILES_REL = path.join('.anti-claude', 'files');
const SIDECARS_DIR = path.resolve(
  process.env.ANTI_CLAUDE_SIDECARS_DIR || path.join(HOME, '.gemini', 'config', 'sidecars')
);
const NATIVE_PROJECTS_DIR = path.resolve(
  process.env.ANTI_CLAUDE_NATIVE_PROJECTS_DIR || path.join(HOME, '.gemini', 'config', 'projects')
);
const GLOBAL_SKILLS_DIR = path.resolve(
  process.env.ANTI_CLAUDE_SKILLS_DIR || path.join(HOME, '.gemini', 'config', 'skills')
);
const GLOBAL_AGENTS_DIR = path.resolve(
  process.env.ANTI_CLAUDE_AGENTS_DIR || path.join(HOME, '.gemini', 'config', 'agents')
);
const RESERVED_AGENT_NAMES = new Set(['self', 'browser', 'research', 'deepagent', 'review-agent', 'image-generator']);
const ALLOWED_AGENT_TOOLS = ['read_file', 'edit_file', 'write_file', 'run_command', 'manage_task', 'search_web'];
const ALLOWED_UI_MODULE_KEYS = new Set([
  'antiClaudeEnabled',
  'i18n',
  'metrics',
  'composerWaxSeal',
  'deadlockHealer',
  'coldBootHealer',
  'zoomShortcuts',
  'customCss',
  'customJs',
  'claudeUxStepUnfold',
  'claudeUxTurnEndFold',
  'claudeUxCollapseAnimation',
  'claudeUxRunningTimer',
  'claudeUxContextRing',
  'claudeUxModelMenu',
  'claudeUxInlineUndo',
  'claudeUxLongPasteAttach',
  'claudeUxFolderStatus',
  'claudeUxRecentSection',
  'claudeUxProjects',
  'claudeUxHideSidebarProjects',
  'claudeUxCustomizations',
  'claudeUxCodeFold',
  'claudeUxFileReveal',
  'claudeUxOverviewPanel',
  'claudeUxFileCards'
]);
const VALID_CJK_SCALES = new Set(['94.5', '95', '100']);
const LONG_PASTE_MIN_CHARS = 1000;
const LONG_PASTE_MAX_CHARS = 8000;
function normalizeLongPasteThreshold(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.min(LONG_PASTE_MAX_CHARS, Math.max(LONG_PASTE_MIN_CHARS, Math.round(n)));
}
const INLINE_TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.tsv', '.xml',
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go',
  '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.sql', '.sh', '.zsh',
  '.ini', '.conf', '.cfg', '.tex', '.rtf'
]);
const MAX_INLINE_FILE_BYTES = 12 * 1024;
const MAX_INLINE_TOTAL_BYTES = 18 * 1024;

/* Hermetic unit-test shortcut for `--verify-once` */
if (VERIFY_ONCE && (process.env.ANTI_CLAUDE_FAKE_VERIFY_OK === '1' || process.env.ANTI_CLAUDE_FAKE_VERIFY_OK === '0')) {
  const ok = process.env.ANTI_CLAUDE_FAKE_VERIFY_OK === '1';
  console.log(
    JSON.stringify(
      {
        ok,
        fake: true,
        userDir: USER_DIR,
        themeStyle: { present: ok, length: ok ? 1024 : 0 },
        customStyle: { present: ok, length: ok ? 4096 : 0 },
        live: { reachable: ok, port: ok ? 9222 : null, targets: ok ? 1 : 0 }
      },
      null,
      2
    )
  );
  process.exit(ok ? 0 : 1);
}

/* -------------------------------------------------------------------------- */
/* 1. Single-Instance PID Management                                          */
/* -------------------------------------------------------------------------- */

function readProcessCommandLine(pid) {
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (raw) return raw.replace(/\0+/g, ' ').trim();
    } catch {}
  }
  if (process.platform === 'win32') {
    try {
      return execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
    } catch {
      return '';
    }
  }
  try {
    return execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

export function isOwnDaemonProcess(pid, { commandReader = readProcessCommandLine, killProbe = process.kill } = {}) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  if (num === process.pid) return true;
  try {
    killProbe(num, 0);
  } catch {
    return false;
  }
  const cmd = String(commandReader(num) || '');
  if (!cmd) return false;
  if (/anti-claude[\\/]+core[\\/]+daemon\.mjs|--user-dir\s+[^\s"']*anti-claude/i.test(cmd)) return true;
  try {
    const ownScript = path.resolve(__dirname, 'daemon.mjs').replace(/\\/g, '/').toLowerCase();
    return cmd.replace(/\\/g, '/').toLowerCase().includes(ownScript);
  } catch {
    return false;
  }
}

let pidCleanupBound = false;
function removeOwnPidFile(pidFile = PID_FILE) {
  try {
    if (!fs.existsSync(pidFile)) return;
    const owner = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    if (owner === process.pid) {
      fs.rmSync(pidFile, { force: true });
    }
  } catch {}
}

const RELAUNCH_INTENT_FILE = path.join(STATE_DIR, 'relaunch-intent.json');
let activeRelaunchPromise = null;
let wakeMacBootstrap = null;
let shuttingDown = false;

export function claimPidFile({
  pidFile = PID_FILE,
  stateDir = STATE_DIR,
  runOnce = RUN_ONCE,
  isDaemonFn = isOwnDaemonProcess,
  killFn = process.kill,
  bindExit = true
} = {}) {
  if (runOnce) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    if (fs.existsSync(pidFile)) {
      const prevPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      if (prevPid > 0 && prevPid !== process.pid && isDaemonFn(prevPid)) {
        try {
          killFn(prevPid, 'SIGTERM');
        } catch {}
      }
    }
    fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
    if (bindExit && !pidCleanupBound && pidFile === PID_FILE) {
      pidCleanupBound = true;
      process.on('exit', () => removeOwnPidFile(PID_FILE));
      for (const sig of ['SIGTERM', 'SIGINT']) {
        process.on(sig, () => {
          if (shuttingDown) return;
          shuttingDown = true;
          const finish = () => {
            removeOwnPidFile(PID_FILE);
            process.exit(0);
          };
          if (activeRelaunchPromise) {
            Promise.race([activeRelaunchPromise, new Promise((r) => setTimeout(r, 6000))]).finally(finish);
          } else {
            finish();
          }
        });
      }
    }
  } catch {}
}

export function checkPidOwnership({
  pidFile = PID_FILE,
  stateDir = STATE_DIR,
  runOnce = RUN_ONCE,
  isDaemonFn = isOwnDaemonProcess,
  onSuperseded = null
} = {}) {
  if (runOnce) return 'once';
  try {
    if (!fs.existsSync(pidFile)) {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
      return 'reclaimed_missing';
    }
    const owner = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    if (owner === process.pid) return 'owned';
    if (owner > 0 && isDaemonFn(owner)) {
      if (typeof onSuperseded === 'function') {
        onSuperseded(owner);
        return 'superseded';
      }
      /* A newer verified daemon took over PID_FILE; exit cleanly */
      for (const [, entry] of attachedTargets.entries()) {
        try {
          entry.ws.close();
        } catch {}
      }
      process.exit(0);
    }
    /* Stale or reused non-daemon PID: reclaim ownership rather than exiting */
    fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
    return 'reclaimed_stale';
  } catch {
    return 'error';
  }
}

/* -------------------------------------------------------------------------- */
/* 2. Cross-Platform Endpoint Discovery & macOS 2.33+ Cold-Boot Bootstrap     */
/* -------------------------------------------------------------------------- */

function isWsl() {
  if (process.platform !== 'linux') return false;
  try {
    return /microsoft|wsl/i.test(os.release()) || fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop');
  } catch {
    return false;
  }
}

function isUncPath(p) {
  const s = String(p || '');
  return s.startsWith('\\\\') || s.startsWith('//') || s.startsWith('/mnt/');
}

let wslGeminiCache = { at: 0, dirs: [], wslMissing: false };
const SAFE_WSL_DISTRO_RE = /^[a-zA-Z0-9._-]+$/;

export function discoverWslGeminiDirs({ force = false } = {}) {
  const envRaw = String(process.env.ANTI_CLAUDE_WSL_GEMINI_DIR || '').trim();
  if (envRaw) {
    return envRaw
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter((s) => {
        if (!s) return false;
        try {
          const st = fs.statSync(s, { throwIfNoEntry: false });
          return Boolean(st && st.isDirectory());
        } catch {
          return false;
        }
      });
  }
  if (process.platform !== 'win32') return [];
  const now = Date.now();
  const ttl = wslGeminiCache.wslMissing ? 300000 : wslGeminiCache.dirs.length > 0 ? 30000 : 15000;
  if (!force && wslGeminiCache.at > 0 && now - wslGeminiCache.at < ttl) {
    return wslGeminiCache.dirs;
  }
  const found = [];
  const seen = new Set();
  const addCandidate = (dirPath) => {
    const key = dirPath.toLowerCase();
    if (seen.has(key)) return;
    try {
      const st = fs.statSync(dirPath, { throwIfNoEntry: false });
      if (!st || !st.isDirectory()) return;
      const convSt = fs.statSync(path.join(dirPath, 'antigravity', 'conversations'), { throwIfNoEntry: false });
      const cfgSt = fs.statSync(path.join(dirPath, 'config'), { throwIfNoEntry: false });
      if (!convSt?.isDirectory() && !cfgSt?.isDirectory()) return;
      seen.add(key);
      found.push({ dir: dirPath, score: convSt ? convSt.mtimeMs : cfgSt ? cfgSt.mtimeMs : 0 });
    } catch {}
  };
  let wslMissing = false;
  try {
    /* Query only running distros so stopped distros are never cold-booted or stalled on UNC access */
    const buf = execFileSync('wsl.exe', ['-l', '-q', '--running'], { timeout: 2500, windowsHide: true });
    const txt = buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8');
    const distros = txt
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((s) => s.replace(/\0/g, '').trim())
      .filter((s) => s && SAFE_WSL_DISTRO_RE.test(s) && !/^docker-desktop/i.test(s));
    for (const distro of distros) {
      const uncBases = [`\\\\wsl.localhost\\${distro}`, `\\\\wsl$\\${distro}`];
      let matchedBase = '';
      for (const base of uncBases) {
        try {
          const st = fs.statSync(base, { throwIfNoEntry: false });
          if (st && st.isDirectory()) {
            matchedBase = base;
            break;
          }
        } catch {}
      }
      if (!matchedBase) continue;
      const homeRoot = path.join(matchedBase, 'home');
      try {
        const users = fs.readdirSync(homeRoot, { withFileTypes: true });
        for (const u of users) {
          if (!u.isDirectory() || u.name.startsWith('.')) continue;
          addCandidate(path.join(homeRoot, u.name, '.gemini'));
        }
      } catch {}
      addCandidate(path.join(matchedBase, 'root', '.gemini'));
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') wslMissing = true;
  }
  found.sort((a, b) => b.score - a.score);
  const dirs = found.map((x) => x.dir);
  wslGeminiCache = { at: now, dirs, wslMissing };
  return dirs;
}

function discoverWslConversationsDirs() {
  const out = [];
  for (const gDir of discoverWslGeminiDirs()) {
    const conv = path.join(gDir, 'antigravity', 'conversations');
    try {
      const st = fs.statSync(conv, { throwIfNoEntry: false });
      if (st && st.isDirectory()) out.push(conv);
    } catch {}
  }
  return out;
}

export function resolveConversationDirForCascade(cascadeId, conversationsDirOrList) {
  const dirs = (Array.isArray(conversationsDirOrList) ? conversationsDirOrList : [conversationsDirOrList])
    .filter((d) => typeof d === 'string' && d.trim());
  if (!dirs.length) return '';
  if (!cascadeId || !UUID_RE.test(cascadeId)) return dirs[0];
  let bestDir = '';
  let bestMtime = -1;
  const seen = new Set();
  for (const dir of dirs) {
    const key = CASE_INSENSITIVE_FS ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    const info = getDbStatByPath(path.join(dir, `${cascadeId}.db`));
    if (info && info.mtimeMs > bestMtime) {
      bestMtime = info.mtimeMs;
      bestDir = dir;
    }
  }
  return bestDir || dirs[0];
}

function discoverEndpoints() {
  const endpoints = [];
  const defaultConvDir = path.join(HOME, '.gemini', 'antigravity', 'conversations');

  if (process.platform === 'darwin') {
    endpoints.push({
      channel: 'darwin',
      portFile: path.join(HOME, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
      fallbackPort: 9222,
      conversationsDir: defaultConvDir
    });
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
    endpoints.push({
      channel: 'win32',
      portFile: path.join(appData, 'Antigravity', 'DevToolsActivePort'),
      fallbackPort: 9222,
      conversationsDir: defaultConvDir
    });
  } else {
    endpoints.push({
      channel: 'linux',
      portFile: path.join(HOME, '.config', 'Antigravity', 'DevToolsActivePort'),
      fallbackPort: 9222,
      conversationsDir: defaultConvDir
    });
    if (isWsl()) {
      try {
        const usersDir = '/mnt/c/Users';
        if (fs.existsSync(usersDir)) {
          for (const u of fs.readdirSync(usersDir)) {
            if (/^(Public|Default|Default User|All Users)$/i.test(u)) continue;
            const winPort = path.join(usersDir, u, 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort');
            if (fs.existsSync(path.dirname(winPort))) {
              const winConv = path.join(usersDir, u, '.gemini', 'antigravity', 'conversations');
              const hasWinConv = fs.existsSync(winConv);
              endpoints.push({
                channel: `wsl:${u}`,
                portFile: winPort,
                fallbackPort: 9222,
                conversationsDir: hasWinConv ? winConv : defaultConvDir,
                extraConversationsDirs: hasWinConv && winConv !== defaultConvDir ? [defaultConvDir] : []
              });
            }
          }
        }
      } catch {}
    }
  }
  return endpoints;
}

function readPort(portFile) {
  try {
    if (!portFile || !fs.existsSync(portFile)) return 0;
    const first = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0];
    const p = parseInt(first, 10);
    return p > 0 && p < 65536 ? p : 0;
  } catch {
    return 0;
  }
}

function hasRecentConversationWalActivity(conversationsDir, withinMs = 15000) {
  try {
    if (!fs.existsSync(conversationsDir)) return false;
    const now = Date.now();
    for (const name of fs.readdirSync(conversationsDir)) {
      if (!name.endsWith('.db-wal')) continue;
      const st = fs.statSync(path.join(conversationsDir, name), { throwIfNoEntry: false });
      if (st && st.size > 0 && now - st.mtimeMs < withinMs) return true;
    }
  } catch {}
  return false;
}

/**
 * Wait for a terminated Antigravity process to exit and release its Electron `SingletonLock`,
 * checking both lock release and replacement processes across bounded retries so delayed lock
 * cleanup (e.g. ~900ms) never leaves the app closed.
 */
export async function waitForMacRelaunchReady({
  targetPid,
  isProcessAlive,
  listMainProcs,
  hasLock,
  tryClearStaleLock = () => false,
  onReadyToOpen,
  nowFn = () => Date.now(),
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  exitTimeoutMs = 8000,
  lockTimeoutMs = 6000,
  pollMs = 120,
  initialSettleMs = 350
}) {
  const exitDeadline = nowFn() + exitTimeoutMs;
  await sleepFn(pollMs);
  while (isProcessAlive(targetPid)) {
    if (nowFn() >= exitDeadline) {
      return { relaunched: false, reason: 'exit_timeout' };
    }
    await sleepFn(pollMs);
  }

  /* Allow launchservicesd ASN teardown to settle, then poll for SingletonLock release or takeover */
  if (initialSettleMs > 0) {
    await sleepFn(initialSettleMs);
  }

  const lockDeadline = nowFn() + lockTimeoutMs;
  while (true) {
    const afterProcs = await listMainProcs();
    if (Array.isArray(afterProcs) && afterProcs.length > 0) {
      return { relaunched: false, reason: 'replaced_by_other_instance' };
    }
    if (!hasLock()) {
      await onReadyToOpen();
      return { relaunched: true };
    }
    if (nowFn() >= lockDeadline) {
      if (tryClearStaleLock(targetPid) && !hasLock()) {
        await onReadyToOpen();
        return { relaunched: true, staleLockCleared: true };
      }
      return { relaunched: false, reason: 'singleton_lock_held' };
    }
    await sleepFn(pollMs);
  }
}

/**
 * Antigravity 2.33.0+ stopped appending `--remote-debugging-port=0` by default in C++.
 * Modifying `/Applications/Antigravity.app` breaks Google's Developer ID code signature
 * and blocks Squirrel.Mac auto-updates. Instead, when a fresh cold launch or in-app restart (`<= 35s` old)
 * starts without `--remote-debugging-port`, gracefully relaunch it with `--args --remote-debugging-port=0`.
 */
function startMacCdpBootstrap() {
  if (process.platform !== 'darwin' || RUN_ONCE || NO_CDP_BOOTSTRAP) return;
  const appDataDir = path.join(HOME, 'Library', 'Application Support', 'Antigravity');
  const portFile = path.join(appDataDir, 'DevToolsActivePort');
  const singletonLock = path.join(appDataDir, 'SingletonLock');
  const convDir = path.join(HOME, '.gemini', 'antigravity', 'conversations');
  const candidateApps = [
    '/Applications/Antigravity.app',
    path.join(HOME, 'Applications', 'Antigravity.app')
  ];
  let busy = false;
  let lastAttemptAt = 0;
  const attemptedPids = new Map();
  let recentAttempts = [];

  const parseEtimeSec = (raw) => {
    const s = String(raw || '').trim();
    let days = 0;
    let rest = s;
    if (s.includes('-')) {
      const [d, r] = s.split('-', 2);
      days = parseInt(d, 10) || 0;
      rest = r;
    }
    const parts = rest.split(':').map((x) => parseInt(x, 10) || 0);
    if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
    return Infinity;
  };

  const parseLaunchExtraArgs = (cmd, mainBin) => {
    const rest = String(cmd || '').slice(mainBin.length).trim();
    if (!rest) return { extraArgs: [], hasCustomProfile: false, hasAmbiguousArgs: false };
    const tokens = rest.split(/\s+/).filter(Boolean);
    const extraArgs = [];
    let hasCustomProfile = false;
    let hasAmbiguousArgs = false;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (/^-psn_/.test(tok)) continue;
      if (/^--remote-debugging-port(?:=|$)/.test(tok)) {
        if (!tok.includes('=') && i + 1 < tokens.length && /^\d+$/.test(tokens[i + 1])) i += 1;
        continue;
      }
      if (/^--(user-data-dir|extensions-dir|profile-directory)(?:=|$)/.test(tok)) {
        hasCustomProfile = true;
        continue;
      }
      if (tok.startsWith('-')) {
        extraArgs.push(tok);
      } else if (fs.existsSync(tok)) {
        extraArgs.push(tok);
      } else {
        /* Space-containing path or non-flag argument that `ps` flattens without quoting */
        hasAmbiguousArgs = true;
      }
    }
    return { extraArgs, hasCustomProfile, hasAmbiguousArgs };
  };

  const parseMainProcesses = (stdout) => {
    const list = [];
    for (const line of String(stdout || '').split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const age = parseEtimeSec(m[2]);
      const cmd = m[3];
      for (const appBundle of candidateApps) {
        const mainBin = path.join(appBundle, 'Contents', 'MacOS', 'Antigravity');
        if (cmd === mainBin || cmd.startsWith(mainBin + ' ')) {
          const argInfo = parseLaunchExtraArgs(cmd, mainBin);
          list.push({
            pid,
            age,
            appBundle,
            hasCdp: cmd.includes('--remote-debugging-port'),
            ...argInfo
          });
          break;
        }
      }
    }
    return list;
  };

  const hasSingletonLock = () => {
    try {
      fs.lstatSync(singletonLock);
      return true;
    } catch {
      return false;
    }
  };

  const tryClearStaleSingletonLock = (expectedDeadPid) => {
    try {
      const linkTarget = fs.readlinkSync(singletonLock);
      const m = String(linkTarget || '').match(/-(\d+)$/);
      if (!m) return false;
      const lockPid = Number(m[1]);
      if (!lockPid) return false;
      if (lockPid !== expectedDeadPid) {
        try {
          process.kill(lockPid, 0);
          return false;
        } catch {}
      }
      fs.rmSync(singletonLock, { force: true });
      return true;
    } catch {
      return false;
    }
  };

  const psEnv = Object.assign({}, process.env);
  delete psEnv.COLUMNS;

  const queryMainProcs = () =>
    new Promise((resolve) => {
      execFile(
        'ps',
        ['-axww', '-o', 'pid=,etime=,command='],
        { timeout: 2500, maxBuffer: 16 * 1024 * 1024, env: psEnv },
        (err, stdout) => {
          resolve(!err && stdout ? parseMainProcesses(stdout) : []);
        }
      );
    });

  const waitPortAndSync = (triesLeft = 40) => {
    if (readPort(portFile) > 0) {
      sync().catch(() => {});
      return;
    }
    if (triesLeft > 0) {
      setTimeout(() => waitPortAndSync(triesLeft - 1), 150).unref();
    }
  };

  const openAppWithRetry = async (appBundle, extraArgs = []) => {
    try {
      fs.rmSync(portFile, { force: true });
    } catch {}
    const launchArgs = [...extraArgs, '--remote-debugging-port=0'];
    const attempts = [
      ['-n', '-a', appBundle, '--args', ...launchArgs],
      ['-n', '-a', appBundle, '--args', ...launchArgs],
      ['-a', appBundle, '--args', ...launchArgs]
    ];
    for (let i = 0; i < attempts.length; i++) {
      const err = await new Promise((resolve) => {
        execFile('/usr/bin/open', attempts[i], { timeout: 10000 }, (e) => resolve(e || null));
      });
      if (!err) {
        waitPortAndSync(40);
        return true;
      }
      console.warn(`[Anti-Claude Daemon] open attempt ${i + 1} failed for ${appBundle}: ${err.message || err}`);
      if (i < attempts.length - 1) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    return false;
  };

  const clearRelaunchIntent = () => {
    try {
      fs.rmSync(RELAUNCH_INTENT_FILE, { force: true });
    } catch {}
  };

  const recoverInterruptedRelaunch = async () => {
    const intent = readJsonOrFallback(RELAUNCH_INTENT_FILE, null);
    if (!intent || typeof intent.startedAt !== 'number') return;
    clearRelaunchIntent();
    if (Date.now() - intent.startedAt > 30000) return;
    const procs = await queryMainProcs();
    if (procs.length > 0) return;
    const bundle =
      (typeof intent.appBundle === 'string' && fs.existsSync(intent.appBundle) && intent.appBundle) ||
      candidateApps.find((p) => fs.existsSync(p)) ||
      candidateApps[0];
    console.log(`[Anti-Claude Daemon] Recovering interrupted relaunch for ${bundle}`);
    await openAppWithRetry(bundle, Array.isArray(intent.extraArgs) ? intent.extraArgs : []);
  };

  let emptyStreak = 0;
  let pollTimer = null;

  const scheduleNext = (delayMs) => {
    if (shuttingDown) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(checkFreshLaunch, delayMs);
    pollTimer.unref?.();
  };

  wakeMacBootstrap = () => {
    emptyStreak = 0;
    if (!busy && !shuttingDown) scheduleNext(750);
  };

  const computeNextDelay = (procs) => {
    if (!activeConfig.enabled || attachedTargets.size > 0) return 15000;
    if (procs.some((p) => p.hasCdp)) return 6000;
    if (procs.length === 0) {
      emptyStreak = Math.min(emptyStreak + 1, 6);
      if (emptyStreak <= 2) return 1200;
      if (emptyStreak <= 4) return 2200;
      return 3500;
    }
    emptyStreak = 0;
    return 750;
  };

  const checkFreshLaunch = () => {
    if (busy || shuttingDown) return;
    rebuildBundleIfNeeded();
    if (!activeConfig.enabled) {
      scheduleNext(15000);
      return;
    }
    if (attachedTargets.size > 0) {
      scheduleNext(15000);
      return;
    }
    const now = Date.now();
    if (now - lastAttemptAt < 2500) {
      scheduleNext(1000);
      return;
    }

    for (const [pid, ts] of attemptedPids.entries()) {
      if (now - ts > 120000) attemptedPids.delete(pid);
    }
    recentAttempts = recentAttempts.filter((ts) => now - ts < 45000);
    if (recentAttempts.length >= 3) {
      scheduleNext(5000);
      return;
    }

    busy = true;
    queryMainProcs().then(async (procs) => {
      let nextDelay = computeNextDelay(procs);
      try {
        if (procs.some((p) => p.hasCdp)) {
          if (readPort(portFile) > 0 && attachedTargets.size === 0) {
            sync().catch(() => {});
          }
          return;
        }

        /* Do not kill newly spawned child/helper processes when an established non-CDP main instance (>35s) already exists */
        if (procs.some((p) => !p.hasCdp && p.age > 35)) {
          nextDelay = 10000;
          return;
        }

        const candidate = procs.find((p) => !p.hasCdp && !attemptedPids.has(p.pid) && p.age <= 35);
        if (!candidate) return;
        /* Avoid killing a process with custom profile/user-data-dir or ambiguous unquoted CLI path args */
        if (candidate.hasCustomProfile || candidate.hasAmbiguousArgs) {
          attemptedPids.set(candidate.pid, Date.now());
          console.log(`[Anti-Claude Daemon] Skipping auto-relaunch for PID ${candidate.pid} (custom launch arguments detected)`);
          return;
        }
        /* Let age=0 processes finish initial startup config writes before sending SIGTERM */
        if (candidate.age < 1) {
          nextDelay = 900;
          return;
        }
        if (candidate.age > 15 && hasRecentConversationWalActivity(convDir, 8000)) return;

        const targetPid = candidate.pid;
        const appBundle = candidate.appBundle || candidateApps.find((p) => fs.existsSync(p)) || candidateApps[0];
        const extraArgs = Array.isArray(candidate.extraArgs) ? candidate.extraArgs : [];
        const startTs = Date.now();
        lastAttemptAt = startTs;
        attemptedPids.set(targetPid, startTs);
        recentAttempts.push(startTs);
        console.log(
          `[Anti-Claude Daemon] Relaunching fresh Antigravity (PID ${targetPid}, age=${candidate.age}s) with --remote-debugging-port=0`
        );

        const doRelaunch = async () => {
          try {
            writeAtomicUtf8(
              RELAUNCH_INTENT_FILE,
              `${JSON.stringify({ targetPid, appBundle, extraArgs, startedAt: Date.now() })}\n`
            );
          } catch {}

          try {
            process.kill(targetPid, 'SIGTERM');
          } catch {
            clearRelaunchIntent();
            return;
          }

          const isPidAlive = (pid) => {
            try {
              process.kill(pid, 0);
              return true;
            } catch {
              return false;
            }
          };

          let outcome = await waitForMacRelaunchReady({
            targetPid,
            isProcessAlive: isPidAlive,
            listMainProcs: queryMainProcs,
            hasLock: hasSingletonLock,
            tryClearStaleLock: tryClearStaleSingletonLock,
            onReadyToOpen: () => openAppWithRetry(appBundle, extraArgs)
          });

          if (!outcome.relaunched && outcome.reason === 'exit_timeout') {
            /* Grace re-check in case SIGTERM completed right after timeout */
            await new Promise((r) => setTimeout(r, 1500));
            if (!isPidAlive(targetPid)) {
              const lingering = await queryMainProcs();
              if (lingering.length === 0) {
                if (hasSingletonLock()) tryClearStaleSingletonLock(targetPid);
                if (!hasSingletonLock()) {
                  await openAppWithRetry(appBundle, extraArgs);
                  outcome = { relaunched: true, lateExitRecovered: true };
                }
              }
            }
          } else if (!outcome.relaunched && outcome.reason === 'singleton_lock_held') {
            await new Promise((r) => setTimeout(r, 1500));
            const lingering = await queryMainProcs();
            if (lingering.length === 0 && tryClearStaleSingletonLock(targetPid) && !hasSingletonLock()) {
              await openAppWithRetry(appBundle, extraArgs);
              outcome = { relaunched: true, staleLockCleared: true };
            }
          }

          clearRelaunchIntent();
          if (!outcome.relaunched) {
            console.warn(
              `[Anti-Claude Daemon] Relaunch did not complete for PID ${targetPid} (reason=${outcome.reason || 'unknown'})`
            );
          }
        };

        activeRelaunchPromise = doRelaunch().finally(() => {
          activeRelaunchPromise = null;
        });
        await activeRelaunchPromise;
        nextDelay = 1200;
      } finally {
        busy = false;
        scheduleNext(nextDelay);
      }
    });
  };

  recoverInterruptedRelaunch()
    .catch(() => {})
    .finally(() => checkFreshLaunch());
}

/* -------------------------------------------------------------------------- */
/* 3. Config & Bundle Hot-Reload Compiler                                     */
/* -------------------------------------------------------------------------- */

function statSig(p) {
  try {
    const st = fs.statSync(p, { throwIfNoEntry: false });
    return st ? `${st.size}:${Math.floor(st.mtimeMs)}` : 'missing';
  } catch {
    return 'missing';
  }
}

function readTextOrEmpty(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

function readJsonOrFallback(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

let lastBundleFilesSig = '';
let cachedRuntimeTemplate = '';
let cachedBootPayloadBase = null;
let cachedBundleHash = '';
let cachedVersion = '3.0.2';
let activeConfig = {
  enabled: true,
  contextLimit: 256000,
  contextLimitOverride: 0,
  modules: {},
  endpoints: []
};

function sanitizeUiPrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const modules = {};
  if (raw.modules && typeof raw.modules === 'object' && !Array.isArray(raw.modules)) {
    for (const [k, v] of Object.entries(raw.modules)) {
      if (ALLOWED_UI_MODULE_KEYS.has(k) && typeof v === 'boolean') {
        modules[k] = v;
      }
    }
  }
  const patchModules = {};
  if (raw.patchModules && typeof raw.patchModules === 'object' && !Array.isArray(raw.patchModules)) {
    for (const [k, v] of Object.entries(raw.patchModules)) {
      if (ALLOWED_UI_MODULE_KEYS.has(k) && typeof v === 'boolean') {
        patchModules[k] = v;
      }
    }
  }
  const rawScale = String(raw.cjkFontScale ?? '').trim().replace(/%$/, '');
  const cjkFontScale = VALID_CJK_SCALES.has(rawScale) ? rawScale : null;
  const longPasteThreshold = normalizeLongPasteThreshold(raw.longPasteThreshold);
  const uiState = {};
  if (raw.uiState && typeof raw.uiState === 'object' && !Array.isArray(raw.uiState)) {
    if (typeof raw.uiState.recentCollapsed === 'boolean') {
      uiState.recentCollapsed = raw.uiState.recentCollapsed;
    }
    if (typeof raw.uiState.unifiedRecentCollapsed === 'boolean') {
      uiState.unifiedRecentCollapsed = raw.uiState.unifiedRecentCollapsed;
    }
  }
  const updatedAt = Number(raw.updatedAt) > 0 ? Math.floor(Number(raw.updatedAt)) : 0;
  return { modules, patchModules, cjkFontScale, longPasteThreshold, uiState, updatedAt };
}

function resolveEffectiveUserConfig(userConfigFile, rawCfg) {
  const baseObj = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg) ? rawCfg : {};
  const prefs = sanitizeUiPrefs(readJsonOrFallback(UI_PREFS_FILE, null));
  if (!prefs) return baseObj;

  let manualConfigNewer = false;
  if (prefs.updatedAt > 0) {
    try {
      const st = fs.statSync(userConfigFile, { throwIfNoEntry: false });
      if (st && st.mtimeMs > prefs.updatedAt + 500) {
        const userRaw = readTextOrEmpty(userConfigFile);
        const baseRaw = readTextOrEmpty(BASE_CONFIG_FILE);
        if (userRaw && userRaw !== baseRaw) {
          manualConfigNewer = true;
        }
      }
    } catch {}
  }

  const rawMods = baseObj.modules && typeof baseObj.modules === 'object' ? baseObj.modules : {};
  const mergedModules = manualConfigNewer
    ? Object.assign({}, prefs.modules, rawMods)
    : Object.assign({}, rawMods, prefs.modules);
  const mergedUiState = Object.assign(
    {},
    baseObj.uiState && typeof baseObj.uiState === 'object' ? baseObj.uiState : {},
    prefs.uiState
  );
  const out = Object.assign({}, baseObj, {
    modules: mergedModules,
    uiState: mergedUiState,
    uiPrefsUpdatedAt: prefs.updatedAt || Date.now()
  });
  if (prefs.cjkFontScale && (!manualConfigNewer || !baseObj.cjkFontScale)) {
    out.cjkFontScale = prefs.cjkFontScale;
  }
  if (prefs.longPasteThreshold !== null && (!manualConfigNewer || baseObj.longPasteThreshold == null)) {
    out.longPasteThreshold = prefs.longPasteThreshold;
  }
  return out;
}

export function saveUiPrefs(payload) {
  const cur = sanitizeUiPrefs(readJsonOrFallback(UI_PREFS_FILE, null)) || {
    modules: {},
    cjkFontScale: null,
    longPasteThreshold: null,
    uiState: {},
    updatedAt: 0
  };
  const incoming = sanitizeUiPrefs(payload) || {
    modules: {},
    patchModules: {},
    cjkFontScale: null,
    longPasteThreshold: null,
    uiState: {},
    updatedAt: 0
  };
  const hasPatch = Object.keys(incoming.patchModules || {}).length > 0;
  if (!hasPatch && cur.updatedAt > 0 && incoming.updatedAt > 0 && incoming.updatedAt < cur.updatedAt) {
    return {
      ok: true,
      staleIgnored: true,
      updatedAt: cur.updatedAt,
      modules: cur.modules,
      cjkFontScale: cur.cjkFontScale || null,
      longPasteThreshold: cur.longPasteThreshold ?? null,
      uiState: cur.uiState
    };
  }
  const updatedAt = Math.max(Date.now(), cur.updatedAt + 1, incoming.updatedAt);
  const nextLongPasteThreshold =
    incoming.longPasteThreshold !== null ? incoming.longPasteThreshold : cur.longPasteThreshold;
  const nextModules = hasPatch
    ? Object.assign({}, cur.modules, incoming.patchModules)
    : Object.assign({}, cur.modules, incoming.modules);
  const next = {
    schema: 1,
    updatedAt,
    modules: nextModules,
    ...(incoming.cjkFontScale || cur.cjkFontScale
      ? { cjkFontScale: incoming.cjkFontScale || cur.cjkFontScale }
      : {}),
    ...(nextLongPasteThreshold !== null ? { longPasteThreshold: nextLongPasteThreshold } : {}),
    uiState: Object.assign({}, cur.uiState, incoming.uiState)
  };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  writeAtomicUtf8(UI_PREFS_FILE, `${JSON.stringify(next, null, 2)}\n`);
  return {
    ok: true,
    updatedAt,
    modules: next.modules,
    cjkFontScale: next.cjkFontScale || null,
    longPasteThreshold: next.longPasteThreshold ?? null,
    uiState: next.uiState
  };
}

function rebuildBundleIfNeeded() {
  const userConfigFile = path.join(USER_DIR, 'config.json');
  const userCssFile = path.join(USER_DIR, 'custom.css');
  const userJsFile = path.join(USER_DIR, 'custom.js');
  const userI18nFile = path.join(USER_DIR, 'i18n.override.json');

  const filesSig = [
    statSig(PKG_FILE),
    statSig(CORE_BASE_CSS_FILE),
    statSig(CORE_I18N_FILE),
    statSig(CORE_RUNTIME_FILE),
    statSig(userConfigFile),
    statSig(UI_PREFS_FILE),
    statSig(userCssFile),
    statSig(userJsFile),
    statSig(userI18nFile)
  ].join('|');

  const endpoints = discoverEndpoints();
  activeConfig.endpoints = endpoints;

  if (filesSig === lastBundleFilesSig && cachedBootPayloadBase) {
    return false;
  }
  lastBundleFilesSig = filesSig;

  const pkg = readJsonOrFallback(PKG_FILE, {});
  cachedVersion = pkg?.version ? `anti-claude-${pkg.version}` : 'anti-claude-3.0.2';

  const diskCfg = readJsonOrFallback(userConfigFile, {});
  const rawCfg = resolveEffectiveUserConfig(userConfigFile, diskCfg);
  const enabled = rawCfg?.enabled !== false;
  const modules = Object.assign(
    {
      antiClaudeEnabled: true,
      i18n: false,
      metrics: true,
      zoomShortcuts: true,
      customCss: true,
      customJs: true
    },
    rawCfg?.modules || {}
  );
  const themeVars = rawCfg?.themeVars && typeof rawCfg.themeVars === 'object' ? rawCfg.themeVars : {};
  const darkThemeVars = rawCfg?.darkThemeVars && typeof rawCfg.darkThemeVars === 'object' ? rawCfg.darkThemeVars : {};

  const coreDict = readJsonOrFallback(CORE_I18N_FILE, {});
  const overrideDict = readJsonOrFallback(userI18nFile, {});
  const mergedDict = Object.assign({}, coreDict, overrideDict);
  delete mergedDict._comment;

  const baseCss = readTextOrEmpty(CORE_BASE_CSS_FILE);
  const customCss = readTextOrEmpty(userCssFile);
  const customJs = readTextOrEmpty(userJsFile);
  cachedRuntimeTemplate = readTextOrEmpty(CORE_RUNTIME_FILE);

  activeConfig = {
    enabled,
    contextLimit: Number(rawCfg?.contextLimit) > 0 ? Number(rawCfg.contextLimit) : 256000,
    contextLimitOverride: Number(rawCfg?.contextLimitOverride) > 0 ? Number(rawCfg.contextLimitOverride) : 0,
    modules,
    endpoints
  };

  cachedBootPayloadBase = {
    version: cachedVersion,
    platform: process.platform,
    enabled,
    config: rawCfg || {},
    modules,
    themeVars,
    darkThemeVars,
    cssText: baseCss,
    customCss,
    customJs,
    dict: mergedDict
  };

  cachedBundleHash = crypto
    .createHash('sha1')
    .update(JSON.stringify(cachedBootPayloadBase))
    .update(cachedRuntimeTemplate)
    .digest('hex')
    .slice(0, 12);

  return true;
}

function buildRuntimeScript(hostThemeMode = null, rpcToken = '', rpcSessionId = '') {
  if (!cachedRuntimeTemplate || !cachedBootPayloadBase) return '';
  const extra = {};
  if (hostThemeMode) extra.hostThemeMode = hostThemeMode;
  if (rpcToken) extra.rpcToken = rpcToken;
  if (rpcSessionId) extra.rpcSessionId = rpcSessionId;
  const payload = Object.keys(extra).length > 0 ? Object.assign({}, cachedBootPayloadBase, extra) : cachedBootPayloadBase;
  return cachedRuntimeTemplate.replace('(__AG_BOOT_PAYLOAD__);', () => `(${JSON.stringify(payload)});`);
}

/* -------------------------------------------------------------------------- */
/* 4. Read-Only SQLite & Protobuf Conversation Metrics Engine                 */
/* -------------------------------------------------------------------------- */

function parseProto(buf) {
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf || []);
  const out = new Map();
  let pos = 0;
  const len = bytes.length;

  const readVarint = () => {
    let result = 0;
    let shift = 0;
    while (pos < len) {
      const b = bytes[pos++];
      result += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) return result;
      shift += 7;
      if (shift > 53) {
        while (pos < len && (bytes[pos++] & 0x80) !== 0) {}
        return result;
      }
    }
    return result;
  };

  while (pos < len) {
    const tag = readVarint();
    if (!tag) break;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      out.set(fieldNo, readVarint());
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 2) {
      const subLen = readVarint();
      if (subLen < 0 || pos + subLen > len) break;
      out.set(fieldNo, bytes.subarray(pos, pos + subLen));
      pos += subLen;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}

function readUtf8(val) {
  if (!(val instanceof Uint8Array)) return '';
  return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('utf8');
}

function fmtTok(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function fmtNum(n) {
  return Math.round(Number(n) || 0).toLocaleString('en-US');
}

function formatContextCeiling(tokens) {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  return `${Math.round(tokens / 1_000)}k`;
}

function getDbStatByPath(dbPath) {
  try {
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walSig = wst ? `${wst.size}:${Math.floor(wst.mtimeMs)}` : '0:0';
    return {
      dbPath,
      mtimeMs: Math.max(st.mtimeMs, wst ? wst.mtimeMs : 0),
      sig: `${st.size}:${Math.floor(st.mtimeMs)}|${walSig}`
    };
  } catch {
    return null;
  }
}

let tmpSeq = 0;
function withReadOnlyDb(dbPath, timeoutMs, fn) {
  if (!isUncPath(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: timeoutMs });
    try {
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {}
    }
  }
  tmpSeq = (tmpSeq + 1) % 100000;
  const tmpBase = path.join(os.tmpdir(), `ac-wsl-sqlite-${process.pid}-${Date.now()}-${tmpSeq}.db`);
  let tmpDb = null;
  try {
    fs.copyFileSync(dbPath, tmpBase);
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      try {
        fs.copyFileSync(walPath, `${tmpBase}-wal`);
      } catch {}
    }
    tmpDb = new DatabaseSync(tmpBase, { readOnly: true, timeout: timeoutMs });
    return fn(tmpDb);
  } finally {
    try {
      tmpDb?.close();
    } catch {}
    for (const sfx of ['', '-wal', '-shm']) {
      try {
        fs.rmSync(`${tmpBase}${sfx}`, { force: true });
      } catch {}
    }
  }
}

function parseGenMetadataRow(r) {
  const top = parseProto(r.data);
  const chatRaw = top.get(1);
  const chat = chatRaw instanceof Uint8Array ? parseProto(chatRaw) : new Map();
  const usageRaw = chat.get(4);
  const usage = usageRaw instanceof Uint8Array ? parseProto(usageRaw) : new Map();
  const chatStartRaw = chat.get(9);
  const chatStart = chatStartRaw instanceof Uint8Array ? parseProto(chatStartRaw) : new Map();
  const ctxWinRaw = chatStart.get(10);
  const ctxWin = ctxWinRaw instanceof Uint8Array ? parseProto(ctxWinRaw) : new Map();
  const maxCtx = ctxWin.get(4) || 0;
  const ttftRaw = chat.get(11);
  const ttftMap = ttftRaw instanceof Uint8Array ? parseProto(ttftRaw) : new Map();
  const streamRaw = chat.get(12);
  const streamMap = streamRaw instanceof Uint8Array ? parseProto(streamRaw) : new Map();

  const inTok = usage.get(2) || 0;
  const outTok = usage.get(3) || 0;
  const cacheRead = usage.get(5) || 0;
  const thinkTok = usage.get(9) || 0;
  const respTok = usage.get(10) || 0;
  const ttft = (ttftMap.get(1) || 0) + (ttftMap.get(2) || 0) / 1e9;
  const stream = (streamMap.get(1) || 0) + (streamMap.get(2) || 0) / 1e9;

  return {
    idx: r.idx,
    inTok,
    outTok,
    cacheRead,
    ctx: inTok + cacheRead,
    maxCtx,
    thinkTok,
    respTok,
    ttft,
    stream,
    totDur: ttft + stream
  };
}

const lineageCacheByDir = new Map();
const childScalarCache = new Map();
const metricsPayloadCache = new Map();

function setBounded(map, key, val, max = 128) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > max) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function getDescendantIds(cascadeId, conversationsDir) {
  if (!DatabaseSync || !conversationsDir) return [];
  let dirState = lineageCacheByDir.get(conversationsDir);
  if (!dirState) {
    dirState = { dirMtimeMs: -1, nodes: new Map() };
    lineageCacheByDir.set(conversationsDir, dirState);
  }
  const st = fs.statSync(conversationsDir, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) return [];

  if (st.mtimeMs !== dirState.dirMtimeMs) {
    let entries = [];
    try {
      entries = fs.readdirSync(conversationsDir);
    } catch {
      return [];
    }
    const seen = new Set();
    const uncMode = isUncPath(conversationsDir);
    const maxBatchOpens = uncMode ? 6 : 20;
    const candidates = [];
    for (const name of entries) {
      const m = name.match(DB_FILE_RE);
      if (!m) continue;
      const uuid = m[1];
      seen.add(uuid);
      const existing = dirState.nodes.get(uuid);
      if (existing?.hasMeta) continue;
      const dbPath = path.join(conversationsDir, name);
      const info = getDbStatByPath(dbPath);
      if (!info || (existing && existing.sig === info.sig)) continue;
      candidates.push({ uuid, dbPath, info });
    }
    if (uncMode && candidates.length > maxBatchOpens) {
      candidates.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
    }
    let opens = 0;
    const tryNow = Date.now();
    for (const item of candidates) {
      if (opens >= maxBatchOpens) break;
      opens += 1;
      const prevRetry = dirState.nodes.get(item.uuid)?.retryCount || 0;
      try {
        const metaRes = withReadOnlyDb(item.dbPath, 20, (db) => {
          const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
          if (!row?.data) return { hasMeta: false, parentId: '', rootId: '' };
          const meta = parseProto(row.data);
          return {
            hasMeta: true,
            parentId: readUtf8(meta.get(5)).trim(),
            rootId: readUtf8(meta.get(6)).trim()
          };
        });
        dirState.nodes.set(item.uuid, { ...metaRes, sig: item.info.sig, retryCount: metaRes.hasMeta ? 0 : prevRetry + 1, lastTryMs: tryNow });
      } catch {
        dirState.nodes.set(item.uuid, { hasMeta: false, parentId: '', rootId: '', sig: item.info.sig, retryCount: prevRetry + 1, lastTryMs: tryNow });
      }
    }
    for (const id of Array.from(dirState.nodes.keys())) {
      if (!seen.has(id)) dirState.nodes.delete(id);
    }
    if (opens < maxBatchOpens) dirState.dirMtimeMs = st.mtimeMs;
    dirState.lastPendingCheckMs = tryNow;
  } else {
    const nowMs = Date.now();
    if (nowMs - (dirState.lastPendingCheckMs || 0) >= 1500) {
      dirState.lastPendingCheckMs = nowMs;
      let retryOpens = 0;
      for (const [uuid, node] of dirState.nodes.entries()) {
        if (retryOpens >= 6) break;
        if (node.hasMeta || (node.retryCount || 0) >= 8) continue;
        const dbPath = path.join(conversationsDir, `${uuid}.db`);
        const info = getDbStatByPath(dbPath);
        if (!info) continue;
        if (info.sig === node.sig && nowMs - (node.lastTryMs || 0) < 1500) continue;
        retryOpens += 1;
        try {
          const metaRes = withReadOnlyDb(dbPath, 20, (db) => {
            const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
            if (!row?.data) return { hasMeta: false, parentId: '', rootId: '' };
            const meta = parseProto(row.data);
            return {
              hasMeta: true,
              parentId: readUtf8(meta.get(5)).trim(),
              rootId: readUtf8(meta.get(6)).trim()
            };
          });
          dirState.nodes.set(uuid, { ...metaRes, sig: info.sig, retryCount: metaRes.hasMeta ? 0 : (node.retryCount || 0) + 1, lastTryMs: nowMs });
        } catch {
          dirState.nodes.set(uuid, { ...node, sig: info.sig, retryCount: (node.retryCount || 0) + 1, lastTryMs: nowMs });
        }
      }
    }
  }

  const byParent = new Map();
  const direct = new Set();
  for (const [uuid, node] of dirState.nodes.entries()) {
    if (node.parentId) {
      let s = byParent.get(node.parentId);
      if (!s) {
        s = new Set();
        byParent.set(node.parentId, s);
      }
      s.add(uuid);
    }
    if (node.rootId === cascadeId && uuid !== cascadeId) direct.add(uuid);
  }
  const pSet = byParent.get(cascadeId);
  if (pSet) for (const id of pSet) if (id !== cascadeId) direct.add(id);

  const queue = Array.from(direct);
  const visited = new Set(queue);
  for (let i = 0; i < queue.length; i++) {
    const next = byParent.get(queue[i]);
    if (!next) continue;
    for (const id of next) {
      if (id !== cascadeId && !visited.has(id)) {
        visited.add(id);
        queue.push(id);
      }
    }
  }
  return queue.sort();
}

function readChildMetrics(childId, conversationsDir) {
  const dbPath = path.join(conversationsDir, `${childId}.db`);
  const info = getDbStatByPath(dbPath);
  if (!info) return null;
  const cached = childScalarCache.get(dbPath);
  if (cached && cached.sig === info.sig) return cached;
  try {
    const entry = withReadOnlyDb(dbPath, 30, (db) => {
      const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      let calls = 0;
      let totalIn = 0;
      let totalCache = 0;
      let totalOut = 0;
      for (let i = 0; i < rows.length; i++) {
        const p = parseGenMetadataRow(rows[i]);
        if (p.ctx > 0 || p.outTok > 0) {
          calls += 1;
          totalIn += p.inTok;
          totalCache += p.cacheRead;
          totalOut += p.outTok;
        }
      }
      return { sig: info.sig, hasData: calls > 0, calls, totalIn, totalCache, totalOut };
    });
    setBounded(childScalarCache, dbPath, entry, 256);
    return entry;
  } catch {
    return cached || null;
  }
}

function readSubagentSummaries(descendantIds, conversationsDir) {
  if (!DatabaseSync || !Array.isArray(descendantIds) || !descendantIds.length || !conversationsDir) return [];
  const sumDbPath = path.join(path.dirname(conversationsDir), 'conversation_summaries.db');
  const info = getDbStatByPath(sumDbPath);
  if (!info) return [];
  const ids = descendantIds.slice(0, 40).filter((id) => UUID_RE.test(String(id || '')));
  if (!ids.length) return [];
  try {
    return withReadOnlyDb(sumDbPath, 30, (db) => {
      const placeholders = ids.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT conversation_id, title, agent_name, status, not_fully_idle, killed, last_modified_time FROM conversation_summaries WHERE conversation_id IN (${placeholders})`
        )
        .all(...ids);
      return rows.map((row) => ({
        id: String(row.conversation_id || ''),
        title: String(row.title || '').trim(),
        agentName: String(row.agent_name || '').trim(),
        status: String(row.status || '').trim(),
        running: Boolean(
          row &&
            !Number(row.killed) &&
            (Number(row.not_fully_idle) === 1 || /RUNNING|IN_PROGRESS|ACTIVE/i.test(String(row.status || '')))
        ),
        killed: Boolean(Number(row.killed)),
        lastModifiedTime: String(row.last_modified_time || '')
      }));
    });
  } catch {
    return [];
  }
}

export function parseConversationMetrics(cascadeId, conversationsDirOrList) {
  if (!DatabaseSync || !cascadeId || !UUID_RE.test(cascadeId) || !conversationsDirOrList) return null;
  const conversationsDir = resolveConversationDirForCascade(cascadeId, conversationsDirOrList);
  if (!conversationsDir) return null;
  const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
  const statInfo = getDbStatByPath(dbPath);
  if (!statInfo) return { cascadeId, hasData: false };

  const descendantIds = getDescendantIds(cascadeId, conversationsDir);
  const childSigParts = [];
  for (const cid of descendantIds) {
    const cs = getDbStatByPath(path.join(conversationsDir, `${cid}.db`));
    childSigParts.push(`${cid}=${cs ? cs.sig : '0'}`);
  }
  const sumDbStat =
    descendantIds.length > 0
      ? getDbStatByPath(path.join(path.dirname(conversationsDir), 'conversation_summaries.db'))
      : null;
  const compositeSig = `${statInfo.sig}|c:${childSigParts.join(',')}|s:${sumDbStat ? sumDbStat.sig : '0'}|lim:${activeConfig.contextLimitOverride || activeConfig.contextLimit}`;

  const cached = metricsPayloadCache.get(dbPath);
  if (cached && cached.sig === compositeSig) return cached.payload;

  try {
    const dbRes = withReadOnlyDb(dbPath, 150, (db) => {
      const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      if (!rows.length) return { empty: true };
      const userStat = db
        .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS lastIdx FROM steps WHERE step_type = 14')
        .get();
      const lastUserIdx = userStat?.lastIdx ?? -1;
      const userStepsCount = userStat?.cnt ?? 0;
      const turnStat = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 15 AND idx > ?').get(lastUserIdx);
      const rawTurnSteps = turnStat?.cnt ?? 0;
      return { empty: false, rows, userStepsCount, rawTurnSteps };
    });

    if (dbRes.empty) {
      const emptyPayload = { cascadeId, hasData: false, sig: compositeSig };
      setBounded(metricsPayloadCache, dbPath, { sig: compositeSig, payload: emptyPayload }, 64);
      return emptyPayload;
    }

    const valid = [];
    let totalIn = 0;
    let totalCache = 0;
    let totalOut = 0;
    let totalThink = 0;
    let totalResp = 0;
    for (const r of dbRes.rows) {
      const p = parseGenMetadataRow(r);
      totalIn += p.inTok;
      totalCache += p.cacheRead;
      totalOut += p.outTok;
      totalThink += p.thinkTok;
      totalResp += p.respTok;
      if (p.ctx > 0 || p.outTok > 0) valid.push(p);
    }

    if (!valid.length) {
      const emptyPayload = { cascadeId, hasData: false, sig: compositeSig };
      setBounded(metricsPayloadCache, dbPath, { sig: compositeSig, payload: emptyPayload }, 64);
      return emptyPayload;
    }

    let childCount = 0;
    let childCalls = 0;
    let childIn = 0;
    let childCache = 0;
    let childOut = 0;
    for (const cid of descendantIds) {
      const cm = readChildMetrics(cid, conversationsDir);
      if (!cm?.hasData) continue;
      childCount += 1;
      childCalls += cm.calls;
      childIn += cm.totalIn;
      childCache += cm.totalCache;
      childOut += cm.totalOut;
    }

    const turnSlice = dbRes.rawTurnSteps > 0 ? valid.slice(-dbRes.rawTurnSteps) : [];
    const turnSteps = turnSlice.length;
    let turnOut = 0;
    let turnThink = 0;
    let turnResp = 0;
    let turnDur = 0;
    for (const s of turnSlice) {
      turnOut += s.outTok;
      turnThink += s.thinkTok;
      turnResp += s.respTok;
      turnDur += s.totDur;
    }

    const last = valid[valid.length - 1];
    const contextLimitTokens =
      activeConfig.contextLimitOverride > 0
        ? activeConfig.contextLimitOverride
        : last.maxCtx > 0
          ? last.maxCtx
          : activeConfig.contextLimit || 256000;
    const limitStr = formatContextCeiling(contextLimitTokens);

    const rawStreamTps = last.stream >= 0.5 ? last.outTok / last.stream : 0;
    const e2eTps = last.totDur > 0 ? last.outTok / last.totDur : 0;
    const streamRatio = last.totDur > 0 ? last.stream / last.totDur : 0;
    const useStream =
      rawStreamTps > 0 &&
      rawStreamTps <= 600 &&
      (streamRatio >= 0.15 || (last.stream >= 2.0 && rawStreamTps <= 250));
    const displayTps = useStream ? rawStreamTps : e2eTps;
    const ctxPct = Math.round((last.ctx / contextLimitTokens) * 100);
    const ctxClass = ctxPct >= 90 ? 'ag-ctx-crit' : ctxPct >= 75 ? 'ag-ctx-warn' : 'ag-ctx-ok';
    const lastCacheRate = last.ctx > 0 ? ((last.cacheRead / last.ctx) * 100).toFixed(1) : '0.0';
    const sessionCacheRate = totalIn + totalCache > 0 ? ((totalCache / (totalIn + totalCache)) * 100).toFixed(1) : '0.0';
    const remainCtx = Math.max(0, contextLimitTokens - last.ctx);

    const subInlineHtml =
      childCount > 0 ? `<span class="ag-sep">·</span><span class="ag-sub-badge">+${childCount} sub</span>` : '';
    const inlineHtml = [
      `<span>${Math.round(displayTps)} tok/s</span>`,
      `<span class="ag-sep">·</span>`,
      `<span>${useStream ? 'TTFT' : 'Hold'} ${last.ttft.toFixed(1)}s</span>`,
      `<span class="ag-sep">·</span>`,
      `<span>Ctx ${fmtTok(last.ctx)}/${limitStr} <span class="${ctxClass}">(${ctxPct}%)</span></span>`,
      `<span class="ag-sep">·</span>`,
      `<span>Out ${fmtTok(last.outTok)}</span>`,
      subInlineHtml
    ].join('');

    const turnRowHtml =
      turnSteps > 1
        ? `<div class="ag-tt-row"><span class="ag-tt-lbl">本轮合计 (${turnSteps}步)</span><span class="ag-tt-val">输出 ${fmtNum(turnOut)} (思考 ${fmtNum(turnThink)} + 响应 ${fmtNum(turnResp)}) | 耗时 ${turnDur.toFixed(1)}s</span></div>`
        : '';
    const subRowHtml =
      childCount > 0
        ? `<div class="ag-tt-row"><span class="ag-tt-lbl">子 Agent (${childCount})</span><span class="ag-tt-val">${childCalls} 次 · 新增 ${fmtTok(childIn)} + 缓存 ${fmtTok(childCache)} · 输出 ${fmtTok(childOut)}</span></div>`
        : '';
    const combinedOut = totalOut + childOut;
    const outputRowHtml =
      childCount > 0
        ? `<div class="ag-tt-row"><span class="ag-tt-lbl">累计输出量</span><span class="ag-tt-val">总计 ${fmtTok(combinedOut)} (主 ${fmtTok(totalOut)} + 子 ${fmtTok(childOut)})</span></div>`
        : `<div class="ag-tt-row"><span class="ag-tt-lbl">累计输出量</span><span class="ag-tt-val">总计 ${fmtTok(totalOut)} (思考链 ${fmtTok(totalThink)} + 正文/工具 ${fmtTok(totalResp)})</span></div>`;

    const tooltipHtml = [
      `<div class="ag-tt-hdr">本轮最新调用 (Gen #${last.idx + 1})</div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">生成速度</span><span class="ag-tt-val">${useStream ? `流式 ${rawStreamTps.toFixed(1)} tok/s | ` : ''}端到端（含等待） ${e2eTps.toFixed(1)} tok/s</span></div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">响应耗时</span><span class="ag-tt-val">${useStream ? `TTFT ${last.ttft.toFixed(2)}s | 流式 ${last.stream.toFixed(2)}s | 总计 ${last.totDur.toFixed(2)}s` : `等待 ${last.ttft.toFixed(2)}s | 刷出 ${last.stream.toFixed(2)}s | 总计 ${last.totDur.toFixed(2)}s`}</span></div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">当前上下文</span><span class="ag-tt-val">${fmtNum(last.ctx)} (新增 ${fmtNum(last.inTok)} + 缓存 ${fmtNum(last.cacheRead)}, ${lastCacheRate}%)</span></div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">本步输出量</span><span class="ag-tt-val">${fmtNum(last.outTok)} (思考链 ${fmtNum(last.thinkTok)} + 正文/工具 ${fmtNum(last.respTok)})</span></div>`,
      turnRowHtml,
      `<div class="ag-tt-hdr ag-tt-sec">当前会话累计 (${dbRes.userStepsCount} 轮提问 / ${valid.length} 次有效调用)</div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">压缩水位线</span><span class="ag-tt-val">${fmtTok(last.ctx)} / ${limitStr} (${ctxPct}%) · 距压缩余 ${fmtTok(remainCtx)}</span></div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">累计输入量</span><span class="ag-tt-val">新增 ${fmtTok(totalIn)} + 缓存读取 ${fmtTok(totalCache)} (命中率 ${sessionCacheRate}%)</span></div>`,
      subRowHtml,
      outputRowHtml
    ].join('');

    const subSummaryMap = new Map(readSubagentSummaries(descendantIds, conversationsDir).map((s) => [s.id, s]));
    const children = descendantIds.slice(0, 24).map((cid) => {
      const cm = readChildMetrics(cid, conversationsDir);
      const sm = subSummaryMap.get(cid);
      return {
        id: cid,
        title: sm?.title || '',
        agentName: sm?.agentName || '',
        status: sm?.status || '',
        running: Boolean(sm?.running),
        killed: Boolean(sm?.killed),
        calls: cm?.calls || 0,
        outTok: cm?.totalOut || 0
      };
    });
    const stats = {
      ctx: last.ctx,
      cached: last.cacheRead,
      uncached: last.inTok,
      limit: contextLimitTokens,
      limitStr,
      remain: remainCtx,
      pct: ctxPct,
      lastCacheRate: Number(lastCacheRate),
      sessionCacheRate: Number(sessionCacheRate),
      turns: dbRes.userStepsCount,
      calls: valid.length,
      totalThink,
      totalResp,
      totalOut,
      childCount,
      childCalls,
      children
    };

    const payload = { cascadeId, hasData: true, sig: compositeSig, inlineHtml, tooltipHtml, stats };
    setBounded(metricsPayloadCache, dbPath, { sig: compositeSig, payload }, 64);
    return payload;
  } catch {
    return { cascadeId, transientError: true, cachedPayload: cached?.payload || null };
  }
}

/* -------------------------------------------------------------------------- */
/* 4.5 Local Zero-Config Project Context Bridge (AGENTS.md + .anti-claude/)   */
/* -------------------------------------------------------------------------- */

const PROJECTS_REGISTRY_FILE = path.join(STATE_DIR, 'projects-registry.json');

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

function normalizePathForCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

function resolveRealPathBestEffort(absPath) {
  const resolved = path.resolve(String(absPath || ''));
  try {
    return fs.realpathSync(resolved);
  } catch {}
  /* Walk up until an existing ancestor is found, then join the remaining suffix */
  const suffix = [];
  let cur = resolved;
  while (cur && cur !== path.dirname(cur)) {
    try {
      const realBase = fs.realpathSync(cur);
      return suffix.length ? path.join(realBase, ...suffix.reverse()) : realBase;
    } catch {}
    suffix.push(path.basename(cur));
    cur = path.dirname(cur);
  }
  return resolved;
}

function getOsAndCredentialPrefixes() {
  const resolvedHome = path.resolve(HOME);
  const realHome = resolveRealPathBestEffort(resolvedHome);
  const homes = resolvedHome === realHome ? [resolvedHome] : [resolvedHome, realHome];
  const prefixes = [
    STATE_DIR,
    resolveRealPathBestEffort(STATE_DIR),
    '/System',
    '/bin',
    '/sbin',
    '/usr',
    '/etc',
    '/private/etc',
    '/private/var/db',
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)'
  ];
  for (const h of homes) {
    prefixes.push(
      path.join(h, '.ssh'),
      path.join(h, '.gnupg'),
      path.join(h, '.aws'),
      path.join(h, '.kube'),
      path.join(h, '.docker'),
      path.join(h, '.config', 'gh'),
      path.join(h, '.config', 'gcloud'),
      path.join(h, '.gemini', 'antigravity', 'conversations'),
      path.join(h, 'Library', 'Keychains'),
      path.join(h, 'Library', 'Cookies')
    );
  }
  return prefixes;
}

function getBlockedSystemPrefixes() {
  return [
    GLOBAL_SKILLS_DIR,
    resolveRealPathBestEffort(GLOBAL_SKILLS_DIR),
    GLOBAL_AGENTS_DIR,
    resolveRealPathBestEffort(GLOBAL_AGENTS_DIR),
    SIDECARS_DIR,
    resolveRealPathBestEffort(SIDECARS_DIR),
    ...getOsAndCredentialPrefixes()
  ];
}

function matchesBlockedPrefixesOrCredFiles(absPath, blockedPrefixes) {
  if (!absPath || !path.isAbsolute(absPath) || String(absPath).includes('\0')) return true;
  const candidates = [path.resolve(absPath), resolveRealPathBestEffort(absPath)];
  for (const cand of candidates) {
    const normCand = normalizePathForCompare(cand);
    for (const blocked of blockedPrefixes) {
      const normBlocked = normalizePathForCompare(blocked);
      if (normCand === normBlocked || isPathInsideDir(normBlocked, normCand)) return true;
    }
    /* Block common credential/key files directly under HOME or any folder */
    const base = path.basename(cand).toLowerCase();
    if (
      base === '.netrc' ||
      base === '.npmrc' ||
      base === '.pypirc' ||
      base === '.git-credentials' ||
      base === 'credentials.json' ||
      /^client_secret.*\.json$/i.test(base) ||
      base === '.env' ||
      (base.startsWith('.env.') && !/^\.env\.(?:example|sample|template|defaults)$/i.test(base)) ||
      /\.(?:pem|key|p12|pfx|kdbx)$/i.test(base) ||
      base === 'id_rsa' ||
      base === 'id_ed25519' ||
      base === 'id_ecdsa'
    ) {
      return true;
    }
  }
  return false;
}

export function isBlockedOsOrCredentialPath(absPath) {
  return matchesBlockedPrefixesOrCredFiles(absPath, getOsAndCredentialPrefixes());
}

export function isSensitiveSourcePath(absPath) {
  return matchesBlockedPrefixesOrCredFiles(absPath, getBlockedSystemPrefixes());
}

export function isSafeProjectDir(absDir) {
  if (!absDir || !path.isAbsolute(absDir)) return false;
  const resolved = path.resolve(absDir);
  if (path.dirname(resolved) === resolved) return false; // filesystem root
  const realResolved = resolveRealPathBestEffort(resolved);
  if (path.dirname(realResolved) === realResolved) return false;

  const normHome = normalizePathForCompare(HOME);
  const normRealHome = normalizePathForCompare(resolveRealPathBestEffort(HOME));
  for (const cand of [resolved, realResolved]) {
    const normCand = normalizePathForCompare(cand);
    if (normCand === normHome || normCand === normRealHome) return false;
  }
  const blockedPrefixes = getBlockedSystemPrefixes();
  for (const cand of [resolved, realResolved]) {
    const normCand = normalizePathForCompare(cand);
    for (const blocked of blockedPrefixes) {
      const normBlocked = normalizePathForCompare(blocked);
      if (normCand === normBlocked || isPathInsideDir(normBlocked, normCand)) return false;
    }
  }
  return true;
}

function recordManagedProjectDir(dirPath, active = true, registryFile = PROJECTS_REGISTRY_FILE) {
  if (!registryFile) return;
  try {
    const cur = readJsonOrFallback(registryFile, null);
    const list = new Set(Array.isArray(cur?.dirs) ? cur.dirs : []);
    if (active) list.add(dirPath);
    else list.delete(dirPath);
    if (list.size > 0) {
      writeAtomicUtf8(registryFile, `${JSON.stringify({ schema: 1, dirs: [...list] }, null, 2)}\n`);
    } else if (fs.existsSync(registryFile)) {
      fs.rmSync(registryFile, { force: true });
    }
  } catch {}
}

function getRegisteredProjectDirs() {
  const cur = readJsonOrFallback(PROJECTS_REGISTRY_FILE, null);
  return Array.isArray(cur?.dirs) ? cur.dirs.map((d) => resolveLocalProjectDir(d)).filter(Boolean) : [];
}

function resolveLocalProjectDir(rawDir) {
  if (!rawDir || typeof rawDir !== 'string') return null;
  let p = rawDir.trim();
  if (!p) return null;
  if (/^file:\/\//i.test(p)) {
    try {
      const u = new URL(p);
      const decodedPath = decodeURIComponent(u.pathname);
      if (u.hostname && u.hostname.toLowerCase() !== 'localhost') {
        p = process.platform === 'win32'
          ? `\\\\${u.hostname}${decodedPath.replace(/\//g, '\\')}`
          : `//${u.hostname}${decodedPath}`;
      } else {
        p = decodedPath;
        if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      }
    } catch {
      return null;
    }
  }
  if (process.platform === 'win32') {
    const mntMatch = p.match(/^\/mnt\/([a-zA-Z])(\/.*)?$/);
    if (mntMatch) {
      p = `${mntMatch[1].toUpperCase()}:${(mntMatch[2] || '/').replace(/\//g, '\\')}`;
    }
  }
  const abs = path.resolve(p);
  if (!isSafeProjectDir(abs)) return null;
  try {
    const st = fs.statSync(abs, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) return null;
    return abs;
  } catch {
    return null;
  }
}

function isPathInsideDir(parentDir, targetPath) {
  const rel = path.relative(normalizePathForCompare(parentDir), normalizePathForCompare(targetPath));
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isSafeProjectWriteTarget(projectDir, targetFilePath) {
  if (!projectDir || !targetFilePath) return false;
  const realProj = resolveRealPathBestEffort(projectDir);
  if (!realProj) return false;
  const resolvedTarget = resolveAtomicWriteTarget(targetFilePath);
  const realParent = resolveRealPathBestEffort(path.dirname(resolvedTarget));
  const finalReal = path.join(realParent, path.basename(resolvedTarget));
  if (!isPathInsideDir(realProj, finalReal) && normalizePathForCompare(realParent) !== normalizePathForCompare(realProj)) {
    return false;
  }
  if (isSensitiveSourcePath(finalReal)) return false;
  let cur = path.dirname(path.resolve(targetFilePath));
  const absProj = path.resolve(projectDir);
  while (cur && normalizePathForCompare(cur) !== normalizePathForCompare(absProj) && cur !== path.dirname(cur)) {
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        const realCur = resolveRealPathBestEffort(cur);
        if (!isPathInsideDir(realProj, realCur)) return false;
      }
    } catch {}
    cur = path.dirname(cur);
  }
  return true;
}

function computeProjectRevision(existingAgentsText, rawMeta) {
  const normFiles = Array.isArray(rawMeta?.files)
    ? rawMeta.files.map((f) => ({ name: f?.name || '', relPath: f?.relPath || '', managedCopy: Boolean(f?.managedCopy) }))
    : [];
  const normFolders = Array.isArray(rawMeta?.extraFolders) ? rawMeta.extraFolders : [];
  return crypto
    .createHash('sha1')
    .update(String(existingAgentsText || ''))
    .update('\0')
    .update(JSON.stringify({ files: normFiles, extraFolders: normFolders }))
    .digest('hex')
    .slice(0, 16);
}

function formatHumanBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function resolveAtomicWriteTarget(filePath) {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      try {
        return fs.realpathSync(filePath);
      } catch {
        return path.resolve(path.dirname(filePath), fs.readlinkSync(filePath));
      }
    }
  } catch {}
  return filePath;
}

function writeAtomicUtf8(filePath, content) {
  const target = resolveAtomicWriteTarget(filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let prevMode = null;
  try {
    const st = fs.statSync(target, { throwIfNoEntry: false });
    if (st && st.isFile()) prevMode = st.mode & 0o777;
  } catch {}
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, prevMode !== null ? { encoding: 'utf8', mode: prevMode } : 'utf8');
    if (prevMode !== null) {
      try {
        fs.chmodSync(tmp, prevMode);
      } catch {}
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

function isInlineCandidate(fileName, sizeBytes) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return INLINE_TEXT_EXTS.has(ext) && Number(sizeBytes) > 0 && Number(sizeBytes) <= MAX_INLINE_FILE_BYTES;
}

function splitAgentsMdDocument(agentsText, rawMeta) {
  const raw = String(agentsText || '');
  const beginIdx = raw.indexOf(PROJECT_RULE_BEGIN);
  const endIdx = beginIdx !== -1 ? raw.indexOf(PROJECT_RULE_END, beginIdx) : -1;
  const hasManagedBlock = beginIdx !== -1 && endIdx > beginIdx;

  let outsideText = '';
  let legacyFromBlock = '';
  if (hasManagedBlock) {
    const before = raw
      .slice(0, beginIdx)
      .replace(/\s+$/, '')
      .replace(/(?:\r?\n)*---$/, '')
      .trim();
    const after = raw
      .slice(endIdx + PROJECT_RULE_END.length)
      .replace(/^\s+/, '')
      .replace(/^---(?:\r?\n)*/, '')
      .trim();
    outsideText = [before, after].filter(Boolean).join('\n\n').trim();

    const inner = raw.slice(beginIdx + PROJECT_RULE_BEGIN.length, endIdx).trim();
    if (/^##\s+Project Context & Instructions\b/i.test(inner)) {
      const afterHdr = inner.replace(/^##\s+Project Context & Instructions[^\n]*\n*/i, '');
      const nextSecMatch = afterHdr.match(/\n##\s+(?:Project Reference Files|Linked Project Folders)\b/i);
      legacyFromBlock = (nextSecMatch ? afterHdr.slice(0, nextSecMatch.index) : afterHdr).trim();
    } else if (inner && !/^##\s+(?:Project Reference Files|Linked Project Folders)\b/i.test(inner)) {
      legacyFromBlock = inner;
    }
  } else {
    outsideText = raw.trim();
  }

  const metaSchema = Number(rawMeta?.schema) || 1;
  const legacyFromMeta =
    metaSchema < 2 && typeof rawMeta?.instructions === 'string' ? rawMeta.instructions.replace(/\r\n/g, '\n').trim() : '';
  const legacyInst = legacyFromBlock || legacyFromMeta;

  let bodyText = '';
  if (outsideText && legacyInst && !outsideText.includes(legacyInst)) {
    bodyText = `${outsideText}\n\n${legacyInst}`;
  } else {
    bodyText = outsideText || legacyInst || '';
  }

  return { bodyText, outsideText, hasManagedBlock };
}

function readProjectContext(rawDir) {
  const dirPath = resolveLocalProjectDir(rawDir);
  if (!dirPath) return { ok: false, error: 'invalid_directory' };

  const metaPath = path.join(dirPath, PROJECT_META_REL);
  const agentsPath = path.join(dirPath, 'AGENTS.md');
  const rawMeta = readJsonOrFallback(metaPath, null);
  const agentsText = readTextOrEmpty(agentsPath);
  const hasAgentsMd = fs.existsSync(agentsPath);
  const { bodyText: instructions } = splitAgentsMdDocument(agentsText, rawMeta);
  const rawFiles = Array.isArray(rawMeta?.files) ? rawMeta.files : [];

  let inlineBytesUsed = 0;
  const files = [];
  for (const item of rawFiles) {
    if (!item || typeof item.relPath !== 'string') continue;
    const absPath = path.resolve(dirPath, item.relPath);
    if (!isPathInsideDir(dirPath, absPath)) continue;
    const st = fs.statSync(absPath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    const name = item.name || path.basename(absPath);
    const canInline = isInlineCandidate(name, st.size) && inlineBytesUsed + st.size <= MAX_INLINE_TOTAL_BYTES;
    if (canInline) inlineBytesUsed += st.size;
    files.push({
      name,
      relPath: item.relPath.replace(/\\/g, '/'),
      absPath,
      size: st.size,
      sizeText: formatHumanBytes(st.size),
      mtimeMs: Math.floor(st.mtimeMs),
      managedCopy: Boolean(item.managedCopy),
      inlined: canInline
    });
  }

  let lastModifiedMs = 0;
  let dirMtimeMs = 0;
  try {
    const dst = fs.statSync(dirPath, { throwIfNoEntry: false });
    if (dst) dirMtimeMs = Math.floor(dst.mtimeMs);
    const mst = fs.statSync(metaPath, { throwIfNoEntry: false });
    if (mst) lastModifiedMs = Math.max(lastModifiedMs, Math.floor(mst.mtimeMs));
    const ast = fs.statSync(agentsPath, { throwIfNoEntry: false });
    if (ast) lastModifiedMs = Math.max(lastModifiedMs, Math.floor(ast.mtimeMs));
  } catch {}

  const rawFolders = Array.isArray(rawMeta?.extraFolders) ? rawMeta.extraFolders : [];
  const extraFolders = [];
  const seenFolders = new Set([dirPath]);
  for (const rf of rawFolders) {
    const fp = resolveLocalProjectDir(typeof rf === 'string' ? rf : rf?.absPath);
    if (!fp || seenFolders.has(fp)) continue;
    seenFolders.add(fp);
    extraFolders.push({
      name: (typeof rf === 'object' && rf?.name) || path.basename(fp) || fp,
      absPath: fp
    });
  }

  const scheduledTasks = readProjectScheduledTasks(dirPath, rawMeta, extraFolders);

  const revision = computeProjectRevision(agentsText, rawMeta);

  return {
    ok: true,
    dirPath,
    revision,
    instructions,
    files,
    extraFolders,
    scheduledTasks,
    hasAgentsMd,
    hasOtherAgentsMd: false,
    lastModifiedMs,
    dirMtimeMs
  };
}

function summarizeFolderEntries(absDir) {
  try {
    const entries = fs
      .readdirSync(absDir)
      .filter((n) => n && !n.startsWith('.'))
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
    if (!entries.length) return 'empty';
    const shown = entries.slice(0, 15).map((n) => `\`${n}\``);
    const suffix = entries.length > 15 ? `, +${entries.length - 15} more` : '';
    return `${entries.length} items: ${shown.join(', ')}${suffix}`;
  } catch {
    return 'read on demand';
  }
}

function buildManagedAgentsBlock(files, extraFolders = []) {
  const hasFiles = Array.isArray(files) && files.length > 0;
  const hasFolders = Array.isArray(extraFolders) && extraFolders.length > 0;
  if (!hasFiles && !hasFolders) return '';

  const parts = [PROJECT_RULE_BEGIN];
  if (hasFiles) {
    parts.push('## Project Reference Files', '');
    let inlineBytesUsed = 0;
    const inlineLines = [];
    const pointerLines = [];
    for (const f of files) {
      const safeRel = String(f.relPath || '').replace(/\\/g, '/');
      const safeLabel = String(f.name || path.basename(safeRel)).replace(/[\[\]()]/g, '_');
      if (isInlineCandidate(f.name, f.size) && inlineBytesUsed + f.size <= MAX_INLINE_TOTAL_BYTES) {
        inlineBytesUsed += f.size;
        inlineLines.push(`@[${safeLabel}](${safeRel})`);
      } else {
        pointerLines.push(`- \`${f.name}\` (\`${safeRel}\`, ${formatHumanBytes(f.size)} — read on demand with \`read_file\`)`);
      }
    }
    if (inlineLines.length) parts.push(...inlineLines);
    if (inlineLines.length && pointerLines.length) parts.push('');
    if (pointerLines.length) parts.push(...pointerLines);
  }
  if (hasFolders) {
    if (parts.length > 1) parts.push('');
    parts.push('## Linked Project Folders', '');
    for (const fld of extraFolders) {
      const abs = fld.absPath;
      const summary = summarizeFolderEntries(abs);
      parts.push(`- **${fld.name || path.basename(abs)}** (\`${abs}\` — ${summary})`);
    }
  }
  parts.push(PROJECT_RULE_END);
  return parts.join('\n');
}

function uniqueDestPath(destDir, rawBaseName) {
  const cleanName = String(rawBaseName || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'file';
  const ext = path.extname(cleanName);
  const stem = ext ? cleanName.slice(0, -ext.length) : cleanName;
  let candidate = path.join(destDir, cleanName);
  let idx = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(destDir, `${stem}-${idx}${ext}`);
    idx += 1;
  }
  return candidate;
}

export function saveProjectContext(payload, { registryFile = PROJECTS_REGISTRY_FILE } = {}) {
  const dirPath = resolveLocalProjectDir(payload?.dirPath);
  if (!dirPath) return { ok: false, error: 'invalid_directory' };

  const agentsPath = path.join(dirPath, 'AGENTS.md');
  const metaPath = path.join(dirPath, PROJECT_META_REL);
  if (!isSafeProjectWriteTarget(dirPath, agentsPath) || !isSafeProjectWriteTarget(dirPath, metaPath)) {
    return { ok: false, error: 'unsafe_symlink_target' };
  }
  const existingAgents = readTextOrEmpty(agentsPath);
  const prevMeta = readJsonOrFallback(metaPath, null);
  const currentRevision = computeProjectRevision(existingAgents, prevMeta);
  if (
    typeof payload?.expectedRevision === 'string' &&
    payload.expectedRevision &&
    payload.expectedRevision !== currentRevision
  ) {
    return { ok: false, error: 'revision_conflict', currentRevision, current: readProjectContext(dirPath) };
  }
  const prevFiles = Array.isArray(prevMeta?.files) ? prevMeta.files : [];
  const filesDir = path.join(dirPath, PROJECT_FILES_REL);

  const curDoc = splitAgentsMdDocument(existingAgents, prevMeta);
  const instructions =
    typeof payload?.instructions === 'string'
      ? payload.instructions.replace(/\r\n/g, '\n').trim()
      : curDoc.bodyText;

  /* Preserve existing attachments unless `payload.files` was explicitly provided */
  const hasExplicitFiles = Array.isArray(payload?.files);
  const ops = hasExplicitFiles
    ? payload.files
    : prevFiles.map((f) => ({ action: 'keep', relPath: f.relPath, name: f.name }));

  const keptManagedRelPaths = new Set();
  const nextFiles = [];
  const seenRelPaths = new Set();

  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    if (op.action === 'keep' && typeof op.relPath === 'string') {
      const absPath = path.resolve(dirPath, op.relPath);
      if (!isPathInsideDir(dirPath, absPath)) continue;
      const st = fs.statSync(absPath, { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      const relNorm = path.relative(dirPath, absPath).replace(/\\/g, '/');
      if (seenRelPaths.has(relNorm)) continue;
      seenRelPaths.add(relNorm);
      const managedCopy = isPathInsideDir(filesDir, absPath);
      if (managedCopy) keptManagedRelPaths.add(relNorm);
      nextFiles.push({ name: op.name || path.basename(absPath), relPath: relNorm, size: st.size, managedCopy });
    } else if (op.action === 'add' && typeof op.sourcePath === 'string') {
      const srcAbs = path.resolve(op.sourcePath.trim());
      if (isSensitiveSourcePath(srcAbs)) continue;
      const st = fs.statSync(srcAbs, { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      const realSrc = resolveRealPathBestEffort(srcAbs);
      if (isSensitiveSourcePath(realSrc)) continue;
      let finalAbs = srcAbs;
      let managedCopy = false;
      if (!isPathInsideDir(dirPath, realSrc)) {
        fs.mkdirSync(filesDir, { recursive: true });
        finalAbs = uniqueDestPath(filesDir, path.basename(srcAbs));
        fs.copyFileSync(realSrc, finalAbs);
        try {
          fs.chmodSync(finalAbs, 0o644);
        } catch {}
        managedCopy = true;
      } else {
        managedCopy = isPathInsideDir(filesDir, srcAbs);
      }
      const relNorm = path.relative(dirPath, finalAbs).replace(/\\/g, '/');
      if (seenRelPaths.has(relNorm)) continue;
      seenRelPaths.add(relNorm);
      if (managedCopy) keptManagedRelPaths.add(relNorm);
      const finalSt = fs.statSync(finalAbs);
      nextFiles.push({ name: path.basename(finalAbs), relPath: relNorm, size: finalSt.size, managedCopy });
    } else if (op.action === 'addContent' && typeof op.name === 'string' && typeof op.base64 === 'string') {
      const buf = Buffer.from(op.base64, 'base64');
      if (buf.length > 50 * 1024 * 1024) continue;
      fs.mkdirSync(filesDir, { recursive: true });
      const finalAbs = uniqueDestPath(filesDir, op.name);
      fs.writeFileSync(finalAbs, buf, { mode: 0o644 });
      const relNorm = path.relative(dirPath, finalAbs).replace(/\\/g, '/');
      if (seenRelPaths.has(relNorm)) continue;
      seenRelPaths.add(relNorm);
      keptManagedRelPaths.add(relNorm);
      nextFiles.push({ name: path.basename(finalAbs), relPath: relNorm, size: buf.length, managedCopy: true });
    }
  }

  /* Normalize attached extra folders */
  const rawExtraFolders = Array.isArray(payload?.extraFolders)
    ? payload.extraFolders
    : Array.isArray(prevMeta?.extraFolders)
      ? prevMeta.extraFolders
      : [];
  const nextExtraFolders = [];
  const seenExtraFolders = new Set([dirPath]);
  for (const rf of rawExtraFolders) {
    const fp = resolveLocalProjectDir(typeof rf === 'string' ? rf : rf?.absPath);
    if (!fp || seenExtraFolders.has(fp)) continue;
    seenExtraFolders.add(fp);
    nextExtraFolders.push({
      name: (typeof rf === 'object' && rf?.name) || path.basename(fp) || fp,
      absPath: fp
    });
  }

  /* Write unified AGENTS.md FIRST before deleting any removed managed copies */
  const managedBlock = buildManagedAgentsBlock(nextFiles, nextExtraFolders);
  let nextAgents = '';
  if (instructions && managedBlock) {
    nextAgents = `${instructions}\n\n---\n\n${managedBlock}\n`;
  } else if (instructions) {
    nextAgents = `${instructions}\n`;
  } else if (managedBlock) {
    nextAgents = `${managedBlock}\n`;
  }

  if (nextAgents !== existingAgents) {
    if (nextAgents) {
      writeAtomicUtf8(agentsPath, nextAgents);
    } else if (fs.existsSync(agentsPath)) {
      fs.rmSync(agentsPath, { force: true });
    }
  }

  const preservedTasks = Array.isArray(prevMeta?.scheduledTasks) ? prevMeta.scheduledTasks : [];
  const hasManagedData = Boolean(
    nextFiles.length > 0 || nextExtraFolders.length > 0 || preservedTasks.length > 0
  );
  if (hasManagedData) {
    writeAtomicUtf8(
      metaPath,
      `${JSON.stringify(
        {
          schema: 2,
          updatedAt: Date.now(),
          files: nextFiles.map((f) => ({ name: f.name, relPath: f.relPath, managedCopy: f.managedCopy })),
          extraFolders: nextExtraFolders,
          scheduledTasks: preservedTasks
        },
        null,
        2
      )}\n`
    );
    recordManagedProjectDir(dirPath, true, registryFile);
  } else {
    try {
      fs.rmSync(metaPath, { force: true });
    } catch {}
    recordManagedProjectDir(dirPath, false, registryFile);
  }

  /* Clean up removed managed copies inside .anti-claude/files/ ONLY AFTER AGENTS.md & metadata succeed */
  if (hasExplicitFiles) {
    for (const old of prevFiles) {
      if (!old?.managedCopy || typeof old.relPath !== 'string') continue;
      const relNorm = old.relPath.replace(/\\/g, '/');
      if (keptManagedRelPaths.has(relNorm)) continue;
      const oldAbs = path.resolve(dirPath, relNorm);
      if (isPathInsideDir(filesDir, oldAbs)) {
        try {
          fs.rmSync(oldAbs, { force: true });
        } catch {}
      }
    }
  }
  if (!hasManagedData) {
    try {
      if (fs.existsSync(filesDir) && fs.readdirSync(filesDir).length === 0) fs.rmdirSync(filesDir);
      const acDir = path.join(dirPath, '.anti-claude');
      if (fs.existsSync(acDir) && fs.readdirSync(acDir).length === 0) fs.rmdirSync(acDir);
    } catch {}
  }

  return readProjectContext(dirPath);
}

function toFileUriSafe(absPath) {
  try {
    return pathToFileURL(path.resolve(absPath)).href;
  } catch {
    return `file://${encodeURI(String(absPath || ''))}`;
  }
}

function fromFileUriSafe(uri) {
  if (!uri || typeof uri !== 'string') return '';
  try {
    if (uri.startsWith('file://')) return path.resolve(fileURLToPath(uri));
    return path.resolve(uri);
  } catch {
    return '';
  }
}

function getHostTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

function slugifySidecarId(rawName, dirPath) {
  const ascii = String(rawName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const hash = crypto
    .createHash('sha1')
    .update(`${dirPath}:${rawName}:${Date.now()}:${Math.random()}`)
    .digest('hex')
    .slice(0, 6);
  return ascii ? `ac-${ascii}-${hash}` : `ac-task-${hash}`;
}

function buildScheduleCronExpr(task) {
  const freq = String(task?.frequency || 'manual').toLowerCase();
  if (freq === 'manual') return '';
  const tz = String(task?.timezone || getHostTimeZone()).trim() || 'Asia/Shanghai';
  const rawTime = String(task?.time || '09:00').trim();
  const tm = rawTime.match(/^(\d{1,2}):(\d{2})$/);
  const hour = tm ? Math.min(23, Math.max(0, Number(tm[1]))) : 9;
  const min = tm ? Math.min(59, Math.max(0, Number(tm[2]))) : 0;

  if (freq === 'hourly') {
    const hMin = Math.min(59, Math.max(0, Number.isFinite(Number(task?.minute)) ? Number(task.minute) : 0));
    return `CRON_TZ=${tz} ${hMin} * * * *`;
  }
  if (freq === 'daily') {
    return `CRON_TZ=${tz} ${min} ${hour} * * *`;
  }
  if (freq === 'weekdays') {
    return `CRON_TZ=${tz} ${min} ${hour} * * 1-5`;
  }
  if (freq === 'weekly') {
    const dow = Math.min(6, Math.max(0, Number.isFinite(Number(task?.dayOfWeek)) ? Number(task.dayOfWeek) : 1));
    return `CRON_TZ=${tz} ${min} ${hour} * * ${dow}`;
  }
  const custom = String(task?.customCron || '').trim();
  if (!custom) return `CRON_TZ=${tz} 0 9 * * *`;
  if (/^(CRON_TZ|TZ)=/i.test(custom)) return custom;
  return `CRON_TZ=${tz} ${custom}`;
}

function parseScheduleCronExpr(rawExpr) {
  const s = String(rawExpr || '').trim();
  if (!s) return { frequency: 'manual', time: '09:00', dayOfWeek: 1, minute: 0, customCron: '', timezone: getHostTimeZone() };
  let timezone = getHostTimeZone();
  let expr = s;
  const tzMatch = expr.match(/^(?:CRON_TZ|TZ)=([^\s]+)\s+(.+)$/);
  if (tzMatch) {
    timezone = tzMatch[1];
    expr = tzMatch[2].trim();
  }
  const fields = expr.split(/\s+/);
  if (fields.length === 5) {
    const [m, h, dom, mon, dow] = fields;
    const mNum = /^\d{1,2}$/.test(m) ? Number(m) : null;
    const hNum = /^\d{1,2}$/.test(h) ? Number(h) : null;
    if (mNum !== null && h === '*' && dom === '*' && mon === '*' && dow === '*') {
      return { frequency: 'hourly', minute: mNum, time: '09:00', dayOfWeek: 1, customCron: expr, timezone };
    }
    if (mNum !== null && hNum !== null && dom === '*' && mon === '*') {
      const time = `${String(hNum).padStart(2, '0')}:${String(mNum).padStart(2, '0')}`;
      if (dow === '*') return { frequency: 'daily', time, dayOfWeek: 1, minute: mNum, customCron: expr, timezone };
      if (dow === '1-5') return { frequency: 'weekdays', time, dayOfWeek: 1, minute: mNum, customCron: expr, timezone };
      if (/^[0-6]$/.test(dow)) return { frequency: 'weekly', time, dayOfWeek: Number(dow), minute: mNum, customCron: expr, timezone };
    }
  }
  return { frequency: 'custom', time: '09:00', dayOfWeek: 1, minute: 0, customCron: expr, timezone };
}

function readProjectScheduledTasks(dirPath, rawMeta, extraFolders = []) {
  const projectDirs = new Set([path.resolve(dirPath)]);
  for (const ef of extraFolders) {
    if (ef?.absPath) projectDirs.add(path.resolve(ef.absPath));
  }

  const stored = Array.isArray(rawMeta?.scheduledTasks) ? rawMeta.scheduledTasks : [];
  const tasks = [];
  const knownSidecarIds = new Set();

  for (const t of stored) {
    if (!t || typeof t !== 'object' || !t.name) continue;
    const rawSidecarId = typeof t.sidecarId === 'string' ? t.sidecarId.trim() : '';
    let sidecarId = '';
    let syncedSidecar = false;
    if (rawSidecarId && /^[a-z0-9._-]+$/i.test(rawSidecarId)) {
      const sidecarPath = path.join(SIDECARS_DIR, rawSidecarId, 'sidecar.json');
      const sc = isPathInsideDir(SIDECARS_DIR, sidecarPath) ? readJsonOrFallback(sidecarPath, null) : null;
      /* Verify sidecar ownership against trusted local sidecar metadata — never blindly trust cloned repo JSON */
      if (sc && sidecarBelongsToProject(sc, rawSidecarId, projectDirs, path.resolve(dirPath))) {
        sidecarId = rawSidecarId;
        syncedSidecar = true;
        knownSidecarIds.add(sidecarId);
      }
    }
    tasks.push({
      id: String(t.id || sidecarId || `task-${tasks.length + 1}`),
      name: String(t.name),
      description: String(t.description || ''),
      instructions: String(t.instructions || ''),
      folderPath: resolveLocalProjectDir(t.folderPath) || dirPath,
      model: String(t.model || ''),
      frequency: String(t.frequency || 'manual'),
      time: String(t.time || '09:00'),
      dayOfWeek: Number.isFinite(Number(t.dayOfWeek)) ? Number(t.dayOfWeek) : 1,
      minute: Number.isFinite(Number(t.minute)) ? Number(t.minute) : 0,
      customCron: String(t.customCron || ''),
      timezone: String(t.timezone || getHostTimeZone()),
      cron: String(t.cron || ''),
      sidecarId,
      syncedSidecar,
      externalSidecar: false,
      updatedAt: Number(t.updatedAt || 0)
    });
  }

  /* Also discover native Antigravity Automations targeting this project's folders */
  try {
    if (fs.existsSync(SIDECARS_DIR)) {
      for (const entry of fs.readdirSync(SIDECARS_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory() || knownSidecarIds.has(entry.name)) continue;
        const scPath = path.join(SIDECARS_DIR, entry.name, 'sidecar.json');
        const sc = readJsonOrFallback(scPath, null);
        if (!sc || sc.builtin !== 'schedule' || !Array.isArray(sc.args)) continue;
        const uris = Array.isArray(sc.agent_permissions?.workspace_uris) ? sc.agent_permissions.workspace_uris : [];
        const matchedDir = uris.map(fromFileUriSafe).find((p) => p && projectDirs.has(p));
        if (!matchedDir) continue;
        const parsed = parseScheduleCronExpr(sc.args[0]);
        const sepIdx = sc.args.indexOf('--');
        const instructions = sepIdx !== -1 && sc.args[sepIdx + 1] ? String(sc.args[sepIdx + 1]) : '';
        const modelArg = sc.args.find((a) => typeof a === 'string' && a.startsWith('--model='));
        const model = modelArg ? modelArg.slice('--model='.length) : '';
        let updatedAt = 0;
        try {
          updatedAt = Math.floor(fs.statSync(scPath).mtimeMs);
        } catch {}
        tasks.push({
          id: `sidecar:${entry.name}`,
          name: String(sc.display_name || entry.name),
          description: String(sc.description || ''),
          instructions,
          folderPath: matchedDir,
          model,
          frequency: parsed.frequency,
          time: parsed.time,
          dayOfWeek: parsed.dayOfWeek,
          minute: parsed.minute,
          customCron: parsed.customCron,
          timezone: parsed.timezone,
          cron: String(sc.args[0] || ''),
          sidecarId: entry.name,
          syncedSidecar: true,
          externalSidecar: true,
          updatedAt
        });
      }
    }
  } catch {}

  return tasks;
}

function buildProjectDirSet(dirPath, prevMeta) {
  const dirs = new Set([path.resolve(dirPath)]);
  const extra = Array.isArray(prevMeta?.extraFolders) ? prevMeta.extraFolders : [];
  for (const ef of extra) {
    const p = resolveLocalProjectDir(typeof ef === 'string' ? ef : ef?.absPath);
    if (p) dirs.add(p);
  }
  return dirs;
}

function sidecarBelongsToProject(sc, sidecarId, projectDirs, dirPath) {
  if (!sc || typeof sc !== 'object') return false;
  const normDirs = new Set([...projectDirs].map((d) => normalizePathForCompare(resolveRealPathBestEffort(d))));
  normDirs.add(normalizePathForCompare(resolveRealPathBestEffort(dirPath)));
  if (sc.anti_claude_project_dir) {
    const scDir = normalizePathForCompare(resolveRealPathBestEffort(path.resolve(sc.anti_claude_project_dir)));
    if (normDirs.has(scDir)) return true;
  }
  if (sc.builtin !== 'schedule') return false;
  const uris = Array.isArray(sc.agent_permissions?.workspace_uris) ? sc.agent_permissions.workspace_uris : [];
  return uris
    .map(fromFileUriSafe)
    .some((p) => p && normDirs.has(normalizePathForCompare(resolveRealPathBestEffort(p))));
}

export function saveProjectScheduledTask(
  payload,
  { sidecarsDir = SIDECARS_DIR, registryFile = sidecarsDir === SIDECARS_DIR ? PROJECTS_REGISTRY_FILE : null } = {}
) {
  const dirPath = resolveLocalProjectDir(payload?.dirPath);
  if (!dirPath) return { ok: false, error: 'invalid_directory' };
  const rawTask = payload?.task;
  if (!rawTask || typeof rawTask !== 'object') return { ok: false, error: 'missing_task' };

  const name = String(rawTask.name || '').trim();
  const description = String(rawTask.description || '').trim();
  const instructions = String(rawTask.instructions || '').replace(/\r\n/g, '\n').trim();
  if (!name || !description || !instructions) {
    return { ok: false, error: 'required_fields_missing' };
  }

  const folderPath = resolveLocalProjectDir(rawTask.folderPath) || dirPath;
  const model = String(rawTask.model || '').trim();
  const frequency = ['manual', 'hourly', 'daily', 'weekdays', 'weekly', 'custom'].includes(String(rawTask.frequency || 'manual'))
    ? String(rawTask.frequency || 'manual')
    : 'manual';
  const time = /^\d{1,2}:\d{2}$/.test(String(rawTask.time || '')) ? String(rawTask.time) : '09:00';
  const dayOfWeek = Math.min(6, Math.max(0, Number.isFinite(Number(rawTask.dayOfWeek)) ? Number(rawTask.dayOfWeek) : 1));
  const minute = Math.min(59, Math.max(0, Number.isFinite(Number(rawTask.minute)) ? Number(rawTask.minute) : 0));
  const customCron = String(rawTask.customCron || '').trim();
  const timezone = String(rawTask.timezone || getHostTimeZone()).trim() || 'Asia/Shanghai';

  const metaPath = path.join(dirPath, PROJECT_META_REL);
  const prevMeta = readJsonOrFallback(metaPath, null) || {};
  const prevTasks = Array.isArray(prevMeta.scheduledTasks) ? prevMeta.scheduledTasks.slice() : [];
  const projectDirs = buildProjectDirSet(dirPath, prevMeta);
  projectDirs.add(folderPath);

  const editId = typeof rawTask.id === 'string' && rawTask.id.trim() ? rawTask.id.trim() : '';
  const existingIdx = editId ? prevTasks.findIndex((t) => t && t.id === editId) : -1;
  const existing = existingIdx !== -1 ? prevTasks[existingIdx] : null;
  let sidecarId = String(existing?.sidecarId || rawTask.sidecarId || '').trim();
  const cron = buildScheduleCronExpr({ frequency, time, dayOfWeek, minute, customCron, timezone });

  if (frequency === 'manual') {
    if (sidecarId && /^[a-z0-9._-]+$/i.test(sidecarId)) {
      const scDir = path.join(sidecarsDir, sidecarId);
      if (isPathInsideDir(sidecarsDir, scDir) && fs.existsSync(scDir)) {
        const existingSc = readJsonOrFallback(path.join(scDir, 'sidecar.json'), null);
        if (!sidecarBelongsToProject(existingSc, sidecarId, projectDirs, dirPath)) {
          return { ok: false, error: 'sidecar_not_in_project' };
        }
        try {
          fs.rmSync(scDir, { recursive: true, force: true });
        } catch (err) {
          return { ok: false, error: 'sidecar_remove_failed', detail: String(err?.message || err) };
        }
        if (fs.existsSync(scDir)) {
          return { ok: false, error: 'sidecar_remove_failed' };
        }
      }
    }
    sidecarId = '';
  } else {
    if (!sidecarId || !/^[a-z0-9._-]+$/i.test(sidecarId)) {
      sidecarId = slugifySidecarId(name, dirPath);
    }
    const scDir = path.join(sidecarsDir, sidecarId);
    if (!isPathInsideDir(sidecarsDir, scDir)) return { ok: false, error: 'invalid_sidecar_id' };
    const existingSc = readJsonOrFallback(path.join(scDir, 'sidecar.json'), null);
    if (existingSc && !sidecarBelongsToProject(existingSc, sidecarId, projectDirs, dirPath)) {
      return { ok: false, error: 'sidecar_not_in_project' };
    }
    const args = [cron, 'agentapi', 'new-conversation'];
    if (model) args.push(`--model=${model}`);
    args.push('--', instructions);

    /* Preserve multi-workspace `workspace_uris` on native sidecars unless the user changed this task's folder */
    const nextUri = toFileUriSafe(folderPath);
    const existingUris = Array.isArray(existingSc?.agent_permissions?.workspace_uris)
      ? existingSc.agent_permissions.workspace_uris
      : [];
    let nextWorkspaceUris = [nextUri];
    if (existingUris.length > 0) {
      const prevMatchedDir =
        (existing?.folderPath && resolveLocalProjectDir(existing.folderPath)) ||
        existingUris.map(fromFileUriSafe).find((p) => p && projectDirs.has(p)) ||
        '';
      if (prevMatchedDir && folderPath === prevMatchedDir) {
        nextWorkspaceUris = existingUris.slice();
      } else if (prevMatchedDir) {
        const replaced = [];
        let didReplace = false;
        for (const u of existingUris) {
          if (!didReplace && fromFileUriSafe(u) === prevMatchedDir) {
            replaced.push(nextUri);
            didReplace = true;
          } else if (u !== nextUri) {
            replaced.push(u);
          }
        }
        if (!didReplace && !replaced.includes(nextUri)) replaced.unshift(nextUri);
        nextWorkspaceUris = replaced;
      }
    }

    const nextSidecar = {
      ...(existingSc && typeof existingSc === 'object' ? existingSc : { created_by: 'anti-claude', anti_claude_project_dir: dirPath }),
      builtin: 'schedule',
      args,
      restart_policy: 'always',
      display_name: name,
      description,
      agent_permissions: {
        ...(existingSc?.agent_permissions && typeof existingSc.agent_permissions === 'object' ? existingSc.agent_permissions : {}),
        workspace_uris: nextWorkspaceUris
      }
    };
    writeAtomicUtf8(path.join(scDir, 'sidecar.json'), `${JSON.stringify(nextSidecar, null, 2)}\n`);
  }

  const savedId = editId && !editId.startsWith('sidecar:') ? editId : sidecarId || `task-${Date.now().toString(36)}`;
  const taskRecord = {
    id: savedId,
    name,
    description,
    instructions,
    folderPath,
    model,
    frequency,
    time,
    dayOfWeek,
    minute,
    customCron,
    timezone,
    cron,
    sidecarId,
    updatedAt: Date.now()
  };

  if (existingIdx !== -1) prevTasks[existingIdx] = taskRecord;
  else prevTasks.unshift(taskRecord);

  const nextSchema = Number(prevMeta.schema) >= 2 ? 2 : prevMeta.instructions ? 1 : 2;
  const metaPayload = {
    schema: nextSchema,
    updatedAt: Date.now(),
    ...(nextSchema < 2 && typeof prevMeta.instructions === 'string' ? { instructions: prevMeta.instructions } : {}),
    files: Array.isArray(prevMeta.files) ? prevMeta.files : [],
    extraFolders: Array.isArray(prevMeta.extraFolders) ? prevMeta.extraFolders : [],
    scheduledTasks: prevTasks
  };
  writeAtomicUtf8(metaPath, `${JSON.stringify(metaPayload, null, 2)}\n`);
  recordManagedProjectDir(dirPath, true, registryFile);

  const ctx = readProjectContext(dirPath);
  return { ...ctx, savedTaskId: savedId, sidecarId };
}

export function deleteProjectScheduledTask(
  payload,
  { sidecarsDir = SIDECARS_DIR, registryFile = sidecarsDir === SIDECARS_DIR ? PROJECTS_REGISTRY_FILE : null } = {}
) {
  const dirPath = resolveLocalProjectDir(payload?.dirPath);
  if (!dirPath) return { ok: false, error: 'invalid_directory' };
  const taskId = String(payload?.taskId || '').trim();
  const reqSidecarId = String(payload?.sidecarId || '').trim();
  if (!taskId && !reqSidecarId) return { ok: false, error: 'missing_task_id' };

  const metaPath = path.join(dirPath, PROJECT_META_REL);
  if (!isSafeProjectWriteTarget(dirPath, metaPath)) return { ok: false, error: 'unsafe_symlink_target' };
  const prevMeta = readJsonOrFallback(metaPath, null);
  const prevTasks = Array.isArray(prevMeta?.scheduledTasks) ? prevMeta.scheduledTasks : [];
  const projectDirs = buildProjectDirSet(dirPath, prevMeta);
  const target = prevTasks.find((t) => t && (t.id === taskId || (reqSidecarId && t.sidecarId === reqSidecarId)));
  const inferredSidecarId = !target && taskId.startsWith('sidecar:') ? taskId.slice('sidecar:'.length) : '';
  const sidecarId = String(target?.sidecarId || reqSidecarId || inferredSidecarId || '').trim();

  if (sidecarId) {
    if (!/^[a-z0-9._-]+$/i.test(sidecarId)) return { ok: false, error: 'invalid_sidecar_id' };
    const scDir = path.join(sidecarsDir, sidecarId);
    if (!isPathInsideDir(sidecarsDir, scDir)) return { ok: false, error: 'invalid_sidecar_id' };
    if (fs.existsSync(scDir)) {
      const existingSc = readJsonOrFallback(path.join(scDir, 'sidecar.json'), null);
      if (!sidecarBelongsToProject(existingSc, sidecarId, projectDirs, dirPath)) {
        return { ok: false, error: 'sidecar_not_in_project' };
      }
      try {
        fs.rmSync(scDir, { recursive: true, force: true });
      } catch (err) {
        return { ok: false, error: 'sidecar_remove_failed', detail: String(err?.message || err) };
      }
      if (fs.existsSync(scDir)) {
        return { ok: false, error: 'sidecar_remove_failed' };
      }
    } else if (!target) {
      return { ok: false, error: 'sidecar_not_found' };
    }
  }

  if (prevMeta) {
    const nextTasks = prevTasks.filter((t) => t && t.id !== taskId && (!sidecarId || t.sidecarId !== sidecarId));
    const prevSchema = Number(prevMeta.schema) >= 2 ? 2 : 1;
    const hasLegacyInst = prevSchema < 2 && typeof prevMeta.instructions === 'string' && prevMeta.instructions.trim();
    const hasAnything =
      hasLegacyInst ||
      (Array.isArray(prevMeta.files) && prevMeta.files.length > 0) ||
      (Array.isArray(prevMeta.extraFolders) && prevMeta.extraFolders.length > 0) ||
      nextTasks.length > 0;
    if (hasAnything) {
      writeAtomicUtf8(
        metaPath,
        `${JSON.stringify(
          {
            ...prevMeta,
            schema: prevSchema,
            updatedAt: Date.now(),
            scheduledTasks: nextTasks
          },
          null,
          2
        )}\n`
      );
    } else {
      try {
        fs.rmSync(metaPath, { force: true });
        const acDir = path.join(dirPath, '.anti-claude');
        if (fs.existsSync(acDir) && fs.readdirSync(acDir).length === 0) fs.rmdirSync(acDir);
      } catch {}
      const agentsText = readTextOrEmpty(path.join(dirPath, 'AGENTS.md'));
      if (!agentsText.includes(PROJECT_RULE_BEGIN)) recordManagedProjectDir(dirPath, false);
    }
  }

  return readProjectContext(dirPath);
}

function pickLocalFilesNative() {
  return new Promise((resolve) => {
    if (process.platform === 'darwin') {
      const script = [
        'activate',
        'set fs to choose file with prompt "选择要添加到项目上下文的参考文件" with multiple selections allowed',
        'set out to ""',
        'repeat with f in fs',
        'set out to out & POSIX path of f & linefeed',
        'end repeat',
        'return out'
      ];
      const args = [];
      for (const line of script) args.push('-e', line);
      execFile('osascript', args, { timeout: 120000 }, (err, stdout, stderr) => {
        if (err) {
          const msg = `${err.message || ''}\n${stderr || ''}`;
          if (/User canceled|-128/i.test(msg)) {
            return resolve({ ok: true, canceled: true, paths: [] });
          }
          console.error('[Anti-Claude Daemon] pickLocalFilesNative failed:', msg.trim());
          return resolve({ ok: false, error: msg.trim() || 'pick_files_failed', paths: [] });
        }
        if (!stdout) return resolve({ ok: true, canceled: true, paths: [] });
        const paths = String(stdout)
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s && fs.existsSync(s));
        resolve({ ok: true, canceled: paths.length === 0, paths });
      });
      return;
    }
    if (process.platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
        '$dlg.Multiselect = $true',
        'if ($dlg.ShowDialog() -eq "OK") { $dlg.FileNames -join "`n" }'
      ].join('; ');
      execFile('powershell', ['-NoProfile', '-STA', '-Command', ps], { timeout: 120000 }, (err, stdout) => {
        if (err || !stdout) return resolve({ ok: true, canceled: true, paths: [] });
        const paths = String(stdout)
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s && fs.existsSync(s));
        resolve({ ok: true, canceled: paths.length === 0, paths });
      });
      return;
    }
    resolve({ ok: false, error: 'unsupported_platform', paths: [] });
  });
}

function pickLocalFolderNative() {
  return new Promise((resolve) => {
    if (process.platform === 'darwin') {
      execFile(
        'osascript',
        ['-e', 'activate', '-e', 'POSIX path of (choose folder with prompt "选择要加入本项目的本地文件夹")'],
        { timeout: 120000 },
        (err, stdout, stderr) => {
          if (err) {
            const msg = `${err.message || ''}\n${stderr || ''}`;
            if (/User canceled|-128/i.test(msg)) {
              return resolve({ ok: true, canceled: true, folderPath: '' });
            }
            console.error('[Anti-Claude Daemon] pickLocalFolderNative failed:', msg.trim());
            return resolve({ ok: false, error: msg.trim() || 'pick_folder_failed', folderPath: '' });
          }
          if (!stdout) return resolve({ ok: true, canceled: true, folderPath: '' });
          const folderPath = String(stdout).trim().replace(/\/+$/, '');
          if (!folderPath || !fs.existsSync(folderPath)) return resolve({ ok: true, canceled: true, folderPath: '' });
          resolve({ ok: true, canceled: false, folderPath, name: path.basename(folderPath) || folderPath });
        }
      );
      return;
    }
    if (process.platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        'if ($dlg.ShowDialog() -eq "OK") { $dlg.SelectedPath }'
      ].join('; ');
      execFile('powershell', ['-NoProfile', '-STA', '-Command', ps], { timeout: 120000 }, (err, stdout) => {
        if (err || !stdout) return resolve({ ok: true, canceled: true, folderPath: '' });
        const folderPath = String(stdout).trim();
        if (!folderPath || !fs.existsSync(folderPath)) return resolve({ ok: true, canceled: true, folderPath: '' });
        resolve({ ok: true, canceled: false, folderPath, name: path.basename(folderPath) || folderPath });
      });
      return;
    }
    resolve({ ok: false, error: 'unsupported_platform', folderPath: '' });
  });
}

const WIN32_UI_ACTIVATOR_CS = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class Win32UiActivator {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left, Top, Right, Bottom;
  }

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", SetLastError = true)] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool AllowSetForegroundWindow(int dwProcessId);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumThreadWindows(uint dwThreadId, EnumWindowsProc lpfn, IntPtr lParam);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  public sealed class WinInfo {
    public long Hwnd;
    public uint Pid;
    public string Proc;
    public string ClassName;
    public string Title;
    public int ZOrder;
  }

  private static bool IsCloaked(IntPtr h) {
    try {
      int cloaked = 0;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
    } catch {}
    return false;
  }

  private static string ReadText(IntPtr h) {
    int len = GetWindowTextLength(h);
    if (len <= 0) return "";
    var sb = new StringBuilder(len + 2);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }

  private static string ReadClass(IntPtr h) {
    var sb = new StringBuilder(256);
    GetClassName(h, sb, sb.Capacity);
    return sb.ToString();
  }

  private static string ReadProcName(uint pid, Dictionary<uint, string> cache) {
    if (pid == 0) return "";
    string name;
    if (cache != null && cache.TryGetValue(pid, out name)) return name;
    try { name = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); }
    catch { name = ""; }
    if (cache != null) cache[pid] = name;
    return name;
  }

  private static bool IsIgnoredShellClass(string cls) {
    return cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" ||
           cls == "Shell_SecondaryTrayWnd" || cls == "NotifyIconOverflowWindow" ||
           cls == "TopLevelWindowForOverflowXamlIsland" || cls == "ForegroundStaging";
  }

  private static bool IsTransientConsoleProc(string proc) {
    return proc == "cmd" || proc == "conhost" || proc == "powershell" || proc == "pwsh" || proc == "openconsole";
  }

  public static List<WinInfo> SnapshotTopWindows() {
    var list = new List<WinInfo>();
    var procCache = new Dictionary<uint, string>();
    int z = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      int ex = GetWindowLong(h, -20);
      if ((ex & 0x00000080) != 0) return true;
      RECT rc;
      if (!GetWindowRect(h, out rc)) return true;
      if (rc.Right - rc.Left < 120 || rc.Bottom - rc.Top < 70) return true;
      if (IsCloaked(h)) return true;
      string cls = ReadClass(h);
      if (IsIgnoredShellClass(cls)) return true;
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      list.Add(new WinInfo {
        Hwnd = h.ToInt64(),
        Pid = pid,
        Proc = ReadProcName(pid, procCache),
        ClassName = cls,
        Title = ReadText(h),
        ZOrder = z++
      });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static void GrantForegroundAllowance() {
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return;
    uint fgPid = 0;
    uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
    uint curThread = GetCurrentThreadId();
    bool attached = (fgThread != 0 && fgThread != curThread) && AttachThreadInput(curThread, fgThread, true);
    AllowSetForegroundWindow(-1);
    if (attached) AttachThreadInput(curThread, fgThread, false);
  }

  public static void ForceForeground(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return;
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
    else ShowWindow(hWnd, 5);

    IntPtr fg = GetForegroundWindow();
    uint fgPid = 0;
    uint fgThread = (fg != IntPtr.Zero) ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint tPid = 0;
    uint tThread = GetWindowThreadProcessId(hWnd, out tPid);
    uint curThread = GetCurrentThreadId();

    bool aFg = (fgThread != 0 && fgThread != curThread) && AttachThreadInput(curThread, fgThread, true);
    bool aTarget = (tThread != 0 && tThread != curThread && tThread != fgThread) && AttachThreadInput(curThread, tThread, true);

    SetWindowPos(hWnd, new IntPtr(-1), 0, 0, 0, 0, 0x0043);
    SetWindowPos(hWnd, new IntPtr(-2), 0, 0, 0, 0, 0x0043);
    BringWindowToTop(hWnd);
    SetForegroundWindow(hWnd);
    SetFocus(hWnd);

    if (aTarget) AttachThreadInput(curThread, tThread, false);
    if (aFg) AttachThreadInput(curThread, fgThread, false);
  }

  public static IntPtr FindCurrentThreadDialog(IntPtr ownerHwnd) {
    IntPtr found = IntPtr.Zero;
    uint tid = GetCurrentThreadId();
    EnumThreadWindows(tid, delegate(IntPtr h, IntPtr l) {
      if (h == ownerHwnd || !IsWindowVisible(h)) return true;
      if (ReadClass(h) == "#32770") {
        found = h;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  private static bool MatchesHint(string proc, string[] hintProcs) {
    if (hintProcs == null || hintProcs.Length == 0) return false;
    foreach (string h in hintProcs) {
      if (!string.IsNullOrEmpty(h) && proc.IndexOf(h.ToLowerInvariant(), StringComparison.OrdinalIgnoreCase) >= 0) return true;
    }
    return false;
  }

  private static bool IsSelfWindow(WinInfo w, uint fgPid, string fgProc) {
    if (w.Pid == fgPid && fgPid != 0) return true;
    if (!string.IsNullOrEmpty(fgProc) && string.Equals(w.Proc, fgProc, StringComparison.OrdinalIgnoreCase)) return true;
    return false;
  }

  public static string LaunchAndRaise(string mode, string cmd, string args, string targetPath, string[] hintProcs) {
    IntPtr fgHwnd = GetForegroundWindow();
    uint fgPid = 0;
    if (fgHwnd != IntPtr.Zero) GetWindowThreadProcessId(fgHwnd, out fgPid);
    string fgProc = ReadProcName(fgPid, null);

    var beforeList = SnapshotTopWindows();
    var beforeMap = new Dictionary<long, WinInfo>();
    foreach (var w in beforeList) beforeMap[w.Hwnd] = w;

    GrantForegroundAllowance();

    string effectiveMode = mode ?? "";
    string[] hints = hintProcs ?? new string[0];
    try {
      var psi = new ProcessStartInfo();
      if (effectiveMode == "default") {
        psi.FileName = targetPath;
        psi.UseShellExecute = true;
        psi.WindowStyle = ProcessWindowStyle.Normal;
      } else if (effectiveMode == "cmd") {
        psi.FileName = cmd;
        psi.Arguments = args ?? "";
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
      } else {
        psi.FileName = cmd;
        psi.Arguments = args ?? "";
        psi.UseShellExecute = false;
        psi.CreateNoWindow = false;
        psi.WindowStyle = ProcessWindowStyle.Normal;
      }
      Process.Start(psi);
    } catch (Win32Exception wex) {
      if (effectiveMode == "default" && (wex.NativeErrorCode == 1155 ||
          wex.Message.IndexOf("No application is associated", StringComparison.OrdinalIgnoreCase) >= 0)) {
        try {
          var fallback = new ProcessStartInfo("rundll32.exe", "shell32.dll,OpenAs_RunDLL \"" + (targetPath ?? "").Replace("\"", "") + "\"");
          fallback.UseShellExecute = false;
          Process.Start(fallback);
          hints = new[] { "openwith", "applicationframehost", "rundll32" };
        } catch (Exception fex) {
          return "ERR:" + fex.Message;
        }
      } else {
        return "ERR:" + wex.Message;
      }
    } catch (Exception ex) {
      return "ERR:" + ex.Message;
    }

    string baseName = "";
    string stem = "";
    string dirName = "";
    try {
      baseName = Path.GetFileName(targetPath ?? "") ?? "";
      stem = Path.GetFileNameWithoutExtension(targetPath ?? "") ?? "";
      string parent = Path.GetDirectoryName(targetPath ?? "");
      if (!string.IsNullOrEmpty(parent)) dirName = Path.GetFileName(parent) ?? "";
    } catch {}

    IntPtr foundHwnd = IntPtr.Zero;
    var sw = Stopwatch.StartNew();
    while (sw.ElapsedMilliseconds < 2600) {
      Thread.Sleep(60);
      var nowList = SnapshotTopWindows();

      foreach (var w in nowList) {
        if (IsSelfWindow(w, fgPid, fgProc) || IsTransientConsoleProc(w.Proc)) continue;
        if (!beforeMap.ContainsKey(w.Hwnd)) {
          Thread.Sleep(80);
          var settledList = SnapshotTopWindows();
          foreach (var swItem in settledList) {
            if (IsSelfWindow(swItem, fgPid, fgProc) || IsTransientConsoleProc(swItem.Proc)) continue;
            if (!beforeMap.ContainsKey(swItem.Hwnd)) {
              foundHwnd = new IntPtr(swItem.Hwnd);
              break;
            }
          }
          if (foundHwnd == IntPtr.Zero) foundHwnd = new IntPtr(w.Hwnd);
          break;
        }
      }
      if (foundHwnd != IntPtr.Zero) break;

      foreach (var w in nowList) {
        if (IsSelfWindow(w, fgPid, fgProc) || IsTransientConsoleProc(w.Proc)) continue;
        WinInfo prev;
        if (beforeMap.TryGetValue(w.Hwnd, out prev) && !string.Equals(prev.Title, w.Title, StringComparison.Ordinal)) {
          foundHwnd = new IntPtr(w.Hwnd);
          break;
        }
      }
      if (foundHwnd != IntPtr.Zero) break;

      if (sw.ElapsedMilliseconds >= 500) {
        string titleHint = (effectiveMode == "explorer-select" && !string.IsNullOrEmpty(dirName)) ? dirName : baseName;
        foreach (var w in nowList) {
          if (IsSelfWindow(w, fgPid, fgProc) || IsTransientConsoleProc(w.Proc)) continue;
          bool procOk = hints.Length == 0 || MatchesHint(w.Proc, hints);
          bool explorerOk = w.Proc != "explorer" || w.ClassName == "CabinetWClass" || w.ClassName == "ExploreWClass";
          if (procOk && explorerOk && !string.IsNullOrEmpty(w.Title)) {
            if ((!string.IsNullOrEmpty(titleHint) && w.Title.IndexOf(titleHint, StringComparison.OrdinalIgnoreCase) >= 0) ||
                (!string.IsNullOrEmpty(stem) && stem.Length >= 2 && w.Title.IndexOf(stem, StringComparison.OrdinalIgnoreCase) >= 0)) {
              foundHwnd = new IntPtr(w.Hwnd);
              break;
            }
          }
        }
        if (foundHwnd != IntPtr.Zero) break;

        if (hints.Length > 0 && sw.ElapsedMilliseconds >= 1100) {
          foreach (var w in nowList) {
            if (IsSelfWindow(w, fgPid, fgProc) || IsTransientConsoleProc(w.Proc)) continue;
            if (!MatchesHint(w.Proc, hints)) continue;
            if (w.Proc == "explorer" && w.ClassName != "CabinetWClass" && w.ClassName != "ExploreWClass") continue;
            foundHwnd = new IntPtr(w.Hwnd);
            break;
          }
          if (foundHwnd != IntPtr.Zero) break;
        }
      }
    }

    if (foundHwnd != IntPtr.Zero) {
      ForceForeground(foundHwnd);
      Thread.Sleep(110);
      if (IsWindow(foundHwnd) && GetForegroundWindow() != foundHwnd) {
        Thread.Sleep(60);
        ForceForeground(foundHwnd);
      }
      return "OK:" + foundHwnd.ToInt64().ToString();
    }
    return "OK:0";
  }
}
`;

function quoteWinArg(s) {
  const str = String(s || '');
  if (!str) return '""';
  if (!/[ \t"]/.test(str)) return str;
  return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function encodeAsciiJson(obj) {
  return JSON.stringify(obj).replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

let win32UiWorkerProc = null;
let win32UiWorkerBuf = '';
let win32UiWorkerPending = null;
let win32UiQueue = Promise.resolve();
let win32UiExitHooked = false;
let win32UiLastStderr = '';
let win32UiLastExit = '';

function cleanupWin32UiWorker() {
  if (win32UiWorkerProc) {
    try {
      win32UiWorkerProc.kill();
    } catch {}
    win32UiWorkerProc = null;
  }
  win32UiWorkerBuf = '';
  if (win32UiWorkerPending) {
    const { resolve, timer } = win32UiWorkerPending;
    win32UiWorkerPending = null;
    clearTimeout(timer);
    resolve(null);
  }
}

function ensureWin32UiWorker() {
  if (win32UiWorkerProc && win32UiWorkerProc.exitCode === null && !win32UiWorkerProc.killed && win32UiWorkerProc.stdin?.writable) {
    return win32UiWorkerProc;
  }
  cleanupWin32UiWorker();
  win32UiLastStderr = '';
  win32UiLastExit = '';
  if (!win32UiExitHooked) {
    win32UiExitHooked = true;
    process.once('exit', cleanupWin32UiWorker);
  }
  const psLoop = [
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -TypeDefinition $env:ANTI_CLAUDE_WIN32_CS -ErrorAction Stop',
    'while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '  $t = $line.Trim()',
    '  if (-not $t) { continue }',
    "  if ($t -eq '__EXIT__') { break }",
    '  try {',
    '    $req = $t | ConvertFrom-Json',
    '    $hints = [string[]]@()',
    '    if ($req.hintProcs) { $hints = [string[]]@($req.hintProcs | ForEach-Object { [string]$_ }) }',
    '    $res = [Win32UiActivator]::LaunchAndRaise([string]$req.mode, [string]$req.cmd, [string]$req.args, [string]$req.targetPath, $hints)',
    "    if ($res.StartsWith('OK')) { Write-Output '{\"ok\":true}' }",
    "    else { ([PSCustomObject]@{ ok = $false; error = $res.Substring(4) } | ConvertTo-Json -Compress) }",
    '  } catch {',
    '    ([PSCustomObject]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress)',
    '  }',
    '}'
  ].join('\n');
  const child = spawn('powershell', ['-NoProfile', '-NoLogo', '-Command', psLoop], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: Object.assign({}, process.env, { ANTI_CLAUDE_WIN32_CS: WIN32_UI_ACTIVATOR_CS })
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    const txt = String(d || '').trim();
    if (txt) {
      win32UiLastStderr += (win32UiLastStderr ? '\n' : '') + txt;
      console.error('[Anti-Claude Win32 Worker stderr]', txt);
    }
  });
  win32UiWorkerProc = child;
  win32UiWorkerBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    win32UiWorkerBuf += chunk;
    let idx;
    while ((idx = win32UiWorkerBuf.indexOf('\n')) !== -1) {
      const line = win32UiWorkerBuf.slice(0, idx).trim();
      win32UiWorkerBuf = win32UiWorkerBuf.slice(idx + 1);
      if (!line || !win32UiWorkerPending) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const { resolve, timer } = win32UiWorkerPending;
      win32UiWorkerPending = null;
      clearTimeout(timer);
      resolve(parsed);
    }
  });
  child.on('exit', (code, sig) => {
    win32UiLastExit = `code=${code} sig=${sig}`;
    if (win32UiWorkerProc === child) cleanupWin32UiWorker();
  });
  child.on('error', (err) => {
    win32UiLastExit = `err=${err?.message || err}`;
    if (win32UiWorkerProc === child) cleanupWin32UiWorker();
  });
  return child;
}

function runWin32LaunchAndRaise(spec) {
  const execTask = () =>
    new Promise((resolve) => {
      const proc = ensureWin32UiWorker();
      if (!proc || !proc.stdin?.writable) return resolve(null);
      const timer = setTimeout(() => {
        console.error('[Anti-Claude Win32] LaunchAndRaise timed out for mode=' + spec.mode);
        if (win32UiWorkerPending) {
          win32UiWorkerPending = null;
          cleanupWin32UiWorker();
          resolve(null);
        }
      }, 12000);
      win32UiWorkerPending = { resolve, timer };
      try {
        proc.stdin.write(`${encodeAsciiJson(spec)}\n`, 'utf8');
      } catch {
        clearTimeout(timer);
        win32UiWorkerPending = null;
        cleanupWin32UiWorker();
        resolve(null);
      }
    });
  const next = win32UiQueue.then(execTask, execTask);
  win32UiQueue = next.catch(() => null);
  return next.then((res) => {
    if (res && typeof res.ok === 'boolean') return res;
    /* Fallback to direct detached spawn if the Win32 PowerShell worker failed to start */
    if (spec.mode === 'explorer-select') return spawnDetachedApp('explorer.exe', [`/select,${spec.targetPath}`]);
    if (spec.mode === 'explorer-dir') return spawnDetachedApp('explorer.exe', [spec.targetPath]);
    if (spec.mode === 'default') return spawnDetachedApp('cmd.exe', ['/c', 'start', '', spec.targetPath], { windowsHide: true });
    if (spec.cmd) return spawnDetachedApp(spec.cmd, Array.isArray(spec.fallbackArgs) ? spec.fallbackArgs : [spec.targetPath]);
    return { ok: false, error: 'win32_launch_failed' };
  });
}

export function revealLocalPath(
  rawPath,
  { openFolderContents = false, fallbackToParent = false, execRunner = execFile, platform = process.platform } = {}
) {
  if (!rawPath || typeof rawPath !== 'string') return { ok: false, error: 'missing_path' };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, error: 'missing_path' };
  const cleaned = fromFileUriSafe(trimmed) || path.resolve(trimmed);
  const abs = path.resolve(cleaned);
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  if (!st) {
    if (fallbackToParent) {
      const parentDir = path.dirname(abs);
      if (parentDir && parentDir !== abs) {
        const pst = fs.statSync(parentDir, { throwIfNoEntry: false });
        if (pst && pst.isDirectory()) {
          if (platform === 'darwin') {
            execRunner('open', [parentDir], () => {});
            return { ok: true, openedParent: true };
          }
          if (platform === 'win32') {
            execRunner('explorer', [parentDir.replace(/\//g, '\\')], () => {});
            return { ok: true, openedParent: true };
          }
          execRunner('xdg-open', [parentDir], () => {});
          return { ok: true, openedParent: true };
        }
      }
    }
    return { ok: false, error: 'not_found' };
  }
  const openInside = openFolderContents && st.isDirectory();
  if (platform === 'darwin') {
    execRunner('open', openInside ? [abs] : ['-R', abs], () => {});
    return { ok: true };
  }
  if (platform === 'win32') {
    const winAbs = abs.replace(/\//g, '\\');
    if (execRunner !== execFile) {
      execRunner('explorer', openInside ? [winAbs] : [`/select,${winAbs}`], () => {});
      return { ok: true };
    }
    return runWin32LaunchAndRaise({
      mode: openInside ? 'explorer-dir' : 'explorer-select',
      cmd: 'explorer.exe',
      args: openInside ? quoteWinArg(winAbs) : `/select,"${winAbs.replace(/"/g, '')}"`,
      targetPath: winAbs,
      hintProcs: ['explorer']
    });
  }
  execRunner('xdg-open', [openInside ? abs : path.dirname(abs)], () => {});
  return { ok: true };
}

let cachedVsCodeInfo = null;
let cachedVsCodeTs = 0;

function findVsCodeCommand() {
  if (cachedVsCodeInfo && Date.now() - cachedVsCodeTs < 30000) return cachedVsCodeInfo;
  let found = null;
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'Programs', 'Microsoft VS Code', 'Code.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft VS Code', 'Code.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft VS Code', 'Code.exe')
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        found = { kind: 'exe', cmd: c };
        break;
      }
    }
    if (!found) {
      try {
        const out = execFileSync('where', ['code.cmd'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const first = out.split(/\r?\n/)[0]?.trim();
        if (first && fs.existsSync(first)) found = { kind: 'cmd', cmd: first };
      } catch {}
    }
  } else if (process.platform === 'darwin') {
    const appPaths = ['/Applications/Visual Studio Code.app', path.join(HOME, 'Applications', 'Visual Studio Code.app')];
    for (const app of appPaths) {
      if (fs.existsSync(app)) {
        found = { kind: 'mac-app', cmd: app };
        break;
      }
    }
    if (!found) {
      try {
        const out = execFileSync('which', ['code'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (out && fs.existsSync(out)) found = { kind: 'bin', cmd: out };
      } catch {}
    }
  } else {
    try {
      const out = execFileSync('which', ['code'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (out && fs.existsSync(out)) found = { kind: 'bin', cmd: out };
    } catch {}
  }
  cachedVsCodeInfo = found;
  cachedVsCodeTs = Date.now();
  return found;
}

function resolveValidatedConversationPath(rawPath) {
  const s = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!s || s.includes('\0')) return { ok: false, error: 'missing_path' };
  const abs = path.resolve(s);
  if (!path.isAbsolute(abs)) return { ok: false, error: 'invalid_path' };
  if (isBlockedOsOrCredentialPath(abs)) return { ok: false, error: 'blocked_sensitive_path' };
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  if (!st) return { ok: false, error: 'not_found' };
  return { ok: true, abs, st };
}

export function statConversationPaths(rawPaths) {
  const list = Array.isArray(rawPaths) ? rawPaths.slice(0, 48) : [];
  const stats = {};
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) continue;
    const abs = path.resolve(raw.trim());
    if (isBlockedOsOrCredentialPath(abs)) {
      stats[raw] = { exists: false, blocked: true };
      continue;
    }
    const st = fs.statSync(abs, { throwIfNoEntry: false });
    if (!st) {
      stats[raw] = { exists: false };
      continue;
    }
    stats[raw] = {
      exists: true,
      isDir: st.isDirectory(),
      isFile: st.isFile(),
      size: st.isFile() ? st.size : 0,
      ext: st.isDirectory() ? '' : path.extname(abs).toLowerCase()
    };
  }
  return {
    ok: true,
    platform: process.platform,
    hasVsCode: Boolean(findVsCodeCommand()),
    stats
  };
}

function spawnDetachedApp(cmd, args, opts = {}) {
  try {
    const child = spawn(cmd, args, Object.assign({ detached: true, stdio: 'ignore' }, opts));
    child.on('error', () => {});
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export const BLOCKED_DEFAULT_OPEN_EXTS = new Set([
  '.app',
  '.command',
  '.tool',
  '.terminal',
  '.workflow',
  '.action',
  '.pkg',
  '.dmg',
  '.exe',
  '.msi',
  '.msp',
  '.bat',
  '.cmd',
  '.com',
  '.scr',
  '.vbs',
  '.vbe',
  '.jse',
  '.wsf',
  '.wsh',
  '.ps1',
  '.hta',
  '.cpl',
  '.msc',
  '.lnk',
  '.url',
  '.reg',
  '.inf',
  '.sh',
  '.zsh',
  '.bash',
  '.csh',
  '.ksh',
  '.run',
  '.bin'
]);

export function openLocalFileWithDefault(abs) {
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  if (!st) return Promise.resolve({ ok: false, error: 'not_found' });
  if (st.isFile()) {
    const ext = path.extname(abs).toLowerCase();
    if (BLOCKED_DEFAULT_OPEN_EXTS.has(ext) || (process.platform === 'win32' && ext === '.js')) {
      return Promise.resolve({ ok: false, error: 'blocked_executable_type' });
    }
  }
  if (process.platform === 'win32') {
    if (st.isDirectory()) {
      return runWin32LaunchAndRaise({
        mode: 'explorer-dir',
        cmd: 'explorer.exe',
        args: quoteWinArg(abs),
        targetPath: abs,
        hintProcs: ['explorer']
      });
    }
    return runWin32LaunchAndRaise({
      mode: 'default',
      cmd: '',
      args: '',
      targetPath: abs,
      hintProcs: []
    });
  }
  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      execFile('open', [abs], { timeout: 5000 }, (err, _stdout, stderr) => {
        if (!err) return resolve({ ok: true });
        resolve({ ok: false, error: String(stderr || err.message || err).trim() || 'open_failed' });
      });
    });
  }
  return Promise.resolve(spawnDetachedApp('xdg-open', [abs]));
}

export async function openLocalFileInVsCode(abs) {
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  if (!st) return { ok: false, error: 'not_found' };
  const vs = findVsCodeCommand();
  if (!vs) return { ok: false, error: 'vscode_not_found' };
  if (vs.kind === 'mac-app') {
    execFile('open', ['-a', vs.cmd, abs], () => {});
    return { ok: true };
  }
  if (vs.kind === 'cmd') {
    if (process.platform === 'win32') {
      return runWin32LaunchAndRaise({
        mode: 'cmd',
        cmd: 'cmd.exe',
        args: `/c ${quoteWinArg(vs.cmd)} ${quoteWinArg(abs)}`,
        targetPath: abs,
        hintProcs: ['code', 'code - insiders'],
        fallbackArgs: ['/c', vs.cmd, abs]
      });
    }
    execFile('cmd.exe', ['/c', vs.cmd, abs], { windowsHide: true }, () => {});
    return { ok: true };
  }
  if (process.platform === 'win32') {
    return runWin32LaunchAndRaise({
      mode: 'exe',
      cmd: vs.cmd,
      args: quoteWinArg(abs),
      targetPath: abs,
      hintProcs: ['code', 'code - insiders']
    });
  }
  return spawnDetachedApp(vs.cmd, [abs]);
}

function detectOpenWithApps(abs, isDir) {
  const apps = [];
  apps.push({ id: 'default', labelZh: '系统默认程序', labelEn: 'Default App' });
  if (findVsCodeCommand()) {
    apps.push({ id: 'vscode', labelZh: 'Visual Studio Code', labelEn: 'Visual Studio Code' });
  }
  if (!isDir) {
    if (process.platform === 'win32') {
      apps.push({ id: 'notepad', labelZh: '记事本', labelEn: 'Notepad' });
      const edge = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      const chrome = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
      if (fs.existsSync(chrome)) apps.push({ id: 'chrome', labelZh: 'Google Chrome', labelEn: 'Google Chrome' });
      if (fs.existsSync(edge)) apps.push({ id: 'edge', labelZh: 'Microsoft Edge', labelEn: 'Microsoft Edge' });
    } else if (process.platform === 'darwin') {
      apps.push({ id: 'textedit', labelZh: '文本编辑', labelEn: 'TextEdit' });
      apps.push({ id: 'safari', labelZh: 'Safari 浏览器', labelEn: 'Safari' });
    }
  }
  return { ok: true, apps, supportsSystemChooser: process.platform === 'win32' && !isDir };
}

async function openLocalFileWithApp(abs, appId) {
  if (appId === 'default') return openLocalFileWithDefault(abs);
  if (appId === 'vscode') return openLocalFileInVsCode(abs);
  if (process.platform === 'win32') {
    if (appId === 'notepad') {
      return runWin32LaunchAndRaise({
        mode: 'exe',
        cmd: 'notepad.exe',
        args: quoteWinArg(abs),
        targetPath: abs,
        hintProcs: ['notepad']
      });
    }
    if (appId === 'edge') {
      const edge = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      if (!fs.existsSync(edge)) return { ok: false, error: 'app_not_found' };
      return runWin32LaunchAndRaise({
        mode: 'exe',
        cmd: edge,
        args: quoteWinArg(abs),
        targetPath: abs,
        hintProcs: ['msedge']
      });
    }
    if (appId === 'chrome') {
      const chrome = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
      if (!fs.existsSync(chrome)) return { ok: false, error: 'app_not_found' };
      return runWin32LaunchAndRaise({
        mode: 'exe',
        cmd: chrome,
        args: quoteWinArg(abs),
        targetPath: abs,
        hintProcs: ['chrome']
      });
    }
    if (appId === 'system-chooser') {
      return runWin32LaunchAndRaise({
        mode: 'open-with-chooser',
        cmd: 'rundll32.exe',
        args: `shell32.dll,OpenAs_RunDLL "${abs.replace(/"/g, '')}"`,
        targetPath: abs,
        hintProcs: ['openwith', 'applicationframehost', 'rundll32'],
        fallbackArgs: ['shell32.dll,OpenAs_RunDLL', abs]
      });
    }
  } else if (process.platform === 'darwin') {
    if (appId === 'textedit') {
      execFile('open', ['-a', 'TextEdit', abs], () => {});
      return { ok: true };
    }
    if (appId === 'safari') {
      execFile('open', ['-a', 'Safari', abs], () => {});
      return { ok: true };
    }
  }
  return { ok: false, error: `unknown_app:${appId}` };
}

function saveLocalFileAsNative(abs, { lang = 'en' } = {}) {
  return new Promise((resolve) => {
    const st = fs.statSync(abs, { throwIfNoEntry: false });
    if (!st) return resolve({ ok: false, error: 'not_found' });
    if (st.isDirectory()) return resolve({ ok: false, error: 'is_directory' });
    const baseName = path.basename(abs);
    const dirName = path.dirname(abs);
    const ext = path.extname(baseName);
    const copyTo = (destPath) => {
      if (!destPath) return resolve({ ok: true, canceled: true });
      const resolvedDest = path.resolve(destPath);
      if (isBlockedOsOrCredentialPath(resolvedDest)) {
        return resolve({ ok: false, error: 'blocked_sensitive_path' });
      }
      try {
        fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
        fs.copyFileSync(abs, resolvedDest);
        return resolve({ ok: true, canceled: false, destPath: resolvedDest });
      } catch (err) {
        return resolve({ ok: false, error: String(err?.message || err) });
      }
    };

    if (process.platform === 'win32') {
      const safeExt = ext.replace(/[|;\r\n]/g, '');
      const filterStr = safeExt
        ? `${safeExt.slice(1).toUpperCase()} (*${safeExt})|*${safeExt}|All Files (*.*)|*.*`
        : 'All Files (*.*)|*.*';
      const ps = [
        "$ProgressPreference = 'SilentlyContinue'",
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -TypeDefinition $env:ANTI_CLAUDE_WIN32_CS -ErrorAction Stop',
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '[Win32UiActivator]::GrantForegroundAllowance()',
        '$owner = New-Object System.Windows.Forms.Form',
        '$owner.TopMost = $true',
        '$owner.ShowInTaskbar = $false',
        '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
        '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
        '$owner.Size = New-Object System.Drawing.Size(1, 1)',
        '$owner.Opacity = 0',
        '$owner.Show()',
        '[Win32UiActivator]::ForceForeground($owner.Handle)',
        '$liftState = @{ ticks = 0 }',
        '$liftTimer = New-Object System.Windows.Forms.Timer',
        '$liftTimer.Interval = 60',
        '$liftTimer.Add_Tick({ $liftState.ticks++; $h = [Win32UiActivator]::FindCurrentThreadDialog($owner.Handle); if ($h -ne [IntPtr]::Zero) { [Win32UiActivator]::ForceForeground($h); $liftTimer.Stop() } elseif ($liftState.ticks -ge 30) { $liftTimer.Stop() } })',
        '$liftTimer.Start()',
        '$dlg = New-Object System.Windows.Forms.SaveFileDialog',
        '$dlg.InitialDirectory = $env:ANTI_CLAUDE_SAVE_DIR',
        '$dlg.FileName = $env:ANTI_CLAUDE_SAVE_NAME',
        '$dlg.Filter = $env:ANTI_CLAUDE_SAVE_FILTER',
        '$dlg.OverwritePrompt = $true',
        'try { if ($dlg.ShowDialog($owner) -eq "OK") { [Console]::Out.Write($dlg.FileName) } } finally { $liftTimer.Dispose(); $owner.Close(); $owner.Dispose() }'
      ].join('; ');
      execFile(
        'powershell',
        ['-NoProfile', '-STA', '-Command', ps],
        {
          encoding: 'utf8',
          timeout: 120000,
          windowsHide: true,
          env: Object.assign({}, process.env, {
            ANTI_CLAUDE_SAVE_DIR: dirName,
            ANTI_CLAUDE_SAVE_NAME: baseName,
            ANTI_CLAUDE_SAVE_FILTER: filterStr,
            ANTI_CLAUDE_WIN32_CS: WIN32_UI_ACTIVATOR_CS
          })
        },
        (err, stdout) => {
          if (err || !stdout) return resolve({ ok: true, canceled: true });
          copyTo(String(stdout).trim());
        }
      );
      return;
    }
    if (process.platform === 'darwin') {
      const promptStr = lang === 'zh' ? '另存为' : 'Save As';
      const osaScript = [
        'on run argv',
        '  set promptText to item 1 of argv',
        '  set defName to item 2 of argv',
        '  set defDir to item 3 of argv',
        '  activate',
        '  POSIX path of (choose file name with prompt promptText default name defName default location (POSIX file defDir))',
        'end run'
      ].join('\n');
      execFile(
        'osascript',
        ['-e', osaScript, promptStr, baseName, dirName],
        { encoding: 'utf8', timeout: 120000 },
        (err, stdout, stderr) => {
          if (err) {
            const msg = `${err.message || ''}\n${stderr || ''}`;
            if (/User canceled|-128/i.test(msg)) return resolve({ ok: true, canceled: true });
            return resolve({ ok: false, error: msg.trim() || 'save_as_failed' });
          }
          copyTo(String(stdout || '').trim());
        }
      );
      return;
    }
    resolve({ ok: false, error: 'unsupported_platform' });
  });
}

export function readConversationFileContent(rawPath) {
  const v = resolveValidatedConversationPath(rawPath);
  if (!v.ok) return v;
  if (v.st.isDirectory()) return { ok: false, error: 'is_directory' };
  if (!v.st.isFile()) return { ok: false, error: 'not_a_file' };
  const maxBytes = 2 * 1024 * 1024;
  if (v.st.size > maxBytes) return { ok: false, error: 'file_too_large', size: v.st.size };
  try {
    const buf = fs.readFileSync(v.abs);
    const probeLen = Math.min(buf.length, 8192);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return { ok: false, error: 'binary_file' };
    }
    return { ok: true, content: buf.toString('utf8'), size: buf.length };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function formatYamlScalar(raw, alwaysQuote = false) {
  const s = String(raw ?? '').replace(/\r?\n/g, ' ').trim();
  if (
    !alwaysQuote &&
    /^[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9._\-\s\u4e00-\u9fff]*$/.test(s) &&
    !/[:#\[\]{}&*!|>'"%@`,?\\]/.test(s) &&
    !/^(?:true|false|null|yes|no|on|off|~)$/i.test(s)
  ) {
    return s;
  }
  return JSON.stringify(s);
}

function sanitizeSkillFolderName(rawName) {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

export function createLocalSkill(payload, { skillsDir = GLOBAL_SKILLS_DIR } = {}) {
  const rawName = String(payload?.name || '').trim();
  const description = String(payload?.description || '').trim();
  const instructions = String(payload?.instructions || '').replace(/\r\n/g, '\n').trim();
  if (!rawName || !description || !instructions) {
    return { ok: false, error: 'required_fields_missing' };
  }
  const folderName = sanitizeSkillFolderName(rawName);
  if (!folderName) return { ok: false, error: 'invalid_skill_name' };
  fs.mkdirSync(skillsDir, { recursive: true });
  const targetDir = path.join(skillsDir, folderName);
  if (!isPathInsideDir(skillsDir, targetDir)) return { ok: false, error: 'invalid_skill_path' };
  if (fs.existsSync(targetDir) && !payload?.overwrite) {
    return { ok: false, error: 'skill_already_exists' };
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const yamlName = formatYamlScalar(rawName, false);
  const yamlDesc = formatYamlScalar(description, true);
  const content = `---\nname: ${yamlName}\ndescription: ${yamlDesc}\n---\n\n${instructions}\n`;
  const skillMdPath = path.join(targetDir, 'SKILL.md');
  writeAtomicUtf8(skillMdPath, content);
  return { ok: true, name: rawName, folderName, dirPath: targetDir, skillMdPath };
}

async function importLocalSkillNative() {
  const picked = await pickLocalFolderNative();
  if (!picked || !picked.ok || picked.canceled || !picked.folderPath) {
    return { ok: true, canceled: true };
  }
  const srcDir = path.resolve(picked.folderPath);
  const srcSkillMd = path.join(srcDir, 'SKILL.md');
  if (!fs.existsSync(srcSkillMd)) {
    return { ok: false, error: 'missing_skill_md' };
  }
  const baseName = sanitizeSkillFolderName(path.basename(srcDir));
  if (!baseName) return { ok: false, error: 'invalid_skill_name' };
  fs.mkdirSync(GLOBAL_SKILLS_DIR, { recursive: true });
  let destName = baseName;
  let destDir = path.join(GLOBAL_SKILLS_DIR, destName);
  let idx = 1;
  while (fs.existsSync(destDir)) {
    if (path.resolve(destDir) === srcDir) {
      return { ok: true, canceled: false, alreadyInstalled: true, folderName: destName, dirPath: destDir };
    }
    destName = `${baseName}-${idx++}`;
    destDir = path.join(GLOBAL_SKILLS_DIR, destName);
  }
  if (!isPathInsideDir(GLOBAL_SKILLS_DIR, destDir)) return { ok: false, error: 'invalid_skill_path' };
  fs.cpSync(srcDir, destDir, { recursive: true });
  return { ok: true, canceled: false, folderName: destName, dirPath: destDir, skillMdPath: path.join(destDir, 'SKILL.md') };
}

export function createLocalAgent(payload, { agentsDir = GLOBAL_AGENTS_DIR } = {}) {
  const rawName = String(payload?.name || '').trim();
  const description = String(payload?.description || '').trim();
  const systemPrompt = String(payload?.systemPrompt || '').replace(/\r\n/g, '\n').trim();
  if (!rawName || !description || !systemPrompt) {
    return { ok: false, error: 'required_fields_missing' };
  }
  const fileSlug = sanitizeSkillFolderName(rawName);
  if (!fileSlug) return { ok: false, error: 'invalid_agent_name' };
  if (RESERVED_AGENT_NAMES.has(fileSlug.toLowerCase())) {
    return { ok: false, error: 'reserved_agent_name' };
  }
  fs.mkdirSync(agentsDir, { recursive: true });
  const targetFile = path.join(agentsDir, `${fileSlug}.md`);
  if (!isPathInsideDir(agentsDir, targetFile)) return { ok: false, error: 'invalid_agent_path' };
  if (fs.existsSync(targetFile) && !payload?.overwrite) {
    return { ok: false, error: 'agent_already_exists' };
  }

  const roleMode = String(payload?.roleMode || 'subagent');
  const subagent = roleMode !== 'main_only';
  const mainAgent = roleMode === 'both' || roleMode === 'main_only';
  const rawTools = Array.isArray(payload?.tools) ? payload.tools : ['read_file', 'search_web'];
  const tools = rawTools.filter((t) => ALLOWED_AGENT_TOOLS.includes(t));
  const finalTools = tools.length ? tools : ['read_file'];

  const yamlName = formatYamlScalar(fileSlug, false);
  const yamlDesc = formatYamlScalar(description, true);
  const content = [
    '---',
    `name: ${yamlName}`,
    `description: ${yamlDesc}`,
    `subagent: ${subagent ? 'true' : 'false'}`,
    `mainAgent: ${mainAgent ? 'true' : 'false'}`,
    `tools: [${finalTools.join(', ')}]`,
    '---',
    '',
    systemPrompt,
    ''
  ].join('\n');
  writeAtomicUtf8(targetFile, content);
  return { ok: true, name: fileSlug, filePath: targetFile, dirPath: agentsDir };
}

async function importLocalAgentNative() {
  const picked = await pickLocalFilesNative();
  if (!picked || !picked.ok || picked.canceled || !Array.isArray(picked.paths) || picked.paths.length === 0) {
    return { ok: true, canceled: true };
  }
  const mdFiles = picked.paths.filter((p) => /\.md$/i.test(p) && fs.existsSync(p));
  if (!mdFiles.length) return { ok: false, error: 'missing_md_file' };
  fs.mkdirSync(GLOBAL_AGENTS_DIR, { recursive: true });
  const imported = [];
  for (const src of mdFiles) {
    const absSrc = path.resolve(src);
    const stem = sanitizeSkillFolderName(path.basename(absSrc, path.extname(absSrc)));
    if (!stem) continue;
    let destName = stem;
    let destPath = path.join(GLOBAL_AGENTS_DIR, `${destName}.md`);
    let idx = 1;
    while (fs.existsSync(destPath)) {
      if (path.resolve(destPath) === absSrc) break;
      destName = `${stem}-${idx++}`;
      destPath = path.join(GLOBAL_AGENTS_DIR, `${destName}.md`);
    }
    if (!isPathInsideDir(GLOBAL_AGENTS_DIR, destPath)) continue;
    if (path.resolve(destPath) !== absSrc) fs.copyFileSync(absSrc, destPath);
    imported.push({ name: destName, filePath: destPath });
  }
  if (!imported.length) return { ok: false, error: 'invalid_agent_name' };
  return { ok: true, canceled: false, imported, dirPath: GLOBAL_AGENTS_DIR };
}

const CONNECTOR_DISPLAY_OVERRIDES = {
  'chrome-devtools': 'Chrome devtools',
  'chrome-devtools_chrome-devtools': 'Chrome devtools',
  github: 'GitHub',
  gitlab: 'GitLab',
  playwright: 'Playwright',
  perplexity: 'Perplexity',
  gdrive: 'Google Drive',
  gcalendar: 'Google Calendar'
};

function prettifyConnectorName(rawId) {
  const s = String(rawId || '').trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (CONNECTOR_DISPLAY_OVERRIDES[lower]) return CONNECTOR_DISPLAY_OVERRIDES[lower];
  const spaced = s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : s;
}

const overviewGitCache = new Map();
const overviewGitInFlight = new Map();

function execGitAsync(absDir, args, timeoutMs = 1200) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', absDir, ...args],
      { timeout: timeoutMs, maxBuffer: 256 * 1024, encoding: 'utf8' },
      (err, stdout) => {
        if (err) resolve(null);
        else resolve(String(stdout || ''));
      }
    );
  });
}

function parseNumstatOutput(numstat) {
  let added = 0;
  let deleted = 0;
  if (!numstat) return { added, deleted };
  for (const line of numstat.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length >= 2) {
      const a = parseInt(parts[0], 10);
      const d = parseInt(parts[1], 10);
      if (Number.isFinite(a)) added += a;
      if (Number.isFinite(d)) deleted += d;
    }
  }
  return { added, deleted };
}

export async function readOverviewGitStatusAsync(absDir) {
  const now = Date.now();
  const cached = overviewGitCache.get(absDir);
  if (cached && now - cached.ts < 5000) return cached.git;
  if (overviewGitInFlight.has(absDir)) return overviewGitInFlight.get(absDir);

  const task = (async () => {
    let git = null;
    try {
      const [statusOut, headNumstat] = await Promise.all([
        execGitAsync(absDir, ['status', '--porcelain=v2', '--branch'], 1200),
        execGitAsync(absDir, ['diff', 'HEAD', '--numstat'], 1200)
      ]);
      if (statusOut !== null) {
        let branch = '';
        let changedFiles = 0;
        for (const line of statusOut.split(/\r?\n/)) {
          if (!line) continue;
          if (line.startsWith('# branch.head ')) {
            const rawHead = line.slice('# branch.head '.length).trim();
            branch = rawHead === '(detached)' ? 'HEAD' : rawHead;
          } else if (!line.startsWith('#')) {
            changedFiles += 1;
          }
        }
        if (branch) {
          let numstatText = headNumstat;
          if (numstatText === null && changedFiles > 0) {
            /* Unborn branch without HEAD commit: fall back to unstaged + cached numstat */
            const [unstaged, staged] = await Promise.all([
              execGitAsync(absDir, ['diff', '--numstat'], 1000),
              execGitAsync(absDir, ['diff', '--cached', '--numstat'], 1000)
            ]);
            numstatText = `${unstaged || ''}\n${staged || ''}`;
          }
          const { added, deleted } = parseNumstatOutput(numstatText);
          git = { branch, added, deleted, changedFiles };
        }
      }
    } catch {
      git = null;
    }
    setBounded(overviewGitCache, absDir, { ts: Date.now(), git }, 32);
    return git;
  })().finally(() => {
    overviewGitInFlight.delete(absDir);
  });

  overviewGitInFlight.set(absDir, task);
  return task;
}

function scanSkillsDirectory(dirPath, source, skillMap) {
  if (!dirPath) return;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    if (ent.name.startsWith('.')) continue;
    const skillDir = path.join(dirPath, ent.name);
    const skillMd = path.join(skillDir, 'SKILL.md');
    const st = fs.statSync(skillMd, { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    if (!skillMap.has(ent.name)) {
      skillMap.set(ent.name, { name: ent.name, path: skillMd, source });
    }
  }
}

function collectEnabledPlugins(configDir) {
  const rootCfg = readJsonOrFallback(path.join(configDir, 'config.json'), {});
  const pluginsCfg = rootCfg && typeof rootCfg.plugins === 'object' && rootCfg.plugins ? rootCfg.plugins : {};
  const pluginsRoot = path.join(configDir, 'plugins');
  const pluginNames = new Set(Object.keys(pluginsCfg));
  try {
    for (const ent of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
      if ((ent.isDirectory() || ent.isSymbolicLink()) && !ent.name.startsWith('.')) {
        pluginNames.add(ent.name);
      }
    }
  } catch {}
  const enabled = [];
  for (const name of pluginNames) {
    const cfg = pluginsCfg[name];
    if (cfg && typeof cfg === 'object' && cfg.enabled === false) continue;
    const dir = path.join(pluginsRoot, name);
    const st = fs.statSync(dir, { throwIfNoEntry: false });
    if (st && st.isDirectory()) {
      enabled.push({
        name,
        cfg: cfg && typeof cfg === 'object' ? cfg : {},
        dir
      });
    }
  }
  return enabled;
}

export function collectOverviewSnapshot(payload = {}, opts = {}) {
  const explicitOverride = Boolean(opts.homeDir || opts.geminiDir || opts.configDir || opts.skillsDir || opts.agentsDir);
  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : HOME;
  const geminiDir = opts.geminiDir ? path.resolve(opts.geminiDir) : path.join(homeDir, '.gemini');
  const configDir = opts.configDir ? path.resolve(opts.configDir) : path.join(geminiDir, 'config');
  const skillsDir = opts.skillsDir ? path.resolve(opts.skillsDir) : GLOBAL_SKILLS_DIR;
  const agentsDir = opts.agentsDir ? path.resolve(opts.agentsDir) : GLOBAL_AGENTS_DIR;
  const builtinSkillsDir = opts.builtinSkillsDir
    ? path.resolve(opts.builtinSkillsDir)
    : path.join(geminiDir, 'antigravity', 'builtin', 'skills');
  const extraGeminiDirs = Array.isArray(opts.extraGeminiDirs)
    ? opts.extraGeminiDirs.filter((d) => typeof d === 'string' && d.trim())
    : explicitOverride
      ? []
      : discoverWslGeminiDirs();
  const skipGit = Boolean(opts.skipGit);

  let absDir = '';
  const rawDir = typeof payload?.dirPath === 'string' ? payload.dirPath.trim() : '';
  if (rawDir) {
    const resolved = resolveLocalProjectDir(rawDir);
    if (resolved) absDir = resolved;
  }

  const workspace = {
    dirPath: absDir,
    name: absDir ? path.basename(absDir) || absDir : '',
    git: opts.gitResolved !== undefined ? opts.gitResolved : null
  };

  const sources = [
    {
      geminiDir,
      configDir,
      skillsDir,
      agentsDir,
      builtinSkillsDir
    }
  ];
  const seenGeminiRoots = new Set([normalizePathForCompare(geminiDir)]);
  for (const extraDir of extraGeminiDirs) {
    const norm = normalizePathForCompare(extraDir);
    if (seenGeminiRoots.has(norm)) continue;
    seenGeminiRoots.add(norm);
    const eCfg = path.join(extraDir, 'config');
    sources.push({
      geminiDir: extraDir,
      configDir: eCfg,
      skillsDir: path.join(eCfg, 'skills'),
      agentsDir: path.join(eCfg, 'agents'),
      builtinSkillsDir: path.join(extraDir, 'antigravity', 'builtin', 'skills')
    });
  }

  const sourcePlugins = sources.map((src) => ({ src, enabledPlugins: collectEnabledPlugins(src.configDir) }));

  /* 1. Rules / Memory files */
  const rules = [];
  const seenRuleLabels = new Set();
  for (const { src } of sourcePlugins) {
    const globalAgentsPath = path.join(src.geminiDir, 'AGENTS.md');
    const globalAst = fs.statSync(globalAgentsPath, { throwIfNoEntry: false });
    if (globalAst && globalAst.isFile() && !seenRuleLabels.has('global:~/.gemini/AGENTS.md')) {
      seenRuleLabels.add('global:~/.gemini/AGENTS.md');
      rules.push({
        label: '~/.gemini/AGENTS.md',
        path: globalAgentsPath,
        scope: 'global',
        bytes: globalAst.size
      });
    }
  }
  if (absDir) {
    const projAgentsPath = path.join(absDir, 'AGENTS.md');
    const projAst = fs.statSync(projAgentsPath, { throwIfNoEntry: false });
    if (projAst && projAst.isFile()) {
      rules.push({
        label: 'AGENTS.md',
        path: projAgentsPath,
        scope: 'project',
        bytes: projAst.size
      });
    }
  }
  for (const { enabledPlugins } of sourcePlugins) {
    for (const pl of enabledPlugins) {
      const rulesDir = path.join(pl.dir, 'rules');
      let ruleFiles = [];
      try {
        ruleFiles = fs.readdirSync(rulesDir).filter((f) => /\.md$/i.test(f));
      } catch {}
      for (const file of ruleFiles) {
        const label = `${pl.name}/${file}`;
        if (seenRuleLabels.has(`plugin:${label}`)) continue;
        const fp = path.join(rulesDir, file);
        const st = fs.statSync(fp, { throwIfNoEntry: false });
        if (st && st.isFile()) {
          seenRuleLabels.add(`plugin:${label}`);
          rules.push({
            label,
            path: fp,
            scope: 'plugin',
            bytes: st.size
          });
        }
      }
    }
  }

  /* 2. Skills (priority: user > plugin > builtin) */
  const skillMap = new Map();
  for (const { src } of sourcePlugins) scanSkillsDirectory(src.skillsDir, 'user', skillMap);
  for (const { enabledPlugins } of sourcePlugins) {
    for (const pl of enabledPlugins) {
      scanSkillsDirectory(path.join(pl.dir, 'skills'), 'plugin', skillMap);
    }
  }
  for (const { src } of sourcePlugins) scanSkillsDirectory(src.builtinSkillsDir, 'builtin', skillMap);
  const rankSource = { user: 0, plugin: 1, builtin: 2 };
  const allSkills = Array.from(skillMap.values()).sort((a, b) => {
    const r = (rankSource[a.source] ?? 9) - (rankSource[b.source] ?? 9);
    return r !== 0 ? r : a.name.localeCompare(b.name);
  });
  const userCount = allSkills.filter((s) => s.source === 'user').length;
  const skills = {
    total: allSkills.length,
    userCount,
    items: allSkills.slice(0, 80)
  };

  /* 3. Custom Agents */
  const agentItems = [];
  const seenAgentNames = new Set();
  const collectAgentMd = (dirPath, source) => {
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if ((!ent.isFile() && !ent.isSymbolicLink()) || !/\.md$/i.test(ent.name)) continue;
      const name = ent.name.replace(/\.md$/i, '');
      if (seenAgentNames.has(name)) continue;
      seenAgentNames.add(name);
      agentItems.push({ name, path: path.join(dirPath, ent.name), source });
    }
  };
  for (const { src } of sourcePlugins) collectAgentMd(src.agentsDir, 'user');
  for (const { enabledPlugins } of sourcePlugins) {
    for (const pl of enabledPlugins) {
      collectAgentMd(path.join(pl.dir, 'agents'), 'plugin');
    }
  }
  const agents = { total: agentItems.length, items: agentItems };

  /* 4. Connectors (never expose env/args/headers/command/tokens) */
  const connectors = [];
  const seenConnIds = new Set();
  for (const { src, enabledPlugins } of sourcePlugins) {
    const rootMcpPath = path.join(src.configDir, 'mcp_config.json');
    const rootMcp = readJsonOrFallback(rootMcpPath, null);
    if (rootMcp && typeof rootMcp.mcpServers === 'object' && rootMcp.mcpServers) {
      for (const [id, def] of Object.entries(rootMcp.mcpServers)) {
        if (!def || def.disabled === true || seenConnIds.has(id)) continue;
        seenConnIds.add(id);
        connectors.push({ id, name: prettifyConnectorName(id), kind: 'mcp', configPath: rootMcpPath });
      }
    }
    for (const pl of enabledPlugins) {
      const plMcpPath = path.join(pl.dir, 'mcp_config.json');
      const plMcp = readJsonOrFallback(plMcpPath, null);
      if (plMcp && typeof plMcp.mcpServers === 'object' && plMcp.mcpServers) {
        for (const [id, def] of Object.entries(plMcp.mcpServers)) {
          if (!def || def.disabled === true || seenConnIds.has(id)) continue;
          seenConnIds.add(id);
          connectors.push({ id, name: prettifyConnectorName(id), kind: 'mcp', configPath: plMcpPath });
        }
      }
      const plJsonPath = path.join(pl.dir, 'plugin.json');
      const plJson = readJsonOrFallback(plJsonPath, null);
      const hasAuth = fs.existsSync(path.join(pl.dir, 'auth.json'));
      const isExternalConnector = Boolean(
        plJson && (pl.cfg.installedFrom || plJson.auth || plJson.cli || plJson.mcp || hasAuth)
      );
      if (isExternalConnector && !seenConnIds.has(pl.name)) {
        seenConnIds.add(pl.name);
        connectors.push({
          id: pl.name,
          name: String(plJson.displayName || plJson.name || prettifyConnectorName(pl.name)),
          kind: 'plugin',
          configPath: plJsonPath
        });
      }
    }
  }

  return { ok: true, workspace, rules, skills, agents, connectors };
}

export async function collectOverviewSnapshotAsync(payload = {}, opts = {}) {
  const skipGit = Boolean(opts.skipGit);
  let absDir = '';
  const rawDir = typeof payload?.dirPath === 'string' ? payload.dirPath.trim() : '';
  if (rawDir) {
    const resolved = resolveLocalProjectDir(rawDir);
    if (resolved) absDir = resolved;
  }
  const gitResolved = absDir && !skipGit ? await readOverviewGitStatusAsync(absDir) : null;
  return collectOverviewSnapshot(payload, Object.assign({}, opts, { gitResolved }));
}

function getSafePluginDocRoots(configDir = path.join(HOME, '.gemini', 'config')) {
  const pluginsRoot = path.join(configDir, 'plugins');
  const roots = [];
  let entries = [];
  try {
    entries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return roots;
  }
  for (const ent of entries) {
    if ((!ent.isDirectory() && !ent.isSymbolicLink()) || ent.name.startsWith('.')) continue;
    for (const sub of ['skills', 'rules', 'agents']) {
      roots.push(path.join(pluginsRoot, ent.name, sub));
    }
  }
  return roots;
}

/* -------------------------------------------------------------------------- */
/* 4.6 Self-Version Inspection, Update Check & Live Hot-Upgrade Engine        */
/* -------------------------------------------------------------------------- */

function compareSemverStrings(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function execGitDetailedAsync(absDir, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', absDir, ...args],
      { timeout: timeoutMs, maxBuffer: 512 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message || err).trim().split(/\r?\n/)[0] || 'git_error';
          resolve({ ok: false, stdout: String(stdout || ''), error: msg });
        } else {
          resolve({ ok: true, stdout: String(stdout || ''), error: '' });
        }
      }
    );
  });
}

function sha256FileSafe(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

function parseTrailingJsonFromOutput(raw) {
  const s = String(raw || '');
  const starts = s.startsWith('{') ? [0] : [];
  for (let i = s.indexOf('\n{'); i !== -1; i = s.indexOf('\n{', i + 1)) starts.push(i + 1);
  for (let j = starts.length - 1; j >= 0; j--) {
    try {
      return JSON.parse(s.slice(starts[j]).trim());
    } catch {}
  }
  return null;
}

function isSupervisedByServiceManager() {
  if (process.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    try {
      const out = execFileSync('launchctl', ['print', `gui/${uid}/${DAEMON_LABEL}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000
      });
      let realSelf = __filename;
      try {
        realSelf = fs.realpathSync(__filename);
      } catch {}
      const matchesSelf = out.includes(__filename) || out.includes(realSelf);
      const isDisabled = /\bstate\s*=\s*disabled\b/i.test(out);
      return Boolean(matchesSelf && !isDisabled);
    } catch {
      return false;
    }
  }
  if (process.platform === 'linux') {
    try {
      execFileSync('systemctl', ['--user', 'is-active', '--quiet', 'anti-claude-daemon.service'], { stdio: 'ignore', timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function scheduleSelfDaemonRestart() {
  if (RUN_ONCE || process.env.ANTI_CLAUDE_NO_DAEMON_RESTART === '1') return;
  setTimeout(() => {
    try {
      removeOwnPidFile();
      if (!isSupervisedByServiceManager()) {
        const child = spawn(process.execPath, [__filename, '--user-dir', USER_DIR], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        child.unref();
      }
    } catch {}
    process.exit(0);
  }, 450);
}

let remoteCheckInFlight = null;
let upgradeInFlightPromise = null;

async function inspectRepoUpdateStatusImpl({
  repoRoot = REPO_ROOT,
  stateDir = STATE_DIR,
  fetchRemote = false,
  allowNetwork = process.env.ANTI_CLAUDE_NO_NETWORK !== '1'
} = {}) {
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = readJsonOrFallback(pkgPath, {});
  const currentVersion = String(pkg?.version || '0.0.0').trim() || '0.0.0';
  const isGitRepo = fs.existsSync(path.join(repoRoot, '.git'));
  const cacheFile = path.join(stateDir, 'update-check.json');
  const statusFile = path.join(stateDir, 'upgrade-status.json');
  const cached = readJsonOrFallback(cacheFile, null);
  const lastUpgrade = readJsonOrFallback(statusFile, null);

  if (isGitRepo) {
    const [headOut, branchOut, dirtyOut] = await Promise.all([
      execGitAsync(repoRoot, ['rev-parse', '--short', 'HEAD'], 2000),
      execGitAsync(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], 2000),
      execGitAsync(repoRoot, ['status', '--porcelain', '--untracked-files=no'], 2000)
    ]);
    const currentHead = String(headOut || '').trim();
    const branch = String(branchOut || '').trim() || 'main';
    const isDirty = Boolean(dirtyOut && dirtyOut.trim().length > 0);

    if (fetchRemote && allowNetwork) {
      const fetchRes = await execGitDetailedAsync(repoRoot, ['fetch', '--quiet', 'origin'], 15000);
      if (!fetchRes.ok) {
        return {
          ok: false,
          error: fetchRes.error || 'fetch_failed',
          currentVersion,
          currentHead,
          branch,
          isGitRepo: true,
          isDirty,
          diverged: false,
          hasUpdate: false,
          canUpgrade: !isDirty,
          blockReason: isDirty ? 'dirty_working_tree' : '',
          latestVersion: cached?.latestVersion || currentVersion,
          latestHead: cached?.latestHead || currentHead,
          latestSubject: cached?.latestSubject || '',
          behindCount: Number(cached?.behindCount) || 0,
          aheadCount: Number(cached?.aheadCount) || 0,
          checkedAt: Number(cached?.checkedAt) || 0,
          lastUpgrade
        };
      }
    }

    let upstreamRef = '';
    for (const candidate of ['@{u}', `origin/${branch}`, 'origin/main']) {
      const ok = await execGitAsync(repoRoot, ['rev-parse', '--verify', '--quiet', candidate], 1500);
      if (ok && ok.trim()) {
        upstreamRef = candidate;
        break;
      }
    }

    let aheadCount = 0;
    let behindCount = 0;
    let latestVersion = currentVersion;
    let latestHead = currentHead;
    let latestSubject = '';

    if (upstreamRef) {
      const [countsOut, remotePkgOut, upstreamHeadOut, pkgLogOut] = await Promise.all([
        execGitAsync(repoRoot, ['rev-list', '--left-right', '--count', `HEAD...${upstreamRef}`], 2000),
        execGitAsync(repoRoot, ['show', `${upstreamRef}:package.json`], 2000),
        execGitAsync(repoRoot, ['rev-parse', '--short', upstreamRef], 1500),
        execGitAsync(repoRoot, ['log', '-1', '--format=%s', upstreamRef, '--', 'package.json'], 2000)
      ]);
      if (countsOut) {
        const parts = countsOut.trim().split(/\s+/);
        aheadCount = parseInt(parts[0], 10) || 0;
        behindCount = parseInt(parts[1], 10) || 0;
      }
      if (remotePkgOut) {
        try {
          const parsedRemote = JSON.parse(remotePkgOut);
          if (parsedRemote && typeof parsedRemote.version === 'string' && parsedRemote.version.trim()) {
            latestVersion = parsedRemote.version.trim();
          }
        } catch {}
      }
      if (upstreamHeadOut && upstreamHeadOut.trim()) {
        latestHead = upstreamHeadOut.trim();
      }
      if (pkgLogOut && pkgLogOut.trim()) {
        latestSubject = pkgLogOut.trim();
      } else {
        const tipLogOut = await execGitAsync(repoRoot, ['log', '-1', '--format=%s', upstreamRef], 1500);
        if (tipLogOut) latestSubject = tipLogOut.trim();
      }
    }

    const hasUpdate = behindCount > 0 && compareSemverStrings(latestVersion, currentVersion) > 0;
    const diverged = aheadCount > 0 && behindCount > 0;
    const isDetachedHead = branch === 'HEAD';
    const canUpgrade = !isDirty && !diverged && !isDetachedHead;
    const blockReason = isDirty
      ? 'dirty_working_tree'
      : isDetachedHead
        ? 'detached_head'
        : diverged
          ? 'branch_diverged'
          : '';
    const checkedAt = fetchRemote && allowNetwork ? Date.now() : Number(cached?.checkedAt) || 0;

    if (
      (fetchRemote && allowNetwork) ||
      (cached && cached.currentHeadAtCheck && cached.currentHeadAtCheck !== currentHead) ||
      (cached && Boolean(cached.hasUpdate) !== hasUpdate)
    ) {
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        writeAtomicUtf8(
          cacheFile,
          `${JSON.stringify(
            {
              checkedAt: checkedAt || Date.now(),
              currentHeadAtCheck: currentHead,
              latestVersion,
              latestHead,
              latestSubject,
              behindCount,
              aheadCount,
              hasUpdate
            },
            null,
            2
          )}\n`
        );
      } catch {}
    }

    return {
      ok: true,
      currentVersion,
      currentHead,
      branch,
      isGitRepo: true,
      isDirty,
      diverged,
      hasUpdate,
      canUpgrade,
      blockReason,
      latestVersion,
      latestHead,
      latestSubject,
      behindCount,
      aheadCount,
      checkedAt,
      lastUpgrade
    };
  }

  let latestVersion = cached?.latestVersion || currentVersion;
  let checkedAt = Number(cached?.checkedAt) || 0;
  let hasUpdate = compareSemverStrings(latestVersion, currentVersion) > 0;

  if (fetchRemote && allowNetwork && typeof fetch === 'function') {
    try {
      const instState = readJsonOrFallback(path.join(stateDir, 'install-state.json'), null);
      const repoMatch = String(instState?.repoUrl || '').match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
      const ghSlug = repoMatch ? repoMatch[1] : 'hongqi7/Anti-Claude';
      const resp = await fetch(`https://raw.githubusercontent.com/${ghSlug}/main/package.json`, {
        signal: AbortSignal.timeout(8000)
      });
      if (!resp.ok) {
        return {
          ok: false,
          error: `http_${resp.status}`,
          currentVersion,
          currentHead: '',
          branch: '',
          isGitRepo: false,
          isDirty: false,
          diverged: false,
          hasUpdate,
          canUpgrade: false,
          blockReason: 'not_git_checkout',
          latestVersion,
          latestHead: '',
          latestSubject: '',
          behindCount: hasUpdate ? 1 : 0,
          aheadCount: 0,
          checkedAt,
          lastUpgrade
        };
      }
      const remotePkg = await resp.json();
      if (remotePkg && typeof remotePkg.version === 'string' && remotePkg.version.trim()) {
        latestVersion = remotePkg.version.trim();
      }
      checkedAt = Date.now();
      hasUpdate = compareSemverStrings(latestVersion, currentVersion) > 0;
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        writeAtomicUtf8(
          cacheFile,
          `${JSON.stringify(
            {
              checkedAt,
              currentHeadAtCheck: '',
              latestVersion,
              latestHead: '',
              latestSubject: '',
              behindCount: hasUpdate ? 1 : 0,
              aheadCount: 0,
              hasUpdate
            },
            null,
            2
          )}\n`
        );
      } catch {}
    } catch (err) {
      return {
        ok: false,
        error: String(err?.message || err || 'fetch_failed'),
        currentVersion,
        currentHead: '',
        branch: '',
        isGitRepo: false,
        isDirty: false,
        diverged: false,
        hasUpdate,
        canUpgrade: false,
        blockReason: 'not_git_checkout',
        latestVersion,
        latestHead: '',
        latestSubject: '',
        behindCount: hasUpdate ? 1 : 0,
        aheadCount: 0,
        checkedAt,
        lastUpgrade
      };
    }
  }

  return {
    ok: true,
    currentVersion,
    currentHead: '',
    branch: '',
    isGitRepo: false,
    isDirty: false,
    diverged: false,
    hasUpdate,
    canUpgrade: false,
    blockReason: 'not_git_checkout',
    latestVersion,
    latestHead: '',
    latestSubject: '',
    behindCount: hasUpdate ? 1 : 0,
    aheadCount: 0,
    checkedAt,
    lastUpgrade
  };
}

async function inspectRepoUpdateStatus(opts = {}) {
  const isDefault = (!opts.repoRoot || path.resolve(opts.repoRoot) === REPO_ROOT) && (!opts.stateDir || path.resolve(opts.stateDir) === STATE_DIR);
  if (isDefault && opts.fetchRemote) {
    if (remoteCheckInFlight) return remoteCheckInFlight;
    remoteCheckInFlight = inspectRepoUpdateStatusImpl(opts).finally(() => {
      remoteCheckInFlight = null;
    });
    return remoteCheckInFlight;
  }
  return inspectRepoUpdateStatusImpl(opts);
}

async function executeRepoUpgradeImpl({
  repoRoot = REPO_ROOT,
  stateDir = STATE_DIR,
  envOverrides = null,
  triggerLiveReinject = true
} = {}) {
  const status = await inspectRepoUpdateStatusImpl({ repoRoot, stateDir, fetchRemote: false });
  if (!status.isGitRepo) return { ok: false, error: 'not_git_checkout', status };
  if (status.isDirty) return { ok: false, error: 'dirty_working_tree', status };
  if (status.branch === 'HEAD') return { ok: false, error: 'detached_head', status };
  if (status.diverged) return { ok: false, error: 'branch_diverged', status };

  const installScript = path.join(repoRoot, 'install.mjs');
  if (!fs.existsSync(installScript)) return { ok: false, error: 'missing_installer', status };

  const daemonScriptPath = path.join(repoRoot, 'core', 'daemon.mjs');
  const daemonShaBefore = sha256FileSafe(daemonScriptPath);

  const execRes = await new Promise((resolve) => {
    execFile(
      process.execPath,
      [installScript, 'sync-upgrade', '--force', '--ui-upgrade', '--skip-daemon-restart'],
      {
        cwd: repoRoot,
        timeout: 90000,
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
        env: envOverrides ? { ...process.env, ...envOverrides } : process.env
      },
      (err, stdout, stderr) => {
        resolve({
          exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          errMsg: err ? String(err.message || err) : ''
        });
      }
    );
  });

  const out = parseTrailingJsonFromOutput(execRes.stdout);
  if (execRes.exitCode !== 0 || out?.status === 'failed' || out?.noop) {
    const stderrLine = execRes.stderr.trim().split(/\r?\n/)[0] || '';
    const errReason =
      (out?.validation && out.validation.ok === false ? 'validation_failed' : '') ||
      out?.reason ||
      out?.selfPull?.error ||
      (Array.isArray(out?.critical) && out.critical[0]) ||
      stderrLine ||
      execRes.errMsg ||
      'upgrade_failed';
    return {
      ok: false,
      error: errReason,
      rolledBack: Boolean(out?.rolledBack),
      details: out
    };
  }

  const afterStatus = await inspectRepoUpdateStatusImpl({ repoRoot, stateDir, fetchRemote: false });
  const daemonShaAfter = sha256FileSafe(daemonScriptPath);
  const daemonChanged = Boolean(daemonShaBefore && daemonShaAfter && daemonShaBefore !== daemonShaAfter);
  const upgraded = compareSemverStrings(afterStatus.currentVersion, status.currentVersion) > 0;
  const alreadyLatest = !upgraded;
  const conflicts = Array.isArray(out?.userLayer?.conflicts) ? out.userLayer.conflicts : [];
  const now = Date.now();

  try {
    fs.mkdirSync(stateDir, { recursive: true });
    writeAtomicUtf8(
      path.join(stateDir, 'update-check.json'),
      `${JSON.stringify(
        {
          checkedAt: now,
          currentHeadAtCheck: afterStatus.currentHead,
          latestVersion: afterStatus.currentVersion,
          latestHead: afterStatus.currentHead,
          latestSubject: afterStatus.latestSubject || '',
          behindCount: 0,
          aheadCount: afterStatus.aheadCount || 0,
          hasUpdate: false
        },
        null,
        2
      )}\n`
    );
    writeAtomicUtf8(
      path.join(stateDir, 'upgrade-status.json'),
      `${JSON.stringify(
        {
          state: 'succeeded',
          finishedAt: now,
          fromVersion: status.currentVersion,
          toVersion: afterStatus.currentVersion,
          fromHead: status.currentHead,
          toHead: afterStatus.currentHead,
          alreadyLatest,
          conflicts,
          daemonChanged
        },
        null,
        2
      )}\n`
    );
  } catch {}

  if (triggerLiveReinject && path.resolve(repoRoot) === REPO_ROOT) {
    setTimeout(async () => {
      try {
        const changed = rebuildBundleIfNeeded();
        if (changed) {
          const tasks = [];
          for (const [, target] of attachedTargets.entries()) {
            if (target.hostConfirmed) {
              tasks.push(target.updateNewDocScript().catch(() => {}));
              tasks.push(target.injectNow().catch(() => {}));
            }
          }
          if (tasks.length) await Promise.allSettled(tasks);
        }
      } catch {}
      if (daemonChanged) scheduleSelfDaemonRestart();
    }, 80);
  }

  return {
    ok: true,
    upgraded,
    alreadyLatest,
    fromVersion: status.currentVersion,
    toVersion: afterStatus.currentVersion,
    fromHead: status.currentHead,
    toHead: afterStatus.currentHead,
    conflicts,
    daemonRestarting: daemonChanged,
    status: Object.assign({}, afterStatus, { hasUpdate: false, behindCount: 0, checkedAt: now })
  };
}

async function executeRepoUpgrade(opts = {}) {
  const isDefault = (!opts.repoRoot || path.resolve(opts.repoRoot) === REPO_ROOT) && (!opts.stateDir || path.resolve(opts.stateDir) === STATE_DIR);
  if (isDefault) {
    if (upgradeInFlightPromise) return upgradeInFlightPromise;
    upgradeInFlightPromise = executeRepoUpgradeImpl(opts).finally(() => {
      upgradeInFlightPromise = null;
    });
    return upgradeInFlightPromise;
  }
  return executeRepoUpgradeImpl(opts);
}

export async function handleProjectRpcRequest(rawPayload, callerEntry = null, rpcOpts = {}) {
  let req;
  try {
    req = JSON.parse(String(rawPayload || '{}'));
  } catch {
    return null;
  }
  const reqId = req?.reqId;
  const action = req?.action;
  const payload = req?.payload || {};
  if (!reqId || !action) return null;

  try {
    if (action === 'saveUiPrefs') {
      const res = saveUiPrefs(payload);
      rebuildBundleIfNeeded();
      if (callerEntry && callerEntry.hostConfirmed) {
        callerEntry.injectedBundleHash = cachedBundleHash;
        await callerEntry.updateNewDocScript().catch(() => {});
      }
      for (const [, other] of attachedTargets.entries()) {
        if (other !== callerEntry && other.hostConfirmed) {
          other.updateNewDocScript().catch(() => {});
          other.checkAndInject(true).catch(() => {});
        }
      }
      return { reqId, result: res };
    }
    if (action === 'listContexts') {
      const paths = Array.isArray(payload.paths) ? payload.paths.slice(0, 80) : [];
      const projectIds = Array.isArray(payload.projectIds) ? payload.projectIds.slice(0, 120) : [];
      const contexts = {};
      for (const raw of paths) {
        const res = readProjectContext(raw);
        if (res.ok) contexts[raw] = res;
      }
      const projectMtimes = {};
      const projectDirs = [NATIVE_PROJECTS_DIR, ...discoverWslGeminiDirs().map((g) => path.join(g, 'config', 'projects'))];
      for (const rawId of projectIds) {
        const id = String(rawId || '').trim();
        if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) continue;
        for (const projDir of projectDirs) {
          const projFile = path.join(projDir, `${id}.json`);
          if (!isPathInsideDir(projDir, projFile)) continue;
          try {
            const st = fs.statSync(projFile, { throwIfNoEntry: false });
            if (st && st.isFile()) {
              projectMtimes[id] = Math.floor(st.mtimeMs);
              break;
            }
          } catch {}
        }
      }
      return { reqId, result: { ok: true, contexts, projectMtimes } };
    }
    if (action === 'readContext') {
      return { reqId, result: readProjectContext(payload.dirPath) };
    }
    if (action === 'saveContext') {
      return { reqId, result: saveProjectContext(payload) };
    }
    if (action === 'pickFiles') {
      const res = await pickLocalFilesNative();
      return { reqId, result: res };
    }
    if (action === 'pickFolder') {
      const res = await pickLocalFolderNative();
      return { reqId, result: res };
    }
    if (action === 'saveScheduledTask') {
      return { reqId, result: saveProjectScheduledTask(payload) };
    }
    if (action === 'deleteScheduledTask') {
      return { reqId, result: deleteProjectScheduledTask(payload) };
    }
    if (action === 'openSkillsDir') {
      fs.mkdirSync(GLOBAL_SKILLS_DIR, { recursive: true });
      return { reqId, result: await revealLocalPath(GLOBAL_SKILLS_DIR, { openFolderContents: true }) };
    }
    if (action === 'createLocalSkill') {
      return { reqId, result: createLocalSkill(payload) };
    }
    if (action === 'importLocalSkill') {
      const res = await importLocalSkillNative();
      return { reqId, result: res };
    }
    if (action === 'openAgentsDir') {
      fs.mkdirSync(GLOBAL_AGENTS_DIR, { recursive: true });
      return { reqId, result: await revealLocalPath(GLOBAL_AGENTS_DIR, { openFolderContents: true }) };
    }
    if (action === 'createLocalAgent') {
      return { reqId, result: createLocalAgent(payload) };
    }
    if (action === 'importLocalAgent') {
      const res = await importLocalAgentNative();
      return { reqId, result: res };
    }
    if (action === 'getVersionStatus') {
      const result = await inspectRepoUpdateStatus({ fetchRemote: Boolean(payload?.fetchRemote) });
      return { reqId, result };
    }
    if (action === 'triggerAppUpgrade') {
      const result = await executeRepoUpgrade();
      return { reqId, result };
    }
    if (action === 'getOverviewSnapshot') {
      const result = await collectOverviewSnapshotAsync(payload);
      return { reqId, result };
    }
    if (action === 'revealFile') {
      const rawTarget = typeof payload?.targetPath === 'string' ? payload.targetPath.trim() : '';
      if (!rawTarget) return { reqId, result: { ok: false, error: 'missing_path' } };
      const absTarget = fromFileUriSafe(rawTarget) || path.resolve(rawTarget);
      const explicitProj = resolveLocalProjectDir(payload?.dirPath);
      const globalAgentsFiles = [
        path.join(HOME, '.gemini', 'AGENTS.md'),
        ...discoverWslGeminiDirs().map((g) => path.join(g, 'AGENTS.md'))
      ];
      const builtinRootDir = path.join(HOME, '.gemini', 'antigravity', 'builtin');
      const brainRootDir = path.join(HOME, '.gemini', 'antigravity', 'brain');
      const wslRoots = [];
      for (const g of discoverWslGeminiDirs()) {
        const cfg = path.join(g, 'config');
        wslRoots.push(
          path.join(cfg, 'skills'),
          path.join(cfg, 'agents'),
          path.join(g, 'antigravity', 'builtin'),
          path.join(g, 'antigravity', 'brain')
        );
        wslRoots.push(...getSafePluginDocRoots(cfg));
      }
      const allowedRoots = [
        ...(explicitProj ? [explicitProj] : []),
        ...getRegisteredProjectDirs(),
        GLOBAL_SKILLS_DIR,
        GLOBAL_AGENTS_DIR,
        builtinRootDir,
        brainRootDir,
        ...getSafePluginDocRoots(),
        ...wslRoots
      ];
      const normTarget = normalizePathForCompare(absTarget);
      const authorized =
        globalAgentsFiles.some((f) => normalizePathForCompare(f) === normTarget) ||
        allowedRoots.some((root) => normTarget === normalizePathForCompare(root) || isPathInsideDir(root, absTarget));
      if (!authorized) {
        return { reqId, result: { ok: false, error: 'path_outside_project' } };
      }
      const revealOpts = {
        openFolderContents: Boolean(payload?.openFolder),
        fallbackToParent: Boolean(payload?.fallbackToParent)
      };
      if (typeof rpcOpts?.execRunner === 'function') revealOpts.execRunner = rpcOpts.execRunner;
      if (typeof rpcOpts?.platform === 'string') revealOpts.platform = rpcOpts.platform;
      return { reqId, result: await revealLocalPath(absTarget, revealOpts) };
    }
    if (action === 'statPaths') {
      return { reqId, result: statConversationPaths(payload?.paths) };
    }
    if (action === 'fileMenuAction') {
      const op = typeof payload?.op === 'string' ? payload.op.trim() : '';
      const v = resolveValidatedConversationPath(payload?.targetPath);
      if (!v.ok) {
        if (op === 'reveal' && payload?.fallbackToParent && payload?.targetPath) {
          const rawStr = String(payload.targetPath).trim();
          const absFallback = fromFileUriSafe(rawStr) || path.resolve(rawStr);
          if (!isBlockedOsOrCredentialPath(absFallback)) {
            return { reqId, result: await revealLocalPath(absFallback, { openFolderContents: false, fallbackToParent: true }) };
          }
        }
        return { reqId, result: v };
      }
      if (op === 'open') return { reqId, result: await openLocalFileWithDefault(v.abs) };
      if (op === 'vscode') return { reqId, result: await openLocalFileInVsCode(v.abs) };
      if (op === 'listOpenWith') return { reqId, result: detectOpenWithApps(v.abs, v.st.isDirectory()) };
      if (op === 'openWithApp') return { reqId, result: await openLocalFileWithApp(v.abs, String(payload?.appId || '')) };
      if (op === 'saveAs') return { reqId, result: await saveLocalFileAsNative(v.abs, { lang: payload?.lang === 'zh' ? 'zh' : 'en' }) };
      if (op === 'readContent') return { reqId, result: readConversationFileContent(v.abs) };
      if (op === 'reveal') return { reqId, result: await revealLocalPath(v.abs, { openFolderContents: false, fallbackToParent: Boolean(payload?.fallbackToParent) }) };
      return { reqId, result: { ok: false, error: `unknown_file_op:${op}` } };
    }
    return { reqId, result: { ok: false, error: `unknown_action:${action}` } };
  } catch (err) {
    return { reqId, result: { ok: false, error: String(err?.message || err) } };
  }
}

/* -------------------------------------------------------------------------- */
/* 5. CDP Target Discovery, Host Verification & Session Attachment            */
/* -------------------------------------------------------------------------- */

const attachedTargets = new Map();
const skippedNonHostTargets = new Map();
const targetThemeModes = new Map();
const fallbackBackoffUntil = new Map();

export function isAllowedOrigin(rawUrl) {
  const s = String(rawUrl || '');
  if (!s || s === 'about:blank') return false;
  if (s.startsWith('plugin://swarm--') || s.startsWith('vscode-file://')) return true;
  if (s.startsWith('file://')) {
    return /\/Antigravity\.app\/|\/antigravity\/resources\/|\/workbench\.html\b|\/jetski\b/i.test(s);
  }
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  } catch {
    return false;
  }
}

function getOriginKey(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(rawUrl || '');
  }
}

async function fetchTargets(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { ok: false, targets: [] };
    const list = await res.json();
    return { ok: true, targets: Array.isArray(list) ? list : [] };
  } catch {
    return { ok: false, targets: [] };
  }
}

async function isAntigravityFallbackPort(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const info = await res.json();
    const ua = String(info?.['User-Agent'] || '');
    const browser = String(info?.Browser || '');
    if (/\bAntigravity\b/i.test(`${ua} ${browser}`)) return true;
    if (!/\bElectron\//i.test(`${ua} ${browser}`)) return false;
    const listRes = await fetchTargets(port);
    if (!listRes.ok) return false;
    return listRes.targets.some((t) =>
      /\bAntigravity\b|jetski|^plugin:\/\/swarm--/i.test(`${t?.title || ''} ${t?.url || ''}`)
    );
  } catch {
    return false;
  }
}

export const HOST_IDENTITY_PROBE_EXPR = `(function () {
  var loc = (typeof window !== 'undefined' && window.location) || {};
  var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  if (loc.protocol === 'plugin:' && /^swarm--/i.test(loc.hostname || '')) return 'swarm';
  if (/^plugin:\\/\\/swarm--/i.test(loc.href || '')) return 'swarm';
  if (loc.protocol === 'vscode-file:') {
    var docTitle = (typeof document !== 'undefined' && document.title) || '';
    if (/Antigravity/i.test(ua + ' ' + (loc.href || '') + ' ' + docTitle)) return 'host';
    return 'non_host';
  }
  if (loc.protocol === 'file:' && /\\/Antigravity\\.app\\/|\\/antigravity\\/resources\\//i.test(loc.href || '')) return 'host';
  var isElectronHost = /\\bElectron\\//i.test(ua);
  if (!isElectronHost) return 'non_host';
  /* Require the genuine non-configurable, frozen contextBridge preload object rather than page-forgeable DOM or globals */
  var en = typeof window !== 'undefined' ? window.electronNative : null;
  if (en && typeof en === 'object' && Object.isFrozen(en)) {
    var desc = Object.getOwnPropertyDescriptor(window, 'electronNative');
    var lockedOnWindow = Boolean(desc && desc.configurable === false && desc.writable === false);
    var isNativeFn = function (fn) {
      if (typeof fn !== 'function') return false;
      var name = String(fn.name || '');
      if (name.indexOf('bound ') === 0) return false;
      try { return Function.prototype.toString.call(fn).indexOf('[native code]') !== -1; } catch (_) { return false; }
    };
    if (lockedOnWindow && isNativeFn(en.getZoomLevel) && isNativeFn(en.setTitleBarOverlay) && isNativeFn(en.openExternal)) {
      return 'host';
    }
  }
  if (document.readyState === 'loading') return 'loading';
  return 'non_host';
})()`;

const NON_HOST_SKIP_TTL_MS = 15000;

function resolveParentHostTheme(page) {
  if (page.parentId && targetThemeModes.has(page.parentId)) {
    return targetThemeModes.get(page.parentId);
  }
  for (const [, mode] of targetThemeModes.entries()) {
    if (mode === 'dark' || mode === 'light') return mode;
  }
  return null;
}

export async function attachTarget(page, endpoint, opts = {}) {
  const readOnly = Boolean(opts && opts.readOnly);
  const wsUrl = String(page.webSocketDebuggerUrl || '').replace(/^ws:\/\/localhost:/i, 'ws://127.0.0.1:');
  if (!wsUrl) return;

  let ws;
  try {
    ws = new WebSocket(wsUrl);
  } catch {
    return;
  }

  let nextId = 1;
  let closed = false;
  const pending = new Map();

  const failAll = (reason) => {
    closed = true;
    for (const [, p] of pending) p.reject(new Error(reason));
    pending.clear();
  };

  const send = (method, params = {}, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      if (closed || ws.readyState !== WebSocket.OPEN) return reject(new Error('ws_not_open'));
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`cdp_timeout:${method}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e))
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });

  const entry = {
    id: page.id,
    type: page.type,
    url: page.url,
    parentId: page.parentId || null,
    endpoint,
    ws,
    send,
    hostConfirmed: false,
    mainFrameId: null,
    trustedContextId: null,
    rpcToken: '',
    rpcSessionId: '',
    navGen: 0,
    contextMeta: new Map(),
    defaultContextByFrame: new Map(),
    newDocScriptId: null,
    injectedBundleHash: '',
    watchedCascadeId: '',
    lastMetricsSig: '',
    revokeHostAuth() {
      entry.hostConfirmed = false;
      entry.trustedContextId = null;
      entry.rpcToken = '';
      entry.rpcSessionId = '';
      entry.injectedBundleHash = '';
    },
    isAuthorizedBindingCaller(executionContextId) {
      if (!entry.hostConfirmed) return false;
      if (entry.trustedContextId !== null) {
        return executionContextId === entry.trustedContextId;
      }
      if (typeof executionContextId === 'number' && entry.contextMeta.size > 0) {
        const meta = entry.contextMeta.get(executionContextId);
        if (!meta || !meta.isDefault) return false;
        if (entry.mainFrameId && meta.frameId && meta.frameId !== entry.mainFrameId) return false;
        if (meta.origin && meta.origin !== '://' && !isAllowedOrigin(meta.origin)) return false;
        return true;
      }
      return entry.contextMeta.size === 0;
    },
    updateTargetUrl(nextUrl) {
      entry.url = nextUrl;
      const m = String(nextUrl || '').match(/\/c\/([0-9a-f-]{36})/i);
      if (m && m[1] !== entry.watchedCascadeId) {
        entry.watchedCascadeId = m[1];
        entry.lastMetricsSig = '';
      }
    }
  };

  entry.updateTargetUrl(page.url);

  const evalInHostContext = (expression, returnByValue = false) => {
    const params = { expression, returnByValue };
    if (entry.trustedContextId !== null) params.contextId = entry.trustedContextId;
    return send('Runtime.evaluate', params);
  };

  const probeHostKind = async (contextId = null) => {
    let probeKind = 'non_host';
    for (let attempt = 0; attempt < 3; attempt++) {
      const evalParams = { expression: HOST_IDENTITY_PROBE_EXPR, returnByValue: true };
      if (contextId !== null) evalParams.contextId = contextId;
      const probeRes = await send('Runtime.evaluate', evalParams).catch(() => null);
      if (!probeRes) return 'error';
      probeKind = probeRes?.result?.result?.value || 'non_host';
      if (probeKind !== 'loading') break;
      await new Promise((r) => setTimeout(r, 150));
    }
    return probeKind;
  };

  const pushMetricsToTarget = async (cascadeId, force = false) => {
    if (
      !entry.hostConfirmed ||
      !activeConfig.enabled ||
      activeConfig.modules.antiClaudeEnabled === false ||
      activeConfig.modules.metrics === false ||
      page.type === 'iframe'
    ) {
      return;
    }
    const cid = cascadeId || entry.watchedCascadeId;
    if (!cid || !UUID_RE.test(cid)) return;
    const candidateConvDirs = [
      entry.endpoint.conversationsDir,
      ...(Array.isArray(entry.endpoint.extraConversationsDirs) ? entry.endpoint.extraConversationsDirs : []),
      ...discoverWslConversationsDirs()
    ];
    const payload = parseConversationMetrics(cid, candidateConvDirs);
    if (!payload) return;
    if (payload.transientError) {
      if (force && payload.cachedPayload) {
        await evalInHostContext(
          `window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload.cachedPayload)})`,
          false
        ).catch(() => {});
      }
      return;
    }
    if (!force && payload.sig && payload.sig === entry.lastMetricsSig) return;
    entry.lastMetricsSig = payload.sig || '';
    await evalInHostContext(
      `window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload)})`,
      false
    ).catch(() => {});
  };

  entry.syncMetricsForSession = async (force = false) => {
    if (!entry.hostConfirmed || page.type === 'iframe' || !activeConfig.enabled) return;
    if (!entry.watchedCascadeId) {
      const r = await evalInHostContext('window.__ag_watched_cascade_id || ""', true).catch(() => null);
      const cid = r?.result?.result?.value;
      if (cid && UUID_RE.test(cid)) entry.watchedCascadeId = cid;
    }
    if (entry.watchedCascadeId) {
      await pushMetricsToTarget(entry.watchedCascadeId, force);
    }
  };

  entry.updateNewDocScript = async () => {
    if (!entry.hostConfirmed) return;
    if (entry.newDocScriptId) {
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.newDocScriptId }).catch(() => {});
      entry.newDocScriptId = null;
    }
    if (!activeConfig.enabled) return;
    const hostMode = page.type === 'iframe' ? resolveParentHostTheme(page) : null;
    /* Never embed an RPC capability token in NewDocument scripts; tokens are issued only after post-navigation host verification */
    const scriptSource = buildRuntimeScript(hostMode, '');
    if (!scriptSource) return;
    const res = await send('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource }).catch(() => null);
    entry.newDocScriptId = res?.result?.identifier || null;
  };

  entry.injectNow = async (issueRpcAuth = true) => {
    if (!entry.hostConfirmed) return;
    const hostMode = page.type === 'iframe' ? resolveParentHostTheme(page) : null;
    if (issueRpcAuth && page.type === 'page') {
      if (!entry.rpcToken) entry.rpcToken = crypto.randomBytes(24).toString('hex');
      if (!entry.rpcSessionId) entry.rpcSessionId = crypto.randomBytes(12).toString('hex');
    }
    const scriptSource = buildRuntimeScript(
      hostMode,
      issueRpcAuth && page.type === 'page' ? entry.rpcToken : '',
      issueRpcAuth && page.type === 'page' ? entry.rpcSessionId : ''
    );
    if (!scriptSource) return;
    const evalRes = await evalInHostContext(scriptSource, true).catch(() => null);
    entry.injectedBundleHash = cachedBundleHash;
    const resolvedMode = evalRes?.result?.result?.value;
    if (page.type === 'page' && (resolvedMode === 'dark' || resolvedMode === 'light')) {
      targetThemeModes.set(page.id, resolvedMode);
    }
  };

  entry.checkAndInject = async (force = false) => {
    if (!entry.hostConfirmed) return;
    if (force || entry.injectedBundleHash !== cachedBundleHash) {
      await entry.injectNow();
      return;
    }
    if (!activeConfig.enabled) return;
    const needCustomJs = page.type === 'page' && activeConfig.modules.customJs !== false;
    const sessionCheck =
      page.type === 'page' && entry.rpcSessionId
        ? ` && window.__ag_rpc_session_id === ${JSON.stringify(entry.rpcSessionId)}`
        : '';
    const probe = await evalInHostContext(
      `(Boolean(window.__ag_master_paused) || Boolean(document.getElementById("ag-custom-fonts")))${sessionCheck} && (!document.body || !${needCustomJs} || Boolean(window.__ag_custom_js_mounted))`,
      true
    ).catch(() => null);
    if (probe?.result?.result?.value === false) {
      await entry.injectNow();
    }
  };

  const bindHostBindings = async () => {
    if (page.type !== 'page') return;
    const bindParams = (name) =>
      entry.trustedContextId !== null ? { name, executionContextId: entry.trustedContextId } : { name };
    for (const name of ['__agRequestMetrics', '__agSyncHostThemeMode', '__agProjectRpc']) {
      await send('Runtime.addBinding', bindParams(name)).catch(() =>
        send('Runtime.addBinding', { name }).catch(() => {})
      );
    }
  };

  entry.reverifyAfterNavigation = async (gen) => {
    if (closed || gen !== entry.navGen) return;
    if (!isAllowedOrigin(entry.url)) {
      skippedNonHostTargets.set(page.id, { origin: getOriginKey(entry.url), expiresAt: Date.now() + NON_HOST_SKIP_TTL_MS });
      try {
        ws.close();
      } catch {}
      return;
    }
    const candidateCtxId = (entry.mainFrameId && entry.defaultContextByFrame.get(entry.mainFrameId)) || null;
    const probeKind = await probeHostKind(candidateCtxId);
    if (closed || gen !== entry.navGen) return;
    if (probeKind === 'loading') {
      setTimeout(() => entry.reverifyAfterNavigation(gen).catch(() => {}), 200).unref?.();
      return;
    }
    if (probeKind !== 'host' && probeKind !== 'swarm') {
      skippedNonHostTargets.set(page.id, { origin: getOriginKey(entry.url), expiresAt: Date.now() + NON_HOST_SKIP_TTL_MS });
      try {
        ws.close();
      } catch {}
      return;
    }
    entry.trustedContextId =
      (entry.mainFrameId && entry.defaultContextByFrame.get(entry.mainFrameId)) ?? candidateCtxId ?? null;
    entry.hostConfirmed = true;
    if (readOnly) return;
    entry.rpcToken = page.type === 'page' ? crypto.randomBytes(24).toString('hex') : '';
    entry.rpcSessionId = page.type === 'page' ? crypto.randomBytes(12).toString('hex') : '';
    await bindHostBindings();
    await entry.injectNow();
    await entry.syncMetricsForSession(true);
  };

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.id) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        p.resolve(msg);
      }
      return;
    }
    if (msg.method === 'Runtime.executionContextCreated') {
      const ctx = msg.params?.context;
      if (ctx && typeof ctx.id === 'number') {
        const frameId = ctx.auxData?.frameId || null;
        const isDefault = ctx.auxData?.isDefault !== false && (!ctx.auxData?.type || ctx.auxData.type === 'default');
        entry.contextMeta.set(ctx.id, { frameId, isDefault, origin: String(ctx.origin || '') });
        if (isDefault && frameId) {
          entry.defaultContextByFrame.set(frameId, ctx.id);
          if (!entry.mainFrameId) entry.mainFrameId = frameId;
        }
      }
      return;
    }
    if (msg.method === 'Runtime.executionContextDestroyed') {
      const cid = msg.params?.executionContextId;
      if (typeof cid === 'number') {
        const meta = entry.contextMeta.get(cid);
        if (meta?.frameId && entry.defaultContextByFrame.get(meta.frameId) === cid) {
          entry.defaultContextByFrame.delete(meta.frameId);
        }
        entry.contextMeta.delete(cid);
        if (entry.trustedContextId === cid) {
          entry.revokeHostAuth();
        }
      }
      return;
    }
    if (msg.method === 'Runtime.executionContextsCleared') {
      entry.contextMeta.clear();
      entry.defaultContextByFrame.clear();
      entry.revokeHostAuth();
      return;
    }
    if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
      /* Top-level navigation: immediately revoke previous document's host & RPC authorization */
      entry.revokeHostAuth();
      const nextFrameId = msg.params?.frame?.id;
      if (nextFrameId) entry.mainFrameId = nextFrameId;
      entry.updateTargetUrl(msg.params?.frame?.url || entry.url);
      const gen = ++entry.navGen;
      setTimeout(() => {
        entry.reverifyAfterNavigation(gen).catch(() => {});
      }, 60);
      return;
    }
    if (!entry.hostConfirmed) return;
    if (msg.method === 'Runtime.bindingCalled') {
      const { name, payload, executionContextId } = msg.params || {};
      if (!entry.isAuthorizedBindingCaller(executionContextId)) return;
      if (name === '__agRequestMetrics' && payload && UUID_RE.test(payload)) {
        entry.watchedCascadeId = payload;
        entry.lastMetricsSig = '';
        pushMetricsToTarget(payload, true).catch(() => {});
      } else if (name === '__agSyncHostThemeMode' && (payload === 'dark' || payload === 'light')) {
        targetThemeModes.set(page.id, payload);
        for (const [, other] of attachedTargets.entries()) {
          if (other.type === 'iframe' && other.hostConfirmed) {
            other
              .send('Runtime.evaluate', {
                expression: `window.__ag_set_host_theme_mode && window.__ag_set_host_theme_mode(${JSON.stringify(payload)})`,
                returnByValue: false
              })
              .catch(() => {});
          }
        }
      } else if (name === '__agProjectRpc' && payload) {
        let parsedEnv = null;
        try {
          parsedEnv = JSON.parse(String(payload));
        } catch {
          return;
        }
        if (!entry.rpcToken || !parsedEnv || parsedEnv.token !== entry.rpcToken) {
          if (parsedEnv?.reqId) {
            evalInHostContext(
              `window.__ag_project_rpc_resolve && window.__ag_project_rpc_resolve(${JSON.stringify(parsedEnv.reqId)}, { ok: false, error: "unauthorized_context" })`,
              false
            ).catch(() => {});
          }
          return;
        }
        const expectedContextId = entry.trustedContextId;
        const expectedToken = entry.rpcToken;
        handleProjectRpcRequest(payload, entry)
          .then((reply) => {
            if (!reply || !entry.hostConfirmed || entry.rpcToken !== expectedToken || entry.trustedContextId !== expectedContextId) {
              return;
            }
            return evalInHostContext(
              `window.__ag_project_rpc_resolve && window.__ag_project_rpc_resolve(${JSON.stringify(reply.reqId)}, ${JSON.stringify(reply.result)})`,
              false
            ).catch(() => {});
          })
          .catch(() => {});
      }
    }
  });

  ws.addEventListener('close', () => {
    failAll('ws_closed');
    if (attachedTargets.get(page.id) === entry) {
      attachedTargets.delete(page.id);
      targetThemeModes.delete(page.id);
      if (attachedTargets.size === 0 && typeof wakeMacBootstrap === 'function') {
        wakeMacBootstrap();
      }
    }
  });
  ws.addEventListener('error', () => failAll('ws_error'));

  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('ws_open_timeout')), 2000);
      ws.addEventListener('open', () => (clearTimeout(t), resolve()), { once: true });
      ws.addEventListener('close', () => (clearTimeout(t), reject(new Error('ws_closed'))), { once: true });
      ws.addEventListener('error', () => (clearTimeout(t), reject(new Error('ws_error'))), { once: true });
    });

    await send('Page.enable').catch(() => {});
    const frameTreeRes = await send('Page.getFrameTree').catch(() => null);
    const rootFrameId = frameTreeRes?.result?.frameTree?.frame?.id || null;
    if (rootFrameId) entry.mainFrameId = rootFrameId;

    await send('Runtime.enable');

    const candidateCtxId = (entry.mainFrameId && entry.defaultContextByFrame.get(entry.mainFrameId)) || null;
    /* Verify this target is actually an Antigravity host window or swarm plugin (never inject into localhost user web apps) */
    const probeKind = await probeHostKind(candidateCtxId);

    if (probeKind === 'loading') {
      /* Still loading: do NOT add to skippedNonHostTargets so subsequent sync cycles retry cleanly */
      try {
        ws.close();
      } catch {}
      return;
    }

    if (probeKind !== 'host' && probeKind !== 'swarm') {
      skippedNonHostTargets.set(page.id, { origin: getOriginKey(page.url), expiresAt: Date.now() + NON_HOST_SKIP_TTL_MS });
      try {
        ws.close();
      } catch {}
      return;
    }

    entry.trustedContextId =
      (entry.mainFrameId && entry.defaultContextByFrame.get(entry.mainFrameId)) ?? candidateCtxId ?? null;
    entry.hostConfirmed = true;
    attachedTargets.set(page.id, entry);

    if (readOnly) return;

    entry.rpcToken = page.type === 'page' ? crypto.randomBytes(24).toString('hex') : '';
    entry.rpcSessionId = page.type === 'page' ? crypto.randomBytes(12).toString('hex') : '';

    await bindHostBindings();

    await entry.updateNewDocScript();
    await entry.injectNow();
    await entry.syncMetricsForSession(true);
  } catch {
    if (attachedTargets.get(page.id) === entry) {
      attachedTargets.delete(page.id);
      targetThemeModes.delete(page.id);
    }
    try {
      ws.close();
    } catch {}
  }
}

/* -------------------------------------------------------------------------- */
/* 6. Main Sync Loop & --verify-once Probe                                    */
/* -------------------------------------------------------------------------- */

let isSyncing = false;
let syncTickCount = 0;
let lastReachablePort = 0;
const endpointConsecutiveFailures = new Map();

async function sync(opts = {}) {
  const readOnly = Boolean(opts && opts.readOnly);
  checkPidOwnership();
  if (isSyncing) return;
  isSyncing = true;
  syncTickCount = (syncTickCount + 1) % 6000;
  try {
    const bundleChanged = rebuildBundleIfNeeded();
    if (!readOnly && !activeConfig.enabled) targetThemeModes.clear();
    const shouldHeartbeatCheck = !readOnly && (bundleChanged || syncTickCount % 6 === 1);

    const activeTargetIds = new Set();
    const seenRawTargetIds = new Set();
    const authoritativeChannels = new Set();
    const pendingPages = [];
    const pendingIframes = [];
    const probedPorts = new Set();
    const nowMs = Date.now();

    for (const endpoint of activeConfig.endpoints) {
      const port = readPort(endpoint.portFile);
      let targets = [];
      let querySucceeded = false;
      let usedPort = 0;
      if (port && !probedPorts.has(port)) {
        probedPorts.add(port);
        const res = await fetchTargets(port);
        if (res.ok) {
          querySucceeded = true;
          targets = res.targets;
          if (targets.length > 0) usedPort = port;
        }
      }
      if (
        targets.length === 0 &&
        endpoint.fallbackPort &&
        !probedPorts.has(endpoint.fallbackPort) &&
        (RUN_ONCE || nowMs >= (fallbackBackoffUntil.get(endpoint.fallbackPort) || 0))
      ) {
        probedPorts.add(endpoint.fallbackPort);
        const isAgPort = await isAntigravityFallbackPort(endpoint.fallbackPort);
        if (isAgPort) {
          const res = await fetchTargets(endpoint.fallbackPort);
          if (res.ok) {
            querySucceeded = true;
            targets = res.targets;
          }
        }
        if (targets.length === 0) {
          fallbackBackoffUntil.set(endpoint.fallbackPort, nowMs + 10000);
        } else {
          fallbackBackoffUntil.delete(endpoint.fallbackPort);
          usedPort = endpoint.fallbackPort;
        }
      }
      if (querySucceeded) {
        endpointConsecutiveFailures.delete(endpoint.channel);
        authoritativeChannels.add(endpoint.channel);
      } else {
        endpointConsecutiveFailures.set(endpoint.channel, (endpointConsecutiveFailures.get(endpoint.channel) || 0) + 1);
      }
      if (targets.length === 0) continue;
      lastReachablePort = usedPort;

      for (const t of targets) {
        if (!t?.id) continue;
        seenRawTargetIds.add(t.id);
        const skipped = skippedNonHostTargets.get(t.id);
        if (
          skipped &&
          (!isAllowedOrigin(t.url) ||
            getOriginKey(t.url) !== skipped.origin ||
            (typeof skipped.expiresAt === 'number' && nowMs >= skipped.expiresAt))
        ) {
          skippedNonHostTargets.delete(t.id);
        }
      }

      const candidates = targets.filter(
        (t) =>
          (t.type === 'page' || (t.type === 'iframe' && String(t.url || '').startsWith('plugin://swarm--'))) &&
          t.webSocketDebuggerUrl &&
          !String(t.url || '').startsWith('devtools://') &&
          isAllowedOrigin(t.url) &&
          !String(t.title || '').includes('Launchpad') &&
          skippedNonHostTargets.get(t.id)?.origin !== getOriginKey(t.url)
      );

      for (const page of candidates) {
        activeTargetIds.add(page.id);
        if (page.type === 'iframe') pendingIframes.push({ page, endpoint });
        else pendingPages.push({ page, endpoint });
      }
    }

    const syncBatch = async (items) => {
      const attaches = [];
      for (const { page, endpoint } of items) {
        if (!attachedTargets.has(page.id)) {
          attaches.push(attachTarget(page, endpoint, { readOnly }));
        } else if (!readOnly) {
          const entry = attachedTargets.get(page.id);
          entry.endpoint = endpoint;
          entry.parentId = page.parentId || entry.parentId || null;
          entry.updateTargetUrl(page.url);
          if (entry.hostConfirmed) {
            if (bundleChanged) await entry.updateNewDocScript();
            if (shouldHeartbeatCheck) await entry.checkAndInject(bundleChanged);
            await entry.syncMetricsForSession(bundleChanged);
          }
        }
      }
      if (attaches.length > 0) await Promise.allSettled(attaches);
    };

    await syncBatch(pendingPages);
    await syncBatch(pendingIframes);

    for (const [id, entry] of attachedTargets.entries()) {
      if (activeTargetIds.has(id)) continue;
      const ch = entry.endpoint?.channel;
      const wsDead = entry.ws?.readyState !== WebSocket.OPEN;
      const fails = ch ? endpointConsecutiveFailures.get(ch) || 0 : 0;
      /* Do not drop live WebSocket targets on a single transient /json/list timeout */
      if (!wsDead && ch && !authoritativeChannels.has(ch) && fails < 3) {
        continue;
      }
      try {
        entry.ws.close();
      } catch {}
      if (attachedTargets.get(id) === entry) {
        attachedTargets.delete(id);
        targetThemeModes.delete(id);
      }
    }
    if (seenRawTargetIds.size > 0) {
      for (const id of skippedNonHostTargets.keys()) {
        if (!seenRawTargetIds.has(id)) skippedNonHostTargets.delete(id);
      }
    }
  } finally {
    isSyncing = false;
  }
}

async function runVerifyOnce() {
  await sync({ readOnly: true });
  const inspectLiveStyles = async () => {
    let themeStyle = { present: false, length: 0 };
    let customStyle = { present: false, length: 0 };
    let hostPages = 0;

    for (const [, entry] of attachedTargets.entries()) {
      if (!entry.hostConfirmed || entry.type !== 'page') continue;
      hostPages += 1;
      const r = await entry
        .send('Runtime.evaluate', {
          expression: `(function () {
            const s1 = document.getElementById('ag-custom-fonts');
            const s2 = document.getElementById('antigravity-user-custom-style');
            return {
              themeStyle: { present: Boolean(s1), length: s1 ? (s1.textContent || '').length : 0 },
              customStyle: { present: Boolean(s2), length: s2 ? (s2.textContent || '').length : 0 }
            };
          })()`,
          returnByValue: true
        })
        .catch(() => null);
      const val = r?.result?.result?.value;
      if (val?.themeStyle?.present) themeStyle = val.themeStyle;
      if (val?.customStyle?.present) customStyle = val.customStyle;
    }
    return { themeStyle, customStyle, hostPages };
  };

  let { themeStyle, customStyle, hostPages } = await inspectLiveStyles();
  const masterPaused = activeConfig.modules.antiClaudeEnabled === false;
  const stylesReady = () =>
    !activeConfig.enabled || masterPaused
      ? !themeStyle.present && !customStyle.present
      : themeStyle.present && (!activeConfig.modules.customCss || customStyle.present);
  if (hostPages > 0 && !stylesReady()) {
    for (let i = 0; i < 4 && !stylesReady(); i++) {
      await new Promise((r) => setTimeout(r, 350));
      ({ themeStyle, customStyle, hostPages } = await inspectLiveStyles());
    }
  }

  for (const [, entry] of attachedTargets.entries()) {
    try {
      entry.ws.close();
    } catch {}
  }

  const reachable = hostPages > 0;
  const ok = reachable && stylesReady();

  console.log(
    JSON.stringify(
      {
        ok,
        version: cachedVersion,
        userDir: USER_DIR,
        themeStyle,
        customStyle,
        live: {
          reachable,
          port: lastReachablePort || null,
          targets: hostPages
        }
      },
      null,
      2
    )
  );
  process.exit(ok ? 0 : 1);
}

function getCachedBootPayload() {
  return cachedBootPayloadBase;
}

export {
  attachedTargets,
  skippedNonHostTargets,
  sync,
  rebuildBundleIfNeeded,
  getCachedBootPayload,
  inspectRepoUpdateStatus,
  executeRepoUpgrade
};

const isMainModule = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return false;
  }
})();

if (isMainModule) {
  claimPidFile();
  startMacCdpBootstrap();

  if (VERIFY_ONCE) {
    await runVerifyOnce();
  } else if (RUN_ONCE) {
    await sync();
    for (const [, entry] of attachedTargets.entries()) {
      try {
        entry.ws.close();
      } catch {}
    }
    process.exit(0);
  } else {
    rebuildBundleIfNeeded();
    console.log(`[Anti-Claude Daemon] Started (${cachedVersion}) | userDir=${USER_DIR} | sqlite=${Boolean(DatabaseSync)}`);
    await sync();
    setInterval(sync, 2500);
  }
}
