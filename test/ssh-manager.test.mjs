import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generateKeyPairSync } from 'node:crypto';
import ssh2 from 'ssh2';
import { SshManager } from '../dist/ssh-manager.js';

const host = '127.0.0.1';
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  .export({ type: 'pkcs1', format: 'pem' });

async function listen(t, handler) {
  const peers = new Set();
  const server = new ssh2.Server({ hostKeys: [key] }, peer => {
    peers.add(peer);
    peer.on('error', () => {}); // tests deliberately break the transport
    peer.once('close', () => peers.delete(peer));
    peer.on('authentication', ctx => ctx.accept());
    peer.on('ready', () => handler(peer));
  });
  server.listen(0, host);
  await once(server, 'listening');
  t.after(() => {
    for (const peer of peers) peer.end();
    server.close();
  });
  return { host, username: 'test', port: server.address().port };
}

async function tunnel(t) {
  const state = { opens: 0, closes: 0 };
  const target = await listen(t, peer => {
    peer.on('session', accept => {
      accept().on('exec', accept => {
        const channel = accept();
        channel.write('ok');
        channel.exit(0);
        channel.end();
      });
    });
  });
  const jump = await listen(t, peer => {
    state.opens++;
    state.disconnect = () => peer.end();
    peer.once('close', () => state.closes++);
    peer.on('tcpip', accept => {
      const stream = accept();
      const socket = net.connect(target.port, host);
      socket.on('error', () => stream.close());
      stream.on('close', () => socket.destroy());
      peer.on('close', () => socket.destroy());
      stream.pipe(socket).pipe(stream);
      state.blackhole = () => { socket.unpipe(stream); stream.unpipe(socket); };
    });
  });
  return { target, jump, state };
}

test('target stops answering behind a responsive jump host', { timeout: 10000 }, async t => {
  const { target, jump, state } = await tunnel(t);
  const ssh = new SshManager();
  t.after(() => ssh.disconnect());
  const config = ssh.buildConnectConfig.bind(ssh);
  ssh.buildConnectConfig = async (...args) => {
    const cfg = await config(...args);
    assert.equal(cfg.keepaliveInterval, 10000);
    assert.equal(cfg.keepaliveCountMax, 3);
    return { ...cfg, keepaliveInterval: 150 };
  };
  const connect = async () => assert.equal(await ssh.connect(target, undefined, jump), true, ssh.lastError);
  await connect();
  assert.equal((await ssh.execute('test')).stdout, 'ok');
  state.blackhole();
  const lost = new Promise(resolve => ssh.client.once('close', resolve));
  const hung = assert.rejects(ssh.startCommand({ command: 'test' }), /closed|response/i);
  await Promise.all([lost, hung]);
  assert.equal(ssh.isConnected(), false);
  await connect();
  assert.equal((await ssh.execute('test')).stdout, 'ok');
  assert.equal(state.closes, 1);
});

test('concurrent MCP requests share one reconnect after a jump disconnect', { timeout: 10000 }, async t => {
  const { target, jump, state } = await tunnel(t);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sshmcp-test-'));
  const dir = path.join(home, '.ssh-mcp');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    servers: { jump, target: { ...target, name: 'target', jumpHost: 'jump' } },
  }));
  const mcp = new Client({ name: 'test', version: '1' });
  t.after(async () => {
    await mcp.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await mcp.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/index.js'], env: { HOME: home, USERPROFILE: home },
  }));
  const call = async name => (await mcp.callTool({ name, arguments: { server_id: 'target' } })).content[0].text;
  assert.match(await call('connect'), /Connected: target/);
  state.disconnect();
  while (!(await call('get_server')).includes('(disconnected)')) {
    t.signal.throwIfAborted();
    await delay(20);
  }
  const results = await Promise.all(Array.from({ length: 5 }, () => call('connect')));
  for (const result of results) assert.match(result, /Connected: target/);
  assert.equal(state.opens, 2);
});

test('unanswered forwarding request expires and releases the jump connection', { timeout: 5000 }, async t => {
  const jump = await listen(t, peer => peer.on('tcpip', () => {}));
  const ssh = new SshManager();
  const watch = ssh.watch.bind(ssh);
  ssh.watch = (client, op, ms, run) => watch(client, op, 100, run);
  assert.equal(await ssh.connect(jump, undefined, jump), false);
  assert.match(ssh.lastError, /forwarding.*no progress/);
  assert.equal(ssh.jumpClient, null);
});

test('SFTP progress extends the deadline without a progress observer', async () => {
  const ssh = new SshManager();
  const watch = ssh.watch.bind(ssh);
  ssh.watch = (client, op, ms, run) => watch(client, op, 200, run);
  const client = ssh.client = new EventEmitter();
  client.destroy = () => client.emit('close');
  ssh.sftp = {
    async fastPut(src, dest, { step }, done) {
      for (let i = 1; i <= 5; ++i) {
        await delay(60);
        step(i, 1, 5);
      }
      done();
    },
    fastGet() {},
  };
  await ssh.uploadFile('package.json', 'unused');
  assert.equal(ssh.isConnected(), true);
  await assert.rejects(ssh.downloadFile('unused', 'unused'), /fastGet.*no progress/);
  assert.equal(ssh.isConnected(), false);
  assert.equal(client.listenerCount('close'), 0);
});

test('an unresponsive command channel is evicted before the long command timeout', { timeout: 5000 }, async t => {
  const target = await listen(t, peer => peer.on('session', () => {}));
  const ssh = new SshManager();
  t.after(() => ssh.disconnect());
  assert.equal(await ssh.connect(target), true, ssh.lastError);
  const watch = ssh.watch.bind(ssh);
  ssh.watch = (client, op, ms, run) => {
    assert.equal(ms, 20000);
    return watch(client, op, 150, run);
  };
  const result = await ssh.execute('test', 300000);
  assert.equal(result.ok, false);
  assert.match(result.stderr, /command channel.*no progress/);
  assert.equal(ssh.isConnected(), false);
});
