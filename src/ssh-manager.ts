import fs from 'fs';
import path from 'path';
import os from 'os';
import net from 'net';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Client, ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2';
import { SocksClient } from 'socks';
import { ServerConfig, ProxyConfig } from './types.js';

export interface TransferResult {
  bytes: number;
  files: number;
  elapsed: number;  // ms
  speed: number;    // bytes/s
  skipped?: boolean;       // single file: skipped (same MD5)
  skippedFiles?: number;   // directory: number of skipped files
  remoteOnly?: string[];   // directory: files existing on remote but not locally (possibly stale/outdated)
}

export interface TransferProgress {
  transferred: number;
  total: number;
  speed: number;      // bytes/s
  startTime: number;
}

export type OnProgress = (progress: TransferProgress) => void;
export type OnPhase = (phase: string) => void;

const execFileAsync = promisify(execFile);
const TAR_OPTIONS = { timeout: 300_000, windowsHide: true };

export interface StartCommandSpec {
  /** Single-line or multi-line shell. Ignored when script is set. */
  command?: string;
  /** Remote script body. Written to a temp file and executed, then removed. */
  script?: string;
  pty?: boolean;
  /** Bytes written to the remote stdin (or the PTY). Does not include the sudo password. */
  stdin?: string;
  /** Default true: prefix LC_ALL=C so remote errors stay in English. */
  lcC?: boolean;
  cwd?: string;
  /** Run via `sudo -S -p ''` using sudoPassword. The password is not part of the command string. */
  sudo?: boolean;
  sudoPassword?: string;
}

export interface RunningExec {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  closed: boolean;
  error: string | null;
  write(data: string): void;
  close(): void;
}

export interface LiveStream {
  readonly closed: boolean;
  close(): void;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export class SshManager {
  private client: Client | null = null;
  private jumpClient: Client | null = null;
  private sftp: SFTPWrapper | null = null;
  public lastError = '';
  /** auth: TCP/SSH up but login rejected. connect: could not open a session. */
  public lastErrorKind: '' | 'auth' | 'connect' = '';
  /** Config used for the current connection, including quick_connect. */
  public connectedServer: ServerConfig | null = null;

  // ── Connection ──────────────────────────────────────────────

  async connect(server: ServerConfig, proxy?: ProxyConfig, jumpServer?: ServerConfig): Promise<boolean> {
    await this.disconnect();
    let sock: net.Socket | undefined;
    try {
      if (jumpServer) {
        sock = await this.createJumpSocket(server.host, server.port, jumpServer);
      } else if (proxy) {
        sock = await this.createProxySocket(server.host, server.port, proxy);
      }

      const client = await this.openClient(server, sock);
      this.client = client;
      this.connectedServer = server;
      this.lastError = '';
      this.lastErrorKind = '';
      return true;
    } catch (e) {
      sock?.destroy();
      await this.disconnect();
      this.lastError = e instanceof Error ? e.message : String(e);
      this.lastErrorKind = /authentication/i.test(this.lastError) ? 'auth' : 'connect';
      return false;
    }
  }

  /** Test connectivity only, does not retain connection */
  async testConnection(server: ServerConfig, proxy?: ProxyConfig, jumpServer?: ServerConfig): Promise<boolean> {
    const tmp = new SshManager();
    const ok = await tmp.connect(server, proxy, jumpServer);
    await tmp.disconnect();
    if (!ok) this.lastError = tmp.lastError;
    return ok;
  }

  private async buildConnectConfig(server: ServerConfig, sock?: net.Socket): Promise<ConnectConfig> {
    const cfg: ConnectConfig = {
      host: server.host,
      port: server.port,
      username: server.username,
      readyTimeout: 15000,
      // The jump host can still answer while its route to the target is dead.
      keepaliveInterval: 10_000,
      keepaliveCountMax: 3,
      ...(sock ? { sock } : {}),
    };

    if (server.useAgent) {
      // Use system ssh-agent
      const agentSocket = process.env.SSH_AUTH_SOCK;
      if (agentSocket) cfg.agent = agentSocket;
    }

    if (server.privateKeyContent) {
      cfg.privateKey = server.privateKeyContent;
      if (server.passphrase) cfg.passphrase = server.passphrase;
    } else if (server.privateKey) {
      cfg.privateKey = fs.readFileSync(server.privateKey);
      if (server.passphrase) cfg.passphrase = server.passphrase;
    }

    if (server.password) cfg.password = server.password;

    if (server.keyboardInteractive) cfg.tryKeyboard = true;

    return cfg;
  }

  private async createProxySocket(host: string, port: number, proxy: ProxyConfig): Promise<net.Socket> {
    const { socket } = await SocksClient.createConnection({
      proxy: {
        host: proxy.host,
        port: proxy.port,
        type: proxy.type ?? 5,
        ...(proxy.username ? { userId: proxy.username } : {}),
        ...(proxy.password ? { password: proxy.password } : {}),
      },
      command: 'connect',
      destination: { host, port },
    });
    return socket;
  }

  private async openClient(server: ServerConfig, sock?: net.Socket): Promise<Client> {
    const cfg = await this.buildConnectConfig(server, sock);
    const client = new Client();
    if (server.keyboardInteractive) {
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        finish(prompts.map(() => server.password ?? ''));
      });
    }
    const ready = new Promise<void>((resolve, reject) => {
      const lost = (error: Error) => {
        reject(error);
        // A delayed close from an old transport must not evict its replacement.
        if (client === this.client || client === this.jumpClient) this.dropTransport();
      };
      client.once('ready', resolve);
      client.on('error', lost);
      client.once('close', () => lost(new Error('SSH connection closed')));
      client.once('end', () => lost(new Error('SSH connection ended')));
      client.connect(cfg);
    });
    try {
      await ready;
      return client;
    } catch (error) {
      client.destroy();
      throw error;
    }
  }

  private async createJumpSocket(host: string, port: number, jump: ServerConfig): Promise<net.Socket> {
    const client = await this.openClient(jump);
    this.jumpClient = client;
    return this.watch(client, 'SSH forwarding', 15_000, () => new Promise<net.Socket>((resolve, reject) => {
      client.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
        if (err) return reject(err);
        if (this.jumpClient !== client) {
          stream.destroy();
          return reject(new Error('Jump connection closed'));
        }
        resolve(stream as unknown as net.Socket);
      });
    }));
  }

  // Bound an individual wait. Progress refreshes the deadline even when the
  // caller did not request progress notifications. Never replay a timed-out write.
  private async watch<T>(client: Client, operation: string, ms: number,
    run: (progress: () => void) => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let closed: () => void;
    const failure = new Promise<never>((_, reject) => {
      closed = () => reject(new Error(operation + ': SSH connection closed'));
      client.once('close', closed);
      timer = setTimeout(() => {
        reject(new Error(operation + ': no progress for ' + ms / 1000 + 's'));
        if (client === this.client || client === this.jumpClient) this.dropTransport();
      }, ms);
    });
    try {
      return await Promise.race([failure, run(() => timer?.refresh())]);
    } finally {
      clearTimeout(timer);
      timer = undefined;
      client.off('close', closed!);
    }
  }

  private dropTransport(): void {
    const client = this.client;
    const jump = this.jumpClient;
    this.client = this.jumpClient = this.sftp = null;
    // An ssh2 forwarding channel can wait for a peer close. Destroy the
    // underlying jump TCP connection too, including on target handshake errors.
    client?.destroy();
    jump?.destroy();
  }

  async disconnect(): Promise<void> {
    this.dropTransport();
    this.connectedServer = null;
  }

  isConnected(): boolean {
    return this.client !== null;
  }

  // ── Command Execution ──────────────────────────────────────────

  async execute(command: string, timeoutMs = 30000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    if (!this.client) throw new Error('Not connected to server');

    const deadline = Date.now() + timeoutMs;
    let stream: ClientChannel;
    try {
      stream = await this.openExec(command, false, Math.min(timeoutMs, 20_000));
    } catch (error) {
      return { ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
    }
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        resolve({ ok: false, stdout, stderr: `[Timeout] Command exceeded ${timeoutMs / 1000}s` });
        stream.close();
      }, Math.max(0, deadline - Date.now()));
      stream.on('data', (d: Buffer) => (stdout += d.toString()));
      stream.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      stream.on('error', (error: Error) => {
        clearTimeout(timer);
        resolve({ ok: false, stdout, stderr: error.message });
      });
      stream.once('close', (code: number) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout, stderr });
      });
    });
  }

  /**
   * Start a command and return as soon as the channel is open.
   * Multi-line command and script are written to a remote temp file so newlines
   * and quotes reach the remote shell unchanged.
   * Throws when the channel cannot be opened. A non-zero exit is not an error.
   */
  async startCommand(spec: StartCommandSpec, observer?: {
    output(chunk: string, stream: 'stdout' | 'stderr'): void;
    finish(error?: string): void;
  }): Promise<RunningExec> {
    const prep = await this.prepareExec(spec);
    const stream = await this.openExec(prep.execLine, spec.pty === true);

    const running: RunningExec = {
      stdout: '',
      stderr: '',
      exitCode: null,
      closed: false,
      error: null,
      write(data: string) {
        if (!running.closed) stream.write(data);
      },
      close() {
        if (!running.closed) stream.close();
      },
    };

    stream.on('data', (d: Buffer) => {
      const chunk = d.toString();
      running.stdout += chunk;
      observer?.output(chunk, 'stdout');
    });
    stream.stderr?.on('data', (d: Buffer) => {
      const chunk = d.toString();
      running.stderr += chunk;
      observer?.output(chunk, 'stderr');
    });
    stream.on('close', (code: number | null) => {
      running.closed = true;
      running.exitCode = typeof code === 'number' ? code : null;
      observer?.finish(running.error ?? (code === 0 ? undefined : typeof code === 'number' ? `退出码 ${code}` : 'SSH 通道关闭，未收到退出码'));
    });
    stream.on('error', (err: Error) => {
      running.error = err.message;
      observer?.finish(err.message);
    });

    if (prep.initialStdin) stream.write(prep.initialStdin);
    if (prep.endStdin) stream.end();
    return running;
  }

  /**
   * Start a command and push output as it arrives. Does not keep the full transcript.
   * Used by the live log window. Throws when the channel cannot be opened.
   */
  async startStream(
    spec: StartCommandSpec,
    onChunk: (chunk: string, which: 'stdout' | 'stderr') => void,
    onClose: (info: { exitCode: number | null; error: string | null }) => void,
  ): Promise<LiveStream> {
    const prep = await this.prepareExec({ ...spec, pty: false });
    const stream = await this.openExec(prep.execLine, false);
    let closed = false;
    let settled = false;
    let exitCode: number | null = null;
    let error: string | null = null;
    const settle = () => {
      if (settled) return;
      settled = true;
      closed = true;
      onClose({ exitCode, error });
    };
    stream.on('data', (d: Buffer) => onChunk(d.toString(), 'stdout'));
    stream.stderr?.on('data', (d: Buffer) => onChunk(d.toString(), 'stderr'));
    stream.on('error', (err: Error) => {
      error = err.message;
      try { stream.close(); } catch { /* already closing */ }
    });
    stream.on('close', (code: number | null) => {
      exitCode = typeof code === 'number' ? code : null;
      settle();
    });
    if (prep.initialStdin) stream.write(prep.initialStdin);
    if (prep.endStdin) stream.end();
    return {
      get closed() { return closed; },
      close() {
        if (closed) return;
        closed = true;
        try { stream.close(); } catch { settle(); }
      },
    };
  }

  private async prepareExec(spec: StartCommandSpec): Promise<{ execLine: string; initialStdin: string; endStdin: boolean }> {
    if (!this.client) throw new Error('Not connected to server');
    const source = spec.script ?? spec.command;
    if (source == null || source === '') throw new Error('command or script is required');
    if (spec.sudo && !spec.sudoPassword) {
      throw new Error('这台服务器没有保存口令，无法 sudo');
    }

    const useFile = spec.script != null || source.includes('\n');
    let filePath: string | null = null;
    if (useFile) {
      filePath = await this.writeTempScript(source.endsWith('\n') ? source : `${source}\n`);
    }

    let inner = useFile
      ? `sh ${shellQuote(filePath!)}; __rc=$?; rm -f ${shellQuote(filePath!)}; exit $__rc`
      : source;
    if (spec.cwd) inner = `cd ${shellQuote(spec.cwd)} || exit 1; ${inner}`;
    if (spec.lcC !== false) inner = `export LC_ALL=C; ${inner}`;

    const execLine = spec.sudo
      ? `sudo -S -p '' sh -c ${shellQuote(inner)}`
      : inner;

    const stdinParts: string[] = [];
    if (spec.sudo) stdinParts.push(`${spec.sudoPassword}\n`);
    if (spec.stdin) stdinParts.push(spec.stdin);
    // A PTY stays open so session_write can send the next answer.
    // Without a PTY, close stdin after the provided bytes so readers see EOF.
    return { execLine, initialStdin: stdinParts.join(''), endStdin: !spec.pty };
  }

  private openExec(execLine: string, pty: boolean, timeoutMs = 20_000): Promise<ClientChannel> {
    const client = this.client;
    if (!client) return Promise.reject(new Error('Not connected to server'));
    return this.watch(client, 'SSH command channel', timeoutMs, () => new Promise<ClientChannel>((resolve, reject) => {
      client.exec(
        execLine,
        pty ? { pty: { term: 'vt100', cols: 120, rows: 40 } } : {},
        (err, ch) => (err ? reject(err) : resolve(ch)),
      );
    }));
  }

  private async writeTempScript(content: string): Promise<string> {
    const name = `sshmcp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.sh`;
    const sftp = await this.getSftp();
    const client = this.client!;
    const tryWrite = (full: string) => this.watch(client, 'SFTP script write', 60_000, () => new Promise<string>((resolve, reject) => {
      const ws = sftp.createWriteStream(full, { mode: 0o700 });
      ws.on('error', reject);
      ws.on('close', () => resolve(full));
      ws.end(content);
    }));
    try {
      return await tryWrite(`/tmp/${name}`);
    } catch {
      if (this.client !== client) throw new Error('SSH connection lost writing script');
      const home = await this.execute('printf %s "$HOME"', 5000);
      const dir = (home.stdout || '/tmp').trim() || '/tmp';
      return await tryWrite(`${dir}/${name}`);
    }
  }

  // ── SFTP Tools ─────────────────────────────────────────

  private getSftp(): Promise<SFTPWrapper> {
    if (this.sftp) return Promise.resolve(this.sftp);
    if (!this.client) return Promise.reject(new Error('Not connected to server'));
    const client = this.client;
    return this.watch(client, 'SFTP channel', 20_000, () => new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) return reject(err);
        if (client !== this.client) {
          sftp.end();
          return reject(new Error('SSH connection closed'));
        }
        const clear = () => {
          if (this.sftp === sftp) this.sftp = null;
        };
        sftp.once('close', clear);
        sftp.on('error', clear);
        this.sftp = sftp;
        resolve(sftp);
      });
    }));
  }

  private async transferFile(direction: 'fastGet' | 'fastPut', source: string, destination: string,
    onProgress?: OnProgress): Promise<number> {
    const sftp = await this.getSftp();
    const startTime = Date.now();
    await this.watch(this.client!, 'SFTP ' + direction, 60_000, progress => new Promise<void>((resolve, reject) => {
      sftp[direction](source, destination, {
        step: (transferred: number, _chunk: number, total: number) => {
          progress();
          const elapsed = (Date.now() - startTime) / 1000;
          onProgress?.({ transferred, total, speed: elapsed > 0 ? transferred / elapsed : 0, startTime });
        },
      }, err => err ? reject(err) : resolve());
    }));
    return Date.now() - startTime;
  }

  async uploadFile(localPath: string, remotePath: string, onProgress?: OnProgress, skipSame?: boolean, onPhase?: OnPhase): Promise<TransferResult> {
    const stat = fs.statSync(localPath);

    // MD5 dedup: skip if local and remote are identical
    if (skipSame) {
      onPhase?.('校验文件');
      const localMd5 = await this.computeLocalMd5(localPath);
      const remoteMd5 = await this.computeRemoteMd5(remotePath);
      if (localMd5 && remoteMd5 && localMd5 === remoteMd5) {
        return { bytes: 0, files: 1, elapsed: 0, speed: 0, skipped: true };
      }
    }

    onPhase?.('正在上传');
    const elapsed = await this.transferFile('fastPut', localPath, remotePath, onProgress);
    return { bytes: stat.size, files: 1, elapsed, speed: elapsed > 0 ? stat.size / (elapsed / 1000) : 0 };
  }

  async downloadFile(remotePath: string, localPath: string, onProgress?: OnProgress, onPhase?: OnPhase): Promise<TransferResult> {
    const dir = path.dirname(localPath);
    if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    onPhase?.('正在下载');
    const elapsed = await this.transferFile('fastGet', remotePath, localPath, onProgress);
    const bytes = fs.statSync(localPath).size;
    return { bytes, files: 1, elapsed, speed: elapsed > 0 ? bytes / (elapsed / 1000) : 0 };
  }

  /**
   * Upload directory: local tar.gz → SFTP upload → remote extract → cleanup.
   * Much faster than per-file upload, especially for many small files.
   */
  async uploadDirectory(localDir: string, remoteDir: string, onProgress?: OnProgress, skipSame?: boolean, onPhase?: OnPhase): Promise<TransferResult> {
    onPhase?.('扫描本地目录');
    const allFiles = await this.listFiles(localDir);
    const start = Date.now();

    let filesToUpload = allFiles;
    let skippedCount = 0;
    let remoteOnly: string[] = [];
    const localFileSet = new Set(allFiles);

    // MD5 dedup: only upload changed files, also find remote-only files
    if (skipSame && allFiles.length > 0) {
      onPhase?.('比较文件');
      const remoteMd5Map = await this.getRemoteMd5Map(remoteDir);
      if (remoteMd5Map) {
        filesToUpload = [];
        for (const relPath of allFiles) {
          const localMd5 = await this.computeLocalMd5(path.join(localDir, relPath));
          const remoteMd5 = remoteMd5Map.get(relPath);
          if (localMd5 && remoteMd5 && localMd5 === remoteMd5) {
            skippedCount++;
          } else {
            filesToUpload.push(relPath);
          }
        }
        // Collect files existing on remote but not locally
        for (const remotePath of remoteMd5Map.keys()) {
          if (!localFileSet.has(remotePath)) {
            remoteOnly.push(remotePath);
          }
        }
        // All identical, nothing to upload
        if (filesToUpload.length === 0) {
          return {
            bytes: 0, files: 0, elapsed: Date.now() - start, speed: 0,
            skippedFiles: skippedCount,
            ...(remoteOnly.length > 0 ? { remoteOnly } : {}),
          };
        }
      }
    }

    // Compress to tar.gz (only changed files when skipSame)
    const tmpName = `sshmcp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.tar.gz`;
    const tmpLocal = path.join(os.tmpdir(), tmpName);
    const remoteTar = `/tmp/${tmpName}`;

    try {
      onPhase?.('本地打包');
      if (skipSame && filesToUpload.length < allFiles.length) {
        // Write file list, only pack changed files
        const listFile = path.join(os.tmpdir(), `sshmcp_filelist_${Date.now()}.txt`);
        fs.writeFileSync(listFile, filesToUpload.join('\n'), 'utf-8');
        try {
          await execFileAsync('tar', ['-czf', tmpLocal, '-C', localDir, '-T', listFile], TAR_OPTIONS);
        } finally {
          try { fs.unlinkSync(listFile); } catch { /* ignore */ }
        }
      } else {
        await execFileAsync('tar', ['-czf', tmpLocal, '-C', localDir, '.'], TAR_OPTIONS);
      }
      const tarSize = fs.statSync(tmpLocal).size;

      onPhase?.('正在上传');
      await this.transferFile('fastPut', tmpLocal, remoteTar, onProgress);

      // Remote extraction
      onPhase?.('远端解压');
      const { ok, stderr } = await this.execute(
        `mkdir -p ${remoteDir} && tar -xzf ${remoteTar} -C ${remoteDir} && rm -f ${remoteTar}`,
        120000,
      );
      if (!ok) {
        await this.execute(`rm -f ${remoteTar}`, 5000).catch(() => {});
        throw new Error(`Remote extraction failed: ${stderr}`);
      }

      const elapsed = Date.now() - start;
      return {
        bytes: tarSize, files: filesToUpload.length, elapsed,
        speed: elapsed > 0 ? tarSize / (elapsed / 1000) : 0,
        ...(skippedCount > 0 ? { skippedFiles: skippedCount } : {}),
        ...(remoteOnly.length > 0 ? { remoteOnly } : {}),
      };
    } finally {
      try { fs.unlinkSync(tmpLocal); } catch { /* ignore */ }
    }
  }

  /** Recursively count files in directory */
  private async countFiles(dir: string): Promise<number> {
    let count = 0;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) count += await this.countFiles(path.join(dir, e.name));
      else count++;
    }
    return count;
  }

  /** Recursively list all file relative paths in directory */
  private async listFiles(dir: string, base = '', result: string[] = []): Promise<string[]> {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const rel = base ? `${base}/${e.name}` : e.name;
      if (e.isDirectory()) await this.listFiles(path.join(dir, e.name), rel, result);
      else result.push(rel);
    }
    return result;
  }

  /** Compute local file MD5 */
  private async computeLocalMd5(filePath: string): Promise<string> {
    const hash = crypto.createHash('md5');
    for await (const data of fs.createReadStream(filePath)) hash.update(data);
    return hash.digest('hex');
  }

  /** Compute remote file MD5 (returns null if file doesn't exist) */
  private async computeRemoteMd5(remotePath: string): Promise<string | null> {
    const { ok, stdout } = await this.execute(`md5sum "${remotePath}" 2>/dev/null | awk '{print $1}'`, 10000);
    if (!ok || !stdout.trim()) return null;
    return stdout.trim();
  }

  /** Get MD5 map of all files in remote directory (relative path → md5) */
  private async getRemoteMd5Map(remoteDir: string): Promise<Map<string, string> | null> {
    const { ok, stdout } = await this.execute(
      `find "${remoteDir}" -type f -exec md5sum {} + 2>/dev/null`,
      60000,
    );
    if (!ok || !stdout.trim()) return null;
    const map = new Map<string, string>();
    const prefix = remoteDir.endsWith('/') ? remoteDir : remoteDir + '/';
    for (const line of stdout.trim().split('\n')) {
      const match = line.match(/^([a-f0-9]{32})\s+(.+)$/);
      if (match) {
        const relPath = match[2].startsWith(prefix) ? match[2].slice(prefix.length) : match[2];
        map.set(relPath, match[1]);
      }
    }
    return map;
  }

  async readFile(remotePath: string, offset = 0, limit?: number): Promise<{ content: string; totalLines: number; readLines: number }> {
    const sftp = await this.getSftp();
    const data = await this.watch(this.client!, 'SFTP read', 60_000, progress => new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(remotePath, { encoding: 'utf-8' });
      stream.on('data', (chunk: Buffer) => { progress(); chunks.push(Buffer.from(chunk)); });
      stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      stream.on('error', reject);
    }));
    const allLines = data.split('\n');
    const totalLines = allLines.length;
    const sliced = limit ? allLines.slice(offset, offset + limit) : allLines.slice(offset);
    return { content: sliced.join('\n'), totalLines, readLines: sliced.length };
  }

  async downloadDirectory(remotePath: string, localPath: string, onProgress?: OnProgress, onPhase?: OnPhase): Promise<TransferResult> {
    const start = Date.now();
    const tmpName = `sshmcp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.tar.gz`;
    const remoteTar = `/tmp/${tmpName}`;
    const tmpLocal = path.join(os.tmpdir(), tmpName);

    try {
      // 1. Remote compression
      onPhase?.('远端打包');
      const { ok, stderr } = await this.execute(
        `tar -czf ${remoteTar} -C "${remotePath}" .`,
        300000,
      );
      if (!ok) throw new Error(`Remote compression failed: ${stderr}`);

      // 2. SFTP download archive
      onPhase?.('正在下载');
      await this.transferFile('fastGet', remoteTar, tmpLocal, onProgress);
      const bytes = fs.statSync(tmpLocal).size;

      // 3. Cleanup remote temp file
      onPhase?.('远端清理');
      await this.execute(`rm -f ${remoteTar}`, 5000).catch(() => {});

      // 4. Local extraction
      onPhase?.('本地解压');
      if (!fs.existsSync(localPath)) fs.mkdirSync(localPath, { recursive: true });
      await execFileAsync('tar', ['-xzf', tmpLocal, '-C', localPath], TAR_OPTIONS);

      // Count files
      onPhase?.('统计文件');
      const fileCount = await this.countFiles(localPath);
      const elapsed = Date.now() - start;
      return { bytes, files: fileCount, elapsed, speed: elapsed > 0 ? bytes / (elapsed / 1000) : 0 };
    } finally {
      try { fs.unlinkSync(tmpLocal); } catch { /* ignore */ }
    }
  }

  async writeFile(remotePath: string, content: string): Promise<void> {
    const sftp = await this.getSftp();
    return this.watch(this.client!, 'SFTP write', 60_000, () => new Promise<void>((resolve, reject) => {
      sftp.open(remotePath, 'w', (err, handle) => {
        if (err) return reject(err);
        const buf = Buffer.from(content, 'utf-8');
        sftp.write(handle, buf, 0, buf.length, 0, (err2) => {
          sftp.close(handle, err3 => (err2 || err3) ? reject(err2 || err3) : resolve());
        });
      });
    }));
  }

}
