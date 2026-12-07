import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { launchWindow } from './log-window.js';
import { TASK_CENTER_PAGE } from './task-center-page.js';
import type { TransferProgress } from './ssh-manager.js';

export const SHOW_AFTER_MS = 30_000;
const CLOSE_AFTER_MS = 2_000;
const HISTORY_LIMIT = 30;
const OUTPUT_LIMIT = 2800;

interface TaskDetails {
  kind: 'upload' | 'download' | 'command';
  server: string;
  name: string;
  path?: string;
}

interface Task extends TaskDetails {
  id: number;
  startedAt: number;
  finishedAt: number | null;
  activityAt: number;
  phase: string;
  status: 'running' | 'done' | 'error';
  progress: TransferProgress | null;
  error?: string;
  stdout: string;
  stderr: string;
}

interface TaskWindow {
  token: string;
  tasks: Map<number, Task>;
  closeAt: number | null;
  lastSeen: number | null;
  openedAt: number;
  hadFailure: boolean;
  closeApp?: () => void;
}

export class TaskCenter {
  private sequence = 0;
  private active = new Map<number, Task>();
  private window: TaskWindow | null = null;
  private listener: Promise<number> | null = null;

  constructor(
    private readonly launch: (url: string) => (() => void) | undefined = (url) => launchWindow(url, 0).close,
    private readonly showAfterMs = SHOW_AFTER_MS,
    private readonly closeAfterMs = CLOSE_AFTER_MS,
  ) {}

  begin(details: TaskDetails) {
    const now = Date.now();
    const task: Task = {
      ...details, id: ++this.sequence, startedAt: now, activityAt: now, finishedAt: null,
      phase: '准备中', status: 'running', progress: null, stdout: '', stderr: '',
    };
    if (!this.active.size && this.window?.hadFailure && !this.hasViewer(this.window, now)) {
      this.window = null;
    }
    this.active.set(task.id, task);
    if (this.window && (this.window.closeAt === null || this.window.closeAt > now)) {
      this.window.closeAt = null;
      this.window.tasks.set(task.id, task);
    }
    const timer = setTimeout(() => { void this.show(task); }, this.showAfterMs);
    timer.unref();

    const finish = (error?: string) => {
      if (!this.active.delete(task.id)) return;
      clearTimeout(timer);
      task.finishedAt = Date.now();
      task.status = error === undefined ? 'done' : 'error';
      task.error = error?.slice(0, OUTPUT_LIMIT);
      const window = this.window;
      if (!window?.tasks.has(task.id)) return;
      if (task.status === 'error') window.hadFailure = true;
      if (!this.active.size && !window.hadFailure) {
        const deadline = task.finishedAt + this.closeAfterMs;
        window.closeAt = deadline;
        const close = setTimeout(() => {
          if (window.closeAt === deadline) window.closeApp?.();
        }, this.closeAfterMs);
        close.unref();
      }
      for (const item of window.tasks.values()) {
        if (window.tasks.size <= this.active.size + HISTORY_LIMIT) break;
        if (item.status !== 'running') window.tasks.delete(item.id);
      }
    };
    return {
      phase(value: string) {
        if (value === task.phase) return;
        task.phase = value;
        task.progress = null;
        task.activityAt = Date.now();
      },
      progress(value: TransferProgress) {
        if (value.transferred !== task.progress?.transferred) task.activityAt = Date.now();
        task.progress = value;
      },
      output(chunk: string, stream: 'stdout' | 'stderr') {
        task.activityAt = Date.now();
        task[stream] = (task[stream] + chunk).slice(-OUTPUT_LIMIT);
      },
      finish,
    };
  }

  private async show(task: Task) {
    if (!this.active.has(task.id)) return;
    const current = this.window;
    if (current?.closeAt === null) {
      if (this.hasViewer(current, Date.now())
        || [...current.tasks.values()].some((item) => item.status === 'running' && item.id !== task.id)) return;
    }
    const window: TaskWindow = {
      token: randomBytes(18).toString('base64url'),
      tasks: new Map(this.active),
      closeAt: null,
      lastSeen: null,
      openedAt: Date.now(),
      hadFailure: false,
    };
    this.window = window;
    try {
      const port = await this.listen();
      if (!this.active.size || this.window !== window) {
        if (this.window === window) this.window = null;
        return;
      }
      window.closeApp = this.launch(`http://127.0.0.1:${port}/tasks/${window.token}`);
    } catch (error) {
      if (this.window === window) this.window = null;
      console.error('Task center window could not open:', error);
    }
  }

  private hasViewer(window: TaskWindow, now: number) {
    return window.lastSeen === null ? now - window.openedAt < 120_000 : now - window.lastSeen < 5000;
  }

  private listen(): Promise<number> {
    if (this.listener) return this.listener;
    this.listener = new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        const window = this.window;
        const url = window ? '/tasks/' + window.token : null;
        if (!window || req.method !== 'GET' || (req.url !== url && req.url !== url + '/state')) {
          res.writeHead(404).end();
          return;
        }
        window.lastSeen = Date.now();
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (req.url === url) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
          res.end(TASK_CENTER_PAGE);
        } else {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ tasks: [...window.tasks.values()], closeAt: window.closeAt }));
        }
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        const address = server.address();
        if (address && typeof address !== 'string') resolve(address.port);
      });
    }).catch((error) => {
      this.listener = null;
      throw error;
    });
    return this.listener;
  }
}
