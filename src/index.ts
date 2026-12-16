#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { ConfigManager } from './config.js';
import type { ServerConfig } from './types.js';
import { OnPhase, OnProgress, RunningExec, SshManager, TransferProgress, TransferResult } from './ssh-manager.js';
import { closeLogWindow, listLogWindows, openLogWindow } from './log-window.js';
import { TaskCenter } from './task-center.js';

// Config file in user home dir to survive builds
const CONFIG_DIR = path.join(os.homedir(), '.ssh-mcp');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });

const config = new ConfigManager(CONFIG_PATH);

// ── Connection Pool ──────────────────────────────────────────────
// key: server_id (configured) or "host:port" (temporary)
const pool = new Map<string, SshManager>();
type ConnectionResult = { ssh: SshManager; label: string }
  | { error: string; error_kind: 'auth' | 'connect' | 'config' };
const connecting = new Map<string, Promise<ConnectionResult>>();

/** Get or auto-establish connection (auto-reconnect on drop).
 *  username switches the SSH login on the same host and reuses the saved secret.
 *  That login is pooled separately so the original session stays up. */
async function getConnection(server_id: string, username?: string): Promise<ConnectionResult> {
  const saved = config.getServer(server_id);
  const live = pool.get(server_id);
  const base = saved ?? live?.connectedServer ?? null;
  const altUser = Boolean(username && base && username !== base.username);
  const poolKey = altUser ? `${server_id}@@${username}` : server_id;

  // Active connection exists? Reuse it
  const existing = pool.get(poolKey);
  if (existing?.isConnected()) {
    return { ssh: existing, label: `[${poolKey}] ` };
  }

  if (!base) return { error: `Server not found and no active connection: ${server_id}\nUse add_server to add, or quick_connect for temporary connection.`, error_kind: 'config' };

  // Share one reconnect when several tools encounter the same dead tunnel.
  const pending = connecting.get(poolKey);
  if (pending) return pending;
  const s = altUser ? { ...base, id: poolKey, username: username! } : base;
  const attempt = establishConnection(poolKey, s);
  connecting.set(poolKey, attempt);
  try {
    return await attempt;
  } finally {
    connecting.delete(poolKey);
  }
}

async function establishConnection(poolKey: string, s: ServerConfig): Promise<ConnectionResult> {
  const proxy = s.proxy ? config.getProxy(s.proxy) ?? undefined : undefined;
  if (s.proxy && !proxy) return { error: `Proxy not found: ${s.proxy}. Use add_proxy to add it first.`, error_kind: 'config' };

  const jump = s.jumpHost ? config.getServer(s.jumpHost) ?? undefined : undefined;
  if (s.jumpHost && !jump) return { error: `Jump host not found: ${s.jumpHost}. Use add_server to add it first.`, error_kind: 'config' };

  const ssh = new SshManager();
  const ok = await ssh.connect(s, proxy, jump);
  if (!ok) {
    const kind = ssh.lastErrorKind === 'auth' ? 'auth' : 'connect';
    const why = kind === 'auth'
      ? `认证失败: ${s.username}@${s.host}:${s.port}（SSH 通道可达，认证被拒绝）`
      : `Connection failed: ${s.name} (${s.host}:${s.port})\nReason: ${ssh.lastError}`;
    return { error: why, error_kind: kind };
  }

  pool.set(poolKey, ssh);
  return { ssh, label: `[${poolKey}] ` };
}

// ── Transfer Task Management ────────────────────────────────────────
interface TransferTask {
  id: string;
  serverId: string;
  type: 'upload' | 'download' | 'upload_dir';
  localPath: string;
  remotePath: string;
  status: 'running' | 'done' | 'error';
  progress: TransferProgress | null;
  result: TransferResult | null;
  error: string | null;
  startTime: number;
}

const transfers = new Map<string, TransferTask>();
const taskCenter = new TaskCenter();
let transferCounter = 0;

interface ExecTask {
  id: string;
  serverId: string;
  command: string;
  status: 'running' | 'done' | 'error';
  running: RunningExec;
  startTime: number;
}

const execTasks = new Map<string, ExecTask>();
let execCounter = 0;

interface LiveSession {
  id: string;
  serverId: string;
  command: string;
  running: RunningExec;
}

const sessions = new Map<string, LiveSession>();
let sessionCounter = 0;

function newTransferId(): string {
  return `tf_${++transferCounter}`;
}

function trackTransfer(
  serverId: string, type: TransferTask['type'], localPath: string, remotePath: string, background: boolean,
  run: (progress: OnProgress, phase: OnPhase) => Promise<TransferResult>,
) {
  const download = type === 'download';
  const view = taskCenter.begin({
    kind: download ? 'download' : 'upload',
    server: serverId,
    name: (download ? path.posix.basename(remotePath) : path.basename(localPath)) || remotePath,
    path: download ? `${remotePath} → ${localPath}` : `${localPath} → ${remotePath}`,
  });
  const task: TransferTask | null = background ? {
    id: newTransferId(), serverId, type, localPath, remotePath, status: 'running',
    progress: null, result: null, error: null, startTime: Date.now(),
  } : null;
  if (task) transfers.set(task.id, task);
  const result = run((progress) => {
    view.progress(progress);
    if (task) task.progress = progress;
  }, view.phase).then(
    (result) => {
      view.finish();
      if (task) {
        task.result = result;
        task.status = 'done';
      }
      return result;
    },
    (error) => {
      const message = String(error);
      view.finish(message);
      if (task) {
        task.error = message;
        task.status = 'error';
      }
      throw error;
    },
  );
  if (task) void result.catch(() => {});
  return { id: task?.id, result };
}

const server = new McpServer({
  name: 'ssh-mcp-server',
  version: '2.5.1',
}, {
  instructions:
    '当用户要看实时日志、滚动日志、跟踪日志，或提到 tail -f、journalctl -f、docker logs -f 时：先问要不要在本机开一个实时日志窗口，同意后再调用 open_log_window。用户已经明确要求开窗口时直接打开。每次调用单独开一个窗口，可以同时开多个。日志在窗口里滚动，不要把正文贴进对话。用户只是要一次性片段，或明确不要窗口时，再用 read_file 或 execute。',
});

// ── Utility Functions ──────────────────────────────────────────────

function text(t: string) {
  return { content: [{ type: 'text' as const, text: t }] };
}

function jsonText(value: unknown, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) };
}

function execSnapshot(running: RunningExec, extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    exit_code: running.exitCode,
    stdout: running.stdout,
    stderr: running.stderr,
    waiting: !running.closed,
    ...extra,
    ...(running.error ? { error: running.error } : {}),
  };
}

/** Resolve when the process exits, the timeout elapses, or a PTY goes quiet after output. */
function waitExec(running: RunningExec, timeoutMs: number, pty: boolean): Promise<'done' | 'timeout' | 'idle'> {
  const started = Date.now();
  let lastChange = Date.now();
  let seen = 0;
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const size = running.stdout.length + running.stderr.length;
      if (size !== seen) {
        seen = size;
        lastChange = Date.now();
      }
      if (running.closed || running.error) {
        clearInterval(timer);
        resolve('done');
        return;
      }
      const elapsed = Date.now() - started;
      if (elapsed >= timeoutMs) {
        clearInterval(timer);
        resolve('timeout');
        return;
      }
      if (pty && size > 0 && Date.now() - lastChange >= 800) {
        clearInterval(timer);
        resolve('idle');
      }
    }, 50);
  });
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`;
}

function formatSpeed(bytesPerSec: number): string {
  return `${formatSize(bytesPerSec)}/s`;
}

function formatTransferResult(r: TransferResult, extra = ''): string {
  const parts = [formatSize(r.bytes), `${formatElapsed(r.elapsed)}`];
  if (r.speed > 0) parts.push(formatSpeed(r.speed));
  if (extra) parts.unshift(extra);
  return parts.join(' | ');
}

function formatProgress(p: TransferProgress): string {
  const pct = p.total > 0 ? ((p.transferred / p.total) * 100).toFixed(1) : '?';
  return `${formatSize(p.transferred)} / ${formatSize(p.total)} (${pct}%) — ${formatSpeed(p.speed)}`;
}

// server_id parameter, shared by all operation tools
const serverIdParam = z.string().describe('Server ID (configured server_id or host:port from quick_connect)');

// ── Connection Management ──────────────────────────────────────────────

server.tool('list_servers', 'List all configured servers and active connections', {}, async () => {
  const servers = config.getServers();
  const lines: string[] = [];

  // Configured servers
  if (Object.keys(servers).length > 0) {
    lines.push('Configured servers:');
    for (const [id, s] of Object.entries(servers)) {
      const tags: string[] = [];
      if (s.proxy) tags.push(`proxy: ${s.proxy}`);
      if (s.jumpHost) tags.push(`jump: ${s.jumpHost}`);
      if (s.useAgent) tags.push('agent');
      if (s.keyboardInteractive) tags.push('kbd-interactive');
      const tagStr = tags.length ? ` [${tags.join(', ')}]` : '';
      const connected = pool.get(id)?.isConnected() ? ' ✅' : '';
      lines.push(`  ${id}: ${s.name} (${s.host}:${s.port})${tagStr}${connected}`);
    }
  }

  // Temporary connections
  const tmpConns = [...pool.entries()].filter(([id]) => !servers[id] && pool.get(id)?.isConnected());
  if (tmpConns.length > 0) {
    lines.push('Temporary connections:');
    for (const [id] of tmpConns) {
      lines.push(`  ${id} ✅`);
    }
  }

  if (lines.length === 0) return text('No configured servers. Use add_server to add one.');
  return text(lines.join('\n'));
});

server.tool(
  'get_server',
  'View server configuration details',
  { server_id: z.string().describe('Server ID') },
  async ({ server_id }) => {
    const s = config.getServer(server_id);
    if (!s) return text(`Server not found: ${server_id}`);
    const info = { ...s } as Record<string, unknown>;
    if (info.password) info.password = '***';
    if (info.passphrase) info.passphrase = '***';
    if (info.privateKeyContent) info.privateKeyContent = '(set)';
    const connected = pool.get(server_id)?.isConnected() ? '(connected)' : '(disconnected)';
    return text(`${connected}\n${JSON.stringify(info, null, 2)}`);
  },
);

server.tool(
  'connect',
  'Manually connect to server (usually not needed, tools auto-connect)',
  { server_id: z.string().describe('Server ID') },
  async ({ server_id }) => {
    const r = await getConnection(server_id);
    if ('error' in r) return text(r.error);
    const s = config.getServer(server_id);
    return text(`Connected: ${s?.name ?? server_id}`);
  },
);

server.tool(
  'quick_connect',
  'Temporary server connection (not saved). Returns host:port as server_id for subsequent operations',
  {
    host: z.string().describe('IP address or hostname'),
    username: z.string().describe('SSH username'),
    port: z.number().int().default(22).describe('SSH port, default 22'),
    password: z.string().optional().describe('SSH password'),
    private_key: z.string().optional().describe('Private key file path'),
  },
  async ({ host, username, port, password, private_key }) => {
    const connId = `${host}:${port}`;

    // Disconnect existing connection with same host:port
    const existing = pool.get(connId);
    if (existing) { await existing.disconnect(); pool.delete(connId); }

    const tmpServer = {
      id: connId, name: `${username}@${host}`,
      host, port, username,
      ...(password ? { password } : {}),
      ...(private_key ? { privateKey: private_key } : {}),
    };

    const ssh = new SshManager();
    const ok = await ssh.connect(tmpServer);
    if (!ok) return text(`Connection failed: ${connId}\nReason: ${ssh.lastError}`);

    pool.set(connId, ssh);
    return text(`Temporarily connected: ${username}@${connId} (not saved)\nUse server_id="${connId}" for subsequent operations`);
  },
);

server.tool(
  'disconnect',
  'Disconnect from server',
  { server_id: z.string().optional().describe('Server ID. Leave empty to disconnect all') },
  async ({ server_id }) => {
    if (!server_id) {
      // Disconnect all
      const ids = [...pool.keys()];
      if (ids.length === 0) return text('No active connections');
      for (const [id, ssh] of pool.entries()) {
        await ssh.disconnect();
        pool.delete(id);
      }
      return text(`Disconnected all (${ids.length}): ${ids.join(', ')}`);
    }

    const ssh = pool.get(server_id);
    if (!ssh?.isConnected()) return text(`No active connection: ${server_id}`);
    await ssh.disconnect();
    pool.delete(server_id);
    return text(`Disconnected: ${server_id}`);
  },
);

server.tool(
  'test_connection',
  'Test server connectivity (does not affect existing connections)',
  { server_id: z.string().describe('Server ID') },
  async ({ server_id }) => {
    const s = config.getServer(server_id);
    if (!s) return text(`Server not found: ${server_id}`);

    const proxy = s.proxy ? config.getProxy(s.proxy) ?? undefined : undefined;
    const jump = s.jumpHost ? config.getServer(s.jumpHost) ?? undefined : undefined;

    const tmp = new SshManager();
    const ok = await tmp.testConnection(s, proxy, jump);
    return text(ok
      ? `✅ Connection successful: ${s.name} (${s.host}:${s.port})`
      : `❌ Connection failed: ${s.host}\nReason: ${tmp.lastError}`
    );
  },
);

// ── Command Execution ──────────────────────────────────────────────

server.tool(
  'execute',
  'Run a shell command on a remote server. A non-zero remote exit code is still a successful tool call: read exit_code, stdout and stderr. ' +
    'Newlines in command are kept (a multi-line command is copied to a remote temp script and removed after it exits). ' +
    'Use script instead of command for multi-line shell or python so you do not have to quote it. ' +
    'Interactive programs need pty:true; put answers in stdin, one line each, and do not paste them into command. ' +
    'If the process is still running at timeout (or a PTY has printed a prompt and gone quiet), the result has waiting:true and session_id. Continue with session_write, session_read and session_close. ' +
    'background:true returns task_id immediately; poll it with transfer_status. ' +
    'sudo:true runs the command under sudo -S using the password already saved for this server. Do not put that password in command or stdin. With sudo:true and pty:true, stdin is only the program input (for example the new password for passwd). ' +
    'username logs in as another user on the same host with the saved secret. Each call is a new shell; pass cwd when you need a directory. lc_c defaults to true (LC_ALL=C). ' +
    'When the user wants to watch a live log (实时日志, tail -f), ask first and use open_log_window after they agree. Do not follow logs here.',
  {
    server_id: serverIdParam,
    command: z.string().optional().describe('Shell command. Newlines are preserved. Ignored when script is set'),
    script: z.string().optional().describe('Script body. Written to a remote temp file, executed, then deleted. Use this for multi-line shell or python'),
    timeout: z.number().int().optional().default(30).describe('Seconds to wait. If the process is still running, the call returns waiting:true instead of failing. Default 30'),
    pty: z.boolean().optional().describe('Allocate a pseudo-terminal. Required for passwd and other programs that read the terminal. Default false'),
    stdin: z.string().optional().describe('Data written to stdin, or to the PTY when pty is true. Include the newlines the program expects'),
    cwd: z.string().optional().describe('Remote working directory for this call only. Does not carry over to the next execute'),
    lc_c: z.boolean().optional().describe('Set LC_ALL=C before the command so messages are English. Default true'),
    background: z.boolean().optional().describe('Return task_id immediately. Read output and exit_code later with transfer_status. Default false'),
    sudo: z.boolean().optional().describe('Run under sudo -S -p \'\' with the password saved on this server. Do not pass the password yourself'),
    username: z.string().optional().describe('SSH user for this call. Same host, port and saved secret as server_id. Authentication failure is reported as 认证失败'),
  },
  async ({ server_id, command, script, timeout, pty, stdin, cwd, lc_c, background, sudo, username }) => {
    if ((command == null || command === '') && (script == null || script === '')) {
      return jsonText({ ok: false, error: 'command or script is required', error_kind: 'config' }, true);
    }
    const display = script != null && script !== '' ? '(script)' : (command ?? '');
    const r = await getConnection(server_id, username);
    if ('error' in r) return jsonText({ ok: false, error: r.error, error_kind: r.error_kind }, true);
    const { ssh } = r;

    const saved = config.getServer(server_id) ?? ssh.connectedServer;
    const view = taskCenter.begin({
      kind: 'command',
      server: username ? `${server_id}@@${username}` : server_id,
      name: display.length > 180 ? display.slice(0, 179) + '…' : display,
      path: cwd,
    });
    view.phase('正在启动');
    let running: RunningExec;
    try {
      running = await ssh.startCommand({
        command,
        script,
        pty: pty === true,
        stdin,
        cwd,
        lcC: lc_c !== false,
        sudo: sudo === true,
        sudoPassword: sudo ? saved?.password : undefined,
      }, view);
      view.phase('运行中');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      view.finish(message);
      return jsonText({ ok: false, error: message, error_kind: 'channel', command: display }, true);
    }

    if (background) {
      const id = `ex_${++execCounter}`;
      const task: ExecTask = { id, serverId: username ? `${server_id}@@${username}` : server_id, command: display, status: 'running', running, startTime: Date.now() };
      execTasks.set(id, task);
      const finish = () => {
        if (running.error && running.exitCode == null && running.stdout === '' && running.stderr === '') task.status = 'error';
        else task.status = 'done';
      };
      if (running.closed) finish();
      else {
        const timer = setInterval(() => {
          if (running.closed || running.error) {
            clearInterval(timer);
            finish();
          }
        }, 100);
      }
      return jsonText({ ok: true, background: true, task_id: id, command: display });
    }

    const timeoutMs = (timeout ?? 30) * 1000;
    const why = await waitExec(running, timeoutMs, pty === true);
    if (why === 'done') {
      return jsonText(execSnapshot(running, { command: display, waiting: false }));
    }
    const id = `s${++sessionCounter}`;
    sessions.set(id, { id, serverId: server_id, command: display, running });
    return jsonText(execSnapshot(running, {
      command: display,
      waiting: true,
      session_id: id,
      output: running.stdout + (running.stderr ? running.stderr : ''),
    }));
  },
);

server.tool(
  'session_write',
  'Write more input to a command that execute left waiting. Include the newline the program expects. Use after execute returns waiting:true.',
  {
    session_id: z.string().describe('session_id from execute'),
    data: z.string().describe('Bytes to write to the PTY or stdin'),
  },
  async ({ session_id, data }) => {
    const s = sessions.get(session_id);
    if (!s) return jsonText({ ok: false, error: `Session not found: ${session_id}` }, true);
    if (s.running.closed) return jsonText(execSnapshot(s.running, { session_id, waiting: false, command: s.command }));
    s.running.write(data);
    return jsonText({ ok: true, session_id, waiting: true });
  },
);

server.tool(
  'session_read',
  'Read new output from a waiting command. Returns when something arrives, the process exits, or the short timeout elapses.',
  {
    session_id: z.string().describe('session_id from execute'),
    timeout: z.number().optional().describe('Seconds to wait for output. Default 2'),
  },
  async ({ session_id, timeout }) => {
    const s = sessions.get(session_id);
    if (!s) return jsonText({ ok: false, error: `Session not found: ${session_id}` }, true);
    const timeoutMs = Math.max(0, (timeout ?? 2) * 1000);
    if (!s.running.closed) await waitExec(s.running, timeoutMs, true);
    if (s.running.closed) sessions.delete(session_id);
    return jsonText(execSnapshot(s.running, {
      session_id,
      command: s.command,
      output: s.running.stdout + (s.running.stderr ? s.running.stderr : ''),
    }));
  },
);

server.tool(
  'session_close',
  'Close a waiting command session and its SSH channel.',
  { session_id: z.string().describe('session_id from execute') },
  async ({ session_id }) => {
    const s = sessions.get(session_id);
    if (!s) return jsonText({ ok: false, error: `Session not found: ${session_id}` }, true);
    s.running.close();
    await waitExec(s.running, 2000, false);
    sessions.delete(session_id);
    return jsonText(execSnapshot(s.running, { session_id, command: s.command, waiting: false }));
  },
);

// ── Live log windows ─────────────────────────────────────────────

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

server.tool(
  'open_log_window',
  'Open a separate live log window on this computer. Log lines stay in the window and are not returned here. Each call opens its own window, and several can stay open together. ' +
    'When the user wants to watch live logs (实时日志, 滚动日志, 跟踪日志, tail -f, journalctl -f, docker logs -f), ask whether to open a window before calling this. ' +
    'If they already asked you to open the window, call it directly. Do not follow logs with execute or read_file unless they want a one-shot snippet or said no to the window.',
  {
    server_id: serverIdParam,
    remote_path: z.string().optional().describe('Remote log file. Followed with tail -n <lines> -F. Ignored when command is set'),
    command: z.string().optional().describe('Follow command instead of a file, for example journalctl -f -u nginx or docker logs -f --tail 100 app'),
    lines: z.number().int().optional().default(200).describe('Existing lines to show before following a file. Default 200, max 2000. Ignored when command is set'),
    title: z.string().optional().describe('Window title. Defaults to the file name or the command'),
    sudo: z.boolean().optional().describe('Run under sudo -S with the password saved on this server'),
    username: z.string().optional().describe('SSH user for this follow. Same host and saved secret as server_id'),
  },
  async ({ server_id, remote_path, command, lines, title, sudo, username }) => {
    const cmd = command?.trim() ?? '';
    const file = remote_path?.trim() ?? '';
    if (!cmd && !file) {
      return jsonText({ ok: false, error: 'remote_path or command is required', error_kind: 'config' }, true);
    }
    const r = await getConnection(server_id, username);
    if ('error' in r) return jsonText({ ok: false, error: r.error, error_kind: r.error_kind }, true);
    const { ssh } = r;
    const saved = config.getServer(server_id) ?? ssh.connectedServer;
    if (sudo && !saved?.password) {
      return jsonText({ ok: false, error: '这台服务器没有保存口令，无法 sudo', error_kind: 'config' }, true);
    }
    const n = Math.min(2000, Math.max(1, lines ?? 200));
    const follow = cmd || `tail -n ${n} -F -- ${shellQuote(file)}`;
    const source = cmd || file;
    const windowTitle = title?.trim()
      || (cmd ? (cmd.length > 80 ? `${cmd.slice(0, 80)}…` : cmd) : path.posix.basename(file));
    try {
      const opened = await openLogWindow({
        serverId: username ? `${server_id}@@${username}` : server_id,
        title: windowTitle,
        source,
        onStart: async (feed) => {
          let stopping = false;
          const running = await ssh.startStream(
            {
              command: follow,
              sudo: sudo === true,
              sudoPassword: sudo ? saved?.password : undefined,
              lcC: true,
            },
            (chunk, which) => feed.ingest(chunk, which),
            (info) => {
              if (stopping) feed.finish('closed', null, info.exitCode, true);
              else feed.finish(info.error ? 'error' : 'closed', info.error, info.exitCode, false);
            },
          );
          return {
            stop() {
              stopping = true;
              running.close();
            },
          };
        },
      });
      const note = opened.launched
        ? '窗口已在本机打开。日志在窗口里滚动，这里不会返回日志正文。'
        : `跟踪已开始，但窗口没有自动弹出。让用户打开 ${opened.url}`;
      return jsonText({
        ok: true,
        window_id: opened.id,
        title: windowTitle,
        server_id,
        source,
        url: opened.url,
        window_opened: opened.launched,
        mode: opened.mode,
        ...(opened.launchError ? { launch_error: opened.launchError } : {}),
        note,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return jsonText({ ok: false, error: message, error_kind: 'channel' }, true);
    }
  },
);

server.tool(
  'list_log_windows',
  'List live log windows open on this computer. Does not return log lines.',
  {},
  async () => {
    const windows = listLogWindows();
    if (windows.length === 0) return text('No live log windows');
    return jsonText({ ok: true, windows });
  },
);

server.tool(
  'close_log_window',
  'Stop a live log window and close it. Leave window_id empty to close every open log window.',
  {
    window_id: z.string().optional().describe('window_id from open_log_window. Leave empty to close all'),
  },
  async ({ window_id }) => {
    const result = closeLogWindow(window_id);
    if (result.missing) return jsonText({ ok: false, error: `Window not found: ${result.missing}` }, true);
    if (result.closed.length === 0) return text('No live log windows');
    return jsonText({ ok: true, closed: result.closed });
  },
);

// ── File Operations ──────────────────────────────────────────────

server.tool(
  'write_file',
  'Write content to remote file (overwrite)',
  {
    server_id: serverIdParam,
    remote_path: z.string().describe('Remote file path'),
    content: z.string().describe('Text content to write'),
  },
  async ({ server_id, remote_path, content }) => {
    const r = await getConnection(server_id);
    if ('error' in r) return text(r.error);
    const { ssh, label } = r;
    try {
      await ssh.writeFile(remote_path, content);
      return text(`${label}Written: ${remote_path}`);
    } catch (e) {
      return text(`${label}Write failed: ${e}`);
    }
  },
);

server.tool(
  'read_file',
  'Read remote file content (supports line range, suitable for logs and config files). One-shot read. When the user wants to watch a live log, ask first and use open_log_window.',
  {
    server_id: serverIdParam,
    remote_path: z.string().describe('Remote file path'),
    offset: z.number().int().optional().default(0).describe('Start line (0-based), default 0'),
    limit: z.number().int().optional().describe('Number of lines to read. Leave empty for all'),
  },
  async ({ server_id, remote_path, offset, limit }) => {
    const r = await getConnection(server_id);
    if ('error' in r) return text(r.error);
    const { ssh, label } = r;
    try {
      const result = await ssh.readFile(remote_path, offset ?? 0, limit ?? undefined);
      const info = limit
        ? `${label}${remote_path} (lines ${offset + 1}-${offset + result.readLines} of ${result.totalLines})`
        : `${label}${remote_path} (${result.totalLines} lines)`;
      return text(`${info}\n${result.content}`);
    } catch (e) {
      return text(`${label}Read failed: ${e}`);
    }
  },
);

server.tool(
  'upload_file',
  'Upload local file to remote server (path-based, zero token cost. Use async mode for large files)',
  {
    server_id: serverIdParam,
    local_path: z.string().describe('Local file absolute path'),
    remote_path: z.string().describe('Remote destination path'),
    async_transfer: z.boolean().optional().default(false).describe('Recommended for large files. Runs in background and returns task ID. Use transfer_status to check progress'),
    skip_same: z.boolean().optional().default(false).describe('MD5 dedup: skip upload if remote file has same MD5, saving bandwidth and time'),
  },
  async ({ server_id, local_path, remote_path, async_transfer, skip_same }) => {
    const r = await getConnection(server_id);
    if ('error' in r) return text(r.error);
    const { ssh, label } = r;
    if (!fs.existsSync(local_path)) return text(`Local file not found: ${local_path}`);

    const { id, result } = trackTransfer(server_id, 'upload', local_path, remote_path, async_transfer,
      (progress, phase) => ssh.uploadFile(local_path, remote_path, progress, skip_same, phase));
    if (async_transfer) {
      const size = fs.statSync(local_path).size;
      return text(`${label}Background upload started: ${id}\n${local_path} → ${remote_path} (${formatSize(size)})${skip_same ? ' [MD5 dedup]' : ''}\nUse transfer_status("${id}") to check progress`);
    }

    try {
      const res = await result;
      if (res.skipped) {
        return text(`${label}Skipped (same MD5): ${local_path} → ${remote_path}`);
      }
      return text(`${label}Uploaded: ${local_path} → ${remote_path}\n${formatTransferResult(res)}`);
    } catch (e) {
      return text(`${label}Upload failed: ${e}`);
    }
  },
);

server.tool(
  'upload_directory',
  'Upload local directory to remote server (auto compress, transfer, and extract. Use async for large dirs)',
  {
    server_id: serverIdParam,
    local_path: z.string().describe('Local directory absolute path'),
    remote_path: z.string().describe('Remote destination path'),
    async_transfer: z.boolean().optional().default(false).describe('Recommended for large directories. Runs in background and returns task ID'),
    skip_same: z.boolean().optional().default(false).describe('MD5 dedup: skip unchanged files (same MD5), only upload modified/new files'),
  },
  async ({ server_id, local_path, remote_path, async_transfer, skip_same }) => {
    const r = await getConnection(server_id);
    if ('error' in r) return text(r.error);
    const { ssh, label } = r;
    if (!fs.existsSync(local_path)) return text(`Local directory not found: ${local_path}`);

    const { id, result } = trackTransfer(server_id, 'upload_dir', local_path, remote_path, async_transfer,
      (progress, phase) => ssh.uploadDirectory(local_path, remote_path, progress, skip_same, phase));
    if (async_transfer) {
      return text(`${label}Background directory upload started: ${id}\n${local_path} → ${remote_path}${skip_same ? ' [MD5 dedup]' : ''}\nUse transfer_status("${id}") to check progress`);
    }

    try {
      const res = await result;
      const skippedInfo = res.skippedFiles ? `, ${res.skippedFiles} unchanged skipped` : '';
      const remoteOnlyInfo = res.remoteOnly?.length
        ? `\n\n⚠️ ${res.remoteOnly.length} files exist on remote but not locally (possibly stale/outdated):\n${res.remoteOnly.slice(0, 20).map(f => `  - ${f}`).join('\n')}${res.remoteOnly.length > 20 ? `\n  ... and ${res.remoteOnly.length - 20} more` : ''}`
        : '';
      if (res.files === 0 && res.skippedFiles) {
        return text(`${label}All skipped (MD5 identical): ${local_path} → ${remote_path}\n${res.skippedFiles} files unchanged, no update needed${remoteOnlyInfo}`);
      }
      return text(`${label}Directory uploaded: ${local_path} → ${remote_path}\n${formatTransferResult(res, `${res.files} files${skippedInfo}`)}${remoteOnlyInfo}`);
    } catch (e) {
      return text(`${label}Directory upload failed: ${e}`);
    }
  },
);

server.tool(
  'download_file',
  'Download file from remote server (use async mode for large files)',
  {
    server_id: serverIdParam,
    remote_path: z.string().describe('Remote file path'),
    local_path: z.string().optional().describe('Local save path. Leave empty to save in current directory'),
    async_transfer: z.boolean().optional().default(false).describe('Recommended for large files. Runs in background and returns task ID'),
  },
  async ({ server_id, remote_path, local_path, async_transfer }) => {
    const r = await getConnection(server_id);
    if ('error' in r) return text(r.error);
    const { ssh, label } = r;
    const savePath = local_path || path.basename(remote_path);

    const { id, result } = trackTransfer(server_id, 'download', savePath, remote_path, async_transfer,
      (progress, phase) => ssh.downloadFile(remote_path, savePath, progress, phase));
    if (async_transfer) {
      return text(`${label}Background download started: ${id}\n${remote_path} → ${savePath}\nUse transfer_status("${id}") to check progress`);
    }

    try {
      const res = await result;
      return text(`${label}Downloaded: ${remote_path} → ${savePath}\n${formatTransferResult(res)}`);
    } catch (e) {
      return text(`${label}Download failed: ${e}`);
    }
  },
);

server.tool(
  'download_directory',
  'Download remote directory (remote compress → download → local extract. Use async for large dirs)',
  {
    server_id: serverIdParam,
    remote_path: z.string().describe('Remote directory path'),
    local_path: z.string().describe('Local save path'),
    async_transfer: z.boolean().optional().default(false).describe('Recommended for large directories. Runs in background and returns task ID'),
  },
  async ({ server_id, remote_path, local_path, async_transfer }) => {
    const r = await getConnection(server_id);
    if ('error' in r) return text(r.error);
    const { ssh, label } = r;

    const { id, result } = trackTransfer(server_id, 'download', local_path, remote_path, async_transfer,
      (progress, phase) => ssh.downloadDirectory(remote_path, local_path, progress, phase));
    if (async_transfer) {
      return text(`${label}Background directory download started: ${id}\n${remote_path} → ${local_path}\nUse transfer_status("${id}") to check progress`);
    }

    try {
      const res = await result;
      return text(`${label}Directory downloaded: ${remote_path} → ${local_path}\n${formatTransferResult(res, `${res.files} files`)}`);
    } catch (e) {
      return text(`${label}Directory download failed: ${e}`);
    }
  },
);

server.tool(
  'transfer_status',
  'Check a background transfer (tf_*) or a background command (ex_* from execute background:true). Leave task_id empty to list both.',
  {
    task_id: z.string().optional().describe('Task ID, e.g. tf_1 or ex_1. Leave empty to list all tasks'),
  },
  async ({ task_id }) => {
    if (task_id?.startsWith('ex_')) {
      const job = execTasks.get(task_id);
      if (!job) return text(`Task not found: ${task_id}`);
      return jsonText({
        ok: job.status !== 'error',
        task_id: job.id,
        status: job.status,
        command: job.command,
        exit_code: job.running.exitCode,
        stdout: job.running.stdout,
        stderr: job.running.stderr,
        ...(job.running.error ? { error: job.running.error } : {}),
      }, job.status === 'error');
    }

    if (!task_id) {
      if (transfers.size === 0 && execTasks.size === 0) return text('No background tasks');
      const execLines = [...execTasks.values()].map((job) => {
        const mark = job.status === 'running' ? '🔄' : job.status === 'error' ? '❌' : '✅';
        const tail = job.running.stdout.trim().split('\n').pop() ?? '';
        return `  ${job.id} [${job.serverId}] ${mark} ${job.command}${tail ? ` — ${tail}` : ''}`;
      });
      const lines = [...transfers.values()].map((t) => {
        const dir = t.type === 'download' ? '↓' : '↑';
        const srv = `[${t.serverId}]`;
        if (t.status === 'done' && t.result)
          return `  ${t.id} ${srv} ${dir} ✅ Done — ${formatTransferResult(t.result)}`;
        if (t.status === 'error')
          return `  ${t.id} ${srv} ${dir} ❌ Failed — ${t.error}`;
        if (t.progress)
          return `  ${t.id} ${srv} ${dir} 🔄 ${formatProgress(t.progress)}`;
        return `  ${t.id} ${srv} ${dir} 🔄 Preparing...`;
      });
      const chunks: string[] = [];
      if (execLines.length) chunks.push('Commands:\n' + execLines.join('\n'));
      if (lines.length) chunks.push('Transfers:\n' + lines.join('\n'));
      return text(chunks.join('\n'));
    }

    const t = transfers.get(task_id);
    if (!t) return text(`Task not found: ${task_id}`);

    const dir = t.type === 'download' ? 'Download' : 'Upload';
    const pathInfo = `${t.localPath} ↔ ${t.remotePath}`;

    if (t.status === 'done' && t.result) {
      return text(`[${t.serverId}] ✅ ${dir} complete: ${pathInfo}\n${formatTransferResult(t.result)}`);
    }
    if (t.status === 'error') {
      return text(`[${t.serverId}] ❌ ${dir} failed: ${pathInfo}\nReason: ${t.error}`);
    }
    if (t.progress) {
      const elapsed = Date.now() - t.startTime;
      const remaining = t.progress.speed > 0
        ? (t.progress.total - t.progress.transferred) / t.progress.speed
        : 0;
      return text(`[${t.serverId}] 🔄 ${dir} in progress: ${pathInfo}\n${formatProgress(t.progress)}\nElapsed ${formatElapsed(elapsed)}, ETA ${formatElapsed(remaining * 1000)}`);
    }
    return text(`[${t.serverId}] 🔄 ${dir} preparing: ${pathInfo}`);
  },
);

// ── Server Config Management ────────────────────────────────────────

server.tool(
  'add_server',
  'Add or update server configuration',
  {
    server_id: z.string().describe('Server ID (unique identifier)'),
    name: z.string().describe('Server name'),
    host: z.string().describe('IP address or hostname'),
    port: z.number().int().default(22).describe('SSH port, default 22'),
    username: z.string().describe('SSH username'),
    password: z.string().optional().describe('SSH password'),
    private_key: z.string().optional().describe('Private key file path (file must exist)'),
    private_key_content: z.string().optional().describe('Private key content string (takes priority over private_key)'),
    passphrase: z.string().optional().describe('Private key passphrase'),
    use_agent: z.boolean().optional().describe('Use system ssh-agent'),
    keyboard_interactive: z.boolean().optional().describe('Enable keyboard-interactive auth (OTP/2FA)'),
    proxy: z.string().optional().describe('SOCKS5/4 proxy preset ID. Leave empty for direct connection'),
    jump_host: z.string().optional().describe('Jump host server ID (ProxyJump)'),
  },
  async ({ server_id, name, host, port, username, password, private_key,
    private_key_content, passphrase, use_agent, keyboard_interactive, proxy, jump_host }) => {

    if (proxy && !config.getProxy(proxy))
      return text(`Proxy not found: ${proxy}. Use add_proxy to add it first.`);
    if (jump_host && !config.getServer(jump_host))
      return text(`Jump host not found: ${jump_host}. Use add_server to add it first.`);
    if (private_key && !fs.existsSync(private_key))
      return text(`Private key file not found: ${private_key}`);

    config.addServer(server_id, {
      name, host, port, username,
      ...(password ? { password } : {}),
      ...(private_key_content ? { privateKeyContent: private_key_content } : {}),
      ...(private_key && !private_key_content ? { privateKey: private_key } : {}),
      ...(passphrase ? { passphrase } : {}),
      ...(use_agent ? { useAgent: true } : {}),
      ...(keyboard_interactive ? { keyboardInteractive: true } : {}),
      ...(proxy ? { proxy } : {}),
      ...(jump_host ? { jumpHost: jump_host } : {}),
    });

    const tags = [
      proxy ? `proxy: ${proxy}` : '',
      jump_host ? `jump: ${jump_host}` : '',
      use_agent ? 'agent' : '',
      keyboard_interactive ? 'kbd-interactive' : '',
    ].filter(Boolean).join(', ');

    return text(`Server saved: ${server_id} (${host}:${port})${tags ? `  [${tags}]` : ''}`);
  },
);

server.tool(
  'update_server',
  'Update server configuration (only pass fields to change, rest unchanged)',
  {
    server_id: z.string().describe('Server ID'),
    name: z.string().optional().describe('Server name'),
    host: z.string().optional().describe('IP address or hostname'),
    port: z.number().int().optional().describe('SSH port'),
    username: z.string().optional().describe('SSH username'),
    password: z.string().optional().describe('SSH password (empty string to clear)'),
    private_key: z.string().optional().describe('Private key file path (empty string to clear)'),
    private_key_content: z.string().optional().describe('Private key content string (empty string to clear)'),
    passphrase: z.string().optional().describe('Private key passphrase (empty string to clear)'),
    use_agent: z.boolean().optional().describe('Use system ssh-agent'),
    keyboard_interactive: z.boolean().optional().describe('Enable keyboard-interactive auth'),
    proxy: z.string().optional().describe('Proxy preset ID (empty string to clear)'),
    jump_host: z.string().optional().describe('Jump host ID (empty string to clear)'),
  },
  async ({ server_id, name, host, port, username, password, private_key,
    private_key_content, passphrase, use_agent, keyboard_interactive, proxy, jump_host }) => {

    const existing = config.getServer(server_id);
    if (!existing) return text(`Server not found: ${server_id}`);

    if (proxy && proxy !== '' && !config.getProxy(proxy))
      return text(`Proxy not found: ${proxy}. Use add_proxy to add it first.`);
    if (jump_host && jump_host !== '' && !config.getServer(jump_host))
      return text(`Jump host not found: ${jump_host}. Use add_server to add it first.`);
    if (private_key && private_key !== '' && !fs.existsSync(private_key))
      return text(`Private key file not found: ${private_key}`);

    const updates: Record<string, any> = {};
    if (name !== undefined) updates.name = name;
    if (host !== undefined) updates.host = host;
    if (port !== undefined) updates.port = port;
    if (username !== undefined) updates.username = username;
    if (password !== undefined) updates.password = password || null;
    if (private_key_content !== undefined) updates.privateKeyContent = private_key_content || null;
    if (private_key !== undefined) updates.privateKey = private_key || null;
    if (passphrase !== undefined) updates.passphrase = passphrase || null;
    if (use_agent !== undefined) updates.useAgent = use_agent || null;
    if (keyboard_interactive !== undefined) updates.keyboardInteractive = keyboard_interactive || null;
    if (proxy !== undefined) updates.proxy = proxy || null;
    if (jump_host !== undefined) updates.jumpHost = jump_host || null;

    config.updateServer(server_id, updates);

    // If connection-related config changed, disconnect to auto-reconnect next time
    const connFields = ['host', 'port', 'username', 'password', 'privateKey', 'privateKeyContent', 'passphrase', 'useAgent', 'keyboardInteractive', 'proxy', 'jumpHost'];
    const changedConn = Object.keys(updates).some(k => connFields.includes(k));
    if (changedConn) {
      const ssh = pool.get(server_id);
      if (ssh) { await ssh.disconnect(); pool.delete(server_id); }
    }

    const changed = Object.keys(updates).map(k => {
      const v = updates[k];
      if (k === 'password' || k === 'passphrase' || k === 'privateKeyContent') return v ? `${k}: ***` : `${k}: (cleared)`;
      return v === null ? `${k}: (cleared)` : `${k}: ${v}`;
    });
    return text(`Server updated: ${server_id}\nChanged: ${changed.join(', ')}${changedConn ? '\n(connection config changed, will auto-reconnect on next operation)' : ''}`);
  },
);

server.tool(
  'delete_server',
  'Delete server configuration',
  { server_id: z.string().describe('Server ID') },
  async ({ server_id }) => {
    // Also disconnect
    const ssh = pool.get(server_id);
    if (ssh) { await ssh.disconnect(); pool.delete(server_id); }
    const ok = config.deleteServer(server_id);
    return text(ok ? `Server deleted: ${server_id}` : `Server not found: ${server_id}`);
  },
);

server.tool(
  'rename_server',
  'Rename server ID (alias)',
  {
    old_id: z.string().describe('Current server ID'),
    new_id: z.string().describe('New server ID'),
  },
  async ({ old_id, new_id }) => {
    if (old_id === new_id) return text('Old and new ID are the same, no change needed');
    // Migrate connection pool entry
    const ssh = pool.get(old_id);
    if (ssh) {
      pool.set(new_id, ssh);
      pool.delete(old_id);
    }
    const ok = config.renameServer(old_id, new_id);
    if (!ok) {
      // Rollback connection pool
      if (ssh) { pool.set(old_id, ssh); pool.delete(new_id); }
      return text(config.getServer(new_id) ? `New ID already taken: ${new_id}` : `Server not found: ${old_id}`);
    }
    return text(`Renamed: ${old_id} → ${new_id}`);
  },
);

// ── Proxy Config Management ──────────────────────────────────────────

server.tool('list_proxies', 'List all configured SOCKS proxies', {}, async () => {
  const proxies = config.getProxies();
  if (Object.keys(proxies).length === 0)
    return text('No configured proxies. Use add_proxy to add one.');

  const lines = Object.entries(proxies).map(([id, p]) => {
    const auth = p.username ? `, auth: ${p.username}` : '';
    return `  ${id}: ${p.name} SOCKS${p.type ?? 5} (${p.host}:${p.port}${auth})`;
  });
  return text('Configured proxies:\n' + lines.join('\n'));
});

server.tool(
  'add_proxy',
  'Add or update SOCKS proxy preset',
  {
    proxy_id: z.string().describe('Proxy ID (unique identifier)'),
    name: z.string().describe('Proxy name'),
    host: z.string().describe('Proxy server address'),
    port: z.number().int().describe('Proxy port'),
    type: z.enum(['4', '5']).optional().default('5').describe('SOCKS version, 4 or 5, default 5'),
    username: z.string().optional().describe('Auth username (optional)'),
    password: z.string().optional().describe('Auth password (optional)'),
  },
  async ({ proxy_id, name, host, port, type, username, password }) => {
    config.addProxy(proxy_id, {
      name, host, port,
      type: (parseInt(type ?? '5') as 4 | 5),
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
    });
    return text(`Proxy saved: ${proxy_id} SOCKS${type ?? 5} (${host}:${port})`);
  },
);

server.tool(
  'delete_proxy',
  'Delete proxy preset',
  { proxy_id: z.string().describe('Proxy ID') },
  async ({ proxy_id }) => {
    const ok = config.deleteProxy(proxy_id);
    return text(ok ? `Proxy deleted: ${proxy_id}` : `Proxy not found: ${proxy_id}`);
  },
);

// ── Start ──────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
