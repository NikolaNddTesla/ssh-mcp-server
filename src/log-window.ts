import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { LOG_WINDOW_PAGE } from './log-window-page.js';

const MAX_LINES = 3000;
const MAX_LINE = 8000;
const NO_CLIENT_MS = 120_000;
const WINDOW_GONE_MS = 12_000;

export interface LogFeed {
  ingest(chunk: string, which: 'stdout' | 'stderr'): void;
  finish(status: 'closed' | 'error', error: string | null, exitCode: number | null, dismiss?: boolean): void;
}

export interface OpenedLogWindow {
  id: string;
  url: string;
  launched: boolean;
  mode: 'app' | 'browser' | 'none';
  launchError?: string;
}

type WindowLaunch = Omit<OpenedLogWindow, 'id' | 'url'> & { close?: () => void };

export interface LogWindowInfo {
  window_id: string;
  server_id: string;
  title: string;
  source: string;
  status: 'live' | 'closed' | 'error';
  line_count: number;
  url: string;
  started_at: string;
  exit_code: number | null;
  error: string | null;
}

interface LogLine {
  n: number;
  which: 'stdout' | 'stderr';
  text: string;
}

interface SseClient {
  res: http.ServerResponse;
  sent: number;
}

interface FollowSession {
  id: string;
  token: string;
  serverId: string;
  title: string;
  source: string;
  status: 'live' | 'closed' | 'error';
  error: string | null;
  exitCode: number | null;
  dismiss: boolean;
  startedAt: number;
  lines: LogLine[];
  seq: number;
  outBuf: string;
  errBuf: string;
  clients: Set<SseClient>;
  stopRemote: () => void;
  abandonTimer: NodeJS.Timeout | null;
  everConnected: boolean;
  url: string;
}

const byId = new Map<string, FollowSession>();
const byToken = new Map<string, FollowSession>();
let seqId = 0;
let httpServer: http.Server | null = null;
let boundPort = 0;
let lastProfileSweep = 0;

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '');
}

function takeLines(prev: string, chunk: string): { lines: string[]; rest: string } {
  let merged = prev + chunk;
  const lines: string[] = [];
  while (merged.length > MAX_LINE && !merged.includes('\n')) {
    lines.push(merged.slice(0, MAX_LINE));
    merged = merged.slice(MAX_LINE);
  }
  const parts = merged.split('\n');
  let rest = parts.pop() ?? '';
  for (const part of parts) {
    const cut = part.endsWith('\r') ? part.slice(0, -1) : part;
    const cr = cut.lastIndexOf('\r');
    const line = cr >= 0 ? cut.slice(cr + 1) : cut;
    lines.push(line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line);
  }
  if (rest.length > MAX_LINE) {
    lines.push(rest.slice(0, MAX_LINE));
    rest = rest.slice(MAX_LINE);
  }
  return { lines, rest };
}

function writeEvent(res: http.ServerResponse, event: string, data: unknown) {
  if (res.writableEnded) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    /* client gone */
  }
}

function statusPayload(session: FollowSession) {
  return {
    status: session.status,
    error: session.error,
    exit_code: session.exitCode,
    dismiss: session.dismiss,
  };
}

function emit(session: FollowSession, text: string, which: 'stdout' | 'stderr') {
  const line: LogLine = { n: ++session.seq, which, text: stripAnsi(text) };
  session.lines.push(line);
  if (session.lines.length > MAX_LINES) {
    session.lines.splice(0, session.lines.length - MAX_LINES);
  }
  for (const client of session.clients) {
    writeEvent(client.res, 'line', line);
    client.sent = line.n;
  }
}

function ingest(session: FollowSession, chunk: string, which: 'stdout' | 'stderr') {
  if (session.status !== 'live') return;
  const prev = which === 'stdout' ? session.outBuf : session.errBuf;
  const taken = takeLines(prev, chunk);
  if (which === 'stdout') session.outBuf = taken.rest;
  else session.errBuf = taken.rest;
  for (const line of taken.lines) emit(session, line, which);
}

function flushRest(session: FollowSession) {
  if (session.outBuf) {
    emit(session, session.outBuf, 'stdout');
    session.outBuf = '';
  }
  if (session.errBuf) {
    emit(session, session.errBuf, 'stderr');
    session.errBuf = '';
  }
}

function broadcastStatus(session: FollowSession) {
  const payload = statusPayload(session);
  for (const client of session.clients) writeEvent(client.res, 'status', payload);
}

function finishSession(
  session: FollowSession,
  status: 'closed' | 'error',
  error: string | null,
  exitCode: number | null,
  dismiss = false,
) {
  if (session.status !== 'live') return;
  session.status = status;
  session.error = error;
  session.exitCode = exitCode;
  session.dismiss = dismiss;
  flushRest(session);
  try { session.stopRemote(); } catch { /* channel already closed */ }
  broadcastStatus(session);
}

function forget(session: FollowSession) {
  if (session.abandonTimer) clearTimeout(session.abandonTimer);
  session.abandonTimer = null;
  byId.delete(session.id);
  byToken.delete(session.token);
}

function armAbandon(session: FollowSession, ms: number) {
  if (session.abandonTimer) clearTimeout(session.abandonTimer);
  session.abandonTimer = setTimeout(() => {
    session.abandonTimer = null;
    if (session.clients.size > 0) return;
    if (session.status === 'live') finishSession(session, 'closed', null, null, false);
    forget(session);
  }, ms);
}

function infoOf(session: FollowSession): LogWindowInfo {
  return {
    window_id: session.id,
    server_id: session.serverId,
    title: session.title,
    source: session.source,
    status: session.status,
    line_count: session.lines.length,
    url: session.url,
    started_at: new Date(session.startedAt).toISOString(),
    exit_code: session.exitCode,
    error: session.error,
  };
}

function bootJson(session: FollowSession): string {
  return JSON.stringify({
    title: session.title,
    source: session.source,
    serverId: session.serverId,
    maxLines: MAX_LINES,
  }).replace(/</g, '\\u003c');
}

function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  const match = url.pathname.match(/^\/v\/([A-Za-z0-9_-]+)(\/stream|\/stop)?$/);
  if (!match) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const session = byToken.get(match[1]);
  if (!session) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('这条跟踪已经结束');
    return;
  }
  const action = match[2] || '';
  if (action === '' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      'Cache-Control': 'no-store',
    });
    res.end(LOG_WINDOW_PAGE.replace('__BOOT__', () => bootJson(session)));
    return;
  }
  if (action === '/stream' && req.method === 'GET') {
    attachStream(session, req, res);
    return;
  }
  if (action === '/stop' && req.method === 'POST') {
    finishSession(session, 'closed', null, session.exitCode, false);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(statusPayload(session)));
    return;
  }
  res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method not allowed');
}

function attachStream(session: FollowSession, req: http.IncomingMessage, res: http.ServerResponse) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  req.socket?.setTimeout(0);
  req.socket?.setNoDelay(true);
  res.write('retry: 2000\n\n');
  const client: SseClient = { res, sent: 0 };
  for (const line of session.lines) {
    writeEvent(res, 'line', line);
    client.sent = line.n;
  }
  writeEvent(res, 'status', statusPayload(session));
  client.sent = session.seq;
  session.clients.add(client);
  session.everConnected = true;
  if (session.abandonTimer) {
    clearTimeout(session.abandonTimer);
    session.abandonTimer = null;
  }
  const beat = setInterval(() => {
    if (res.writableEnded) {
      clearInterval(beat);
      return;
    }
    try { res.write(': ping\n\n'); } catch { clearInterval(beat); }
  }, 15000);
  req.on('close', () => {
    clearInterval(beat);
    session.clients.delete(client);
    if (session.clients.size === 0) armAbandon(session, WINDOW_GONE_MS);
  });
}

function ensureHttp(): Promise<number> {
  if (httpServer && boundPort) return Promise.resolve(boundPort);
  return new Promise((resolve, reject) => {
    const server = http.createServer(onRequest);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : 0;
      httpServer = server;
      resolve(boundPort);
    });
    server.on('error', reject);
  });
}

function profileRoot(): string {
  return path.join(os.tmpdir(), 'sshmcp-log-windows');
}

function sweepProfiles() {
  const now = Date.now();
  if (now - lastProfileSweep < 3600_000) return;
  lastProfileSweep = now;
  const root = profileRoot();
  if (!fs.existsSync(root)) return;
  const cutoff = now - 24 * 3600 * 1000;
  for (const name of fs.readdirSync(root)) {
    const full = path.join(root, name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
    } catch {
      /* still in use */
    }
  }
}

function browserCandidates(): string[] {
  const pf = process.env.ProgramFiles || process.env.PROGRAMFILES || '';
  const pf86 = process.env['ProgramFiles(x86)'] || process.env['PROGRAMFILES(X86)'] || '';
  const local = process.env.LOCALAPPDATA || '';
  if (process.platform === 'win32') {
    return [
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ];
  }
  return [
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
}

function findAppBrowser(): string | null {
  for (const candidate of browserCandidates()) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function launchWindow(url: string, slot: number): WindowLaunch {
  try {
    sweepProfiles();
    const exe = findAppBrowser();
    if (exe) {
      // A fresh profile per window. Edge keeps a single app window when the profile is already running.
      const dir = path.join(profileRoot(), crypto.randomBytes(6).toString('hex'));
      fs.mkdirSync(dir, { recursive: true });
      const x = 64 + (slot % 8) * 40;
      const y = 48 + (slot % 8) * 32;
      const child = spawn(exe, [
        `--user-data-dir=${dir}`,
        `--app=${url}`,
        '--window-size=1080,720',
        `--window-position=${x},${y}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-sync',
      ], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return { launched: true, mode: 'app', close: () => { child.kill(); } };
    }
    openDefault(url);
    return { launched: true, mode: 'browser' };
  } catch (e) {
    return { launched: false, mode: 'none', launchError: e instanceof Error ? e.message : String(e) };
  }
}

function openDefault(url: string) {
  let child;
  if (process.platform === 'win32') {
    child = spawn('cmd', ['/c', 'start', 'sshmcp', url], { detached: true, stdio: 'ignore', windowsHide: true });
  } else if (process.platform === 'darwin') {
    child = spawn('open', [url], { detached: true, stdio: 'ignore' });
  } else {
    child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  }
  child.on('error', () => {});
  child.unref();
}

export async function openLogWindow(input: {
  serverId: string;
  title: string;
  source: string;
  launch?: boolean;
  onStart: (feed: LogFeed) => Promise<{ stop: () => void }>;
}): Promise<OpenedLogWindow> {
  const port = await ensureHttp();
  const id = `lw_${++seqId}`;
  const token = crypto.randomBytes(12).toString('base64url');
  const url = `http://127.0.0.1:${port}/v/${token}`;
  const session: FollowSession = {
    id,
    token,
    serverId: input.serverId,
    title: input.title,
    source: input.source,
    status: 'live',
    error: null,
    exitCode: null,
    dismiss: false,
    startedAt: Date.now(),
    lines: [],
    seq: 0,
    outBuf: '',
    errBuf: '',
    clients: new Set(),
    stopRemote: () => {},
    abandonTimer: null,
    everConnected: false,
    url,
  };
  byId.set(id, session);
  byToken.set(token, session);
  armAbandon(session, NO_CLIENT_MS);

  const feed: LogFeed = {
    ingest: (chunk, which) => ingest(session, chunk, which),
    finish: (status, error, exitCode, dismiss) => finishSession(session, status, error, exitCode, dismiss === true),
  };
  try {
    const handle = await input.onStart(feed);
    session.stopRemote = () => handle.stop();
  } catch (e) {
    forget(session);
    throw e;
  }

  const launch = input.launch === false
    ? { launched: false, mode: 'none' as const }
    : launchWindow(url, byId.size - 1);
  return { id, url, launched: launch.launched, mode: launch.mode, launchError: launch.launchError };
}

export function listLogWindows(): LogWindowInfo[] {
  return [...byId.values()]
    .filter((session) => session.status === 'live' || session.clients.size > 0)
    .map(infoOf);
}

function dismissSession(session: FollowSession) {
  if (session.status === 'live') {
    finishSession(session, 'closed', null, session.exitCode, true);
    return;
  }
  session.dismiss = true;
  broadcastStatus(session);
}

export function closeLogWindow(id?: string): { closed: string[]; missing?: string } {
  if (!id) {
    const closed: string[] = [];
    for (const session of [...byId.values()]) {
      if (session.status === 'live' || session.clients.size > 0) {
        dismissSession(session);
        closed.push(session.id);
      }
    }
    return { closed };
  }
  const session = byId.get(id);
  if (!session) return { closed: [], missing: id };
  dismissSession(session);
  return { closed: [session.id] };
}
