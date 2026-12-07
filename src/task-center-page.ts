export const TASK_CENTER_PAGE = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>SSH 任务中心</title>
<style>
  :root { color-scheme: dark; --bg: #10171e; --panel: #171f27; --line: #303c47; --text: #e4edf2; --muted: #a2b1bf; --accent: #78e2cc; --warn: #ffc58c; --mono: "Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--text); font: 14px/1.5 Bahnschrift, "Microsoft YaHei UI", "PingFang SC", sans-serif; }
  header, main { padding-inline: clamp(16px, 4vw, 36px); }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; align-items: flex-end; padding-block: 22px 16px; border-bottom: 1px solid var(--line); background: radial-gradient(ellipse at top left, #233940, transparent 64%), #1c252e; }
  header p { margin: 0; color: var(--accent); font: 12px var(--mono); }
  h1 { margin: 6px 0 0; font-size: 27px; letter-spacing: .04em; }
  #summary { color: var(--muted); }
  main { display: grid; gap: 10px; max-width: 1280px; margin: auto; padding-block: 16px 24px; }
  article { padding: 14px 16px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
  .heading { display: grid; grid-template-columns: 34px minmax(0,1fr) auto; align-items: start; gap: 10px; }
  .symbol { text-align: center; border-radius: 5px; color: var(--accent); background: #223d3d; font: 15px/34px var(--mono); }
  h2 { margin: 0; font: 600 15px/1.5 var(--mono); overflow-wrap: anywhere; }
  .source, .activity { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
  .source { margin: 2px 0 0; font-family: var(--mono); }
  .status { color: var(--accent); white-space: nowrap; font-size: 12px; }
  article[data-status="error"] { border-color: #87583f; }
  article[data-status="error"] .status, .error, .quiet { color: var(--warn); }
  progress { appearance: none; width: 100%; height: 6px; margin-top: 13px; border: 0; border-radius: 20px; background: #2c3a44; color: var(--accent); }
  progress::-webkit-progress-bar { border-radius: 20px; background: #2c3a44; }
  progress::-webkit-progress-value { border-radius: 20px; background: var(--accent); }
  progress::-moz-progress-bar { border-radius: 20px; background: var(--accent); }
  .activity { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 3px 14px; margin-top: 8px; }
  .metrics { font-family: var(--mono); color: var(--text); }
  details { margin-top: 10px; }
  summary { cursor: pointer; color: var(--muted); font-size: 12px; }
  pre { margin: 6px 0 0; padding: 7px 9px; max-height: 140px; overflow: auto; background: var(--bg); border-radius: 5px; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 var(--mono); scrollbar-color: #495c6b var(--bg); }
  .stderr { color: var(--warn); }
  .error { margin: 8px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
</head>
<body>
<header>
  <div><p>SSH</p><h1>任务中心</h1></div>
  <span id="summary" role="status">正在连接</span>
</header>
<main id="tasks" aria-label="任务列表"></main>
<template id="card">
  <article>
    <div class="heading">
      <span class="symbol" aria-hidden="true"></span>
      <div><h2></h2><p class="source"></p></div>
      <span class="status"></span>
    </div>
    <progress max="100" aria-label="传输进度" hidden></progress>
    <div class="activity"><span class="metrics"></span><span class="elapsed"></span></div>
    <details open hidden><summary>最近输出</summary><pre class="stdout" aria-label="标准输出" tabindex="0" hidden></pre><pre class="stderr" aria-label="标准错误" tabindex="0" hidden></pre></details>
    <p class="error" hidden></p>
  </article>
</template>
<script>
const list = document.getElementById('tasks');
const template = document.getElementById('card');
const summary = document.getElementById('summary');
const cards = new Map();

function duration(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return (hours ? hours + ' 小时 ' : '') + (minutes ? minutes + ' 分 ' : '') + seconds % 60 + ' 秒';
}

function bytes(size) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return size.toFixed(unit ? 1 : 0) + ' ' + units[unit];
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function showOutput(node, value) {
  const clean = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r(?!\n)/g, '\n');
  if (node.textContent !== clean) {
    const follow = node.scrollHeight - node.scrollTop - node.clientHeight < 4;
    node.textContent = clean;
    node.hidden = !clean;
    if (follow) node.scrollTop = node.scrollHeight;
  }
}

function render(task, now) {
  let article = cards.get(task.id);
  if (!article) {
    article = template.content.firstElementChild.cloneNode(true);
    article.querySelector('.symbol').textContent = { upload: '↑', download: '↓', command: '›_' }[task.kind];
    article.querySelector('h2').textContent = task.name;
    article.querySelector('.source').textContent = task.server + (task.path ? '  ·  ' + task.path : '');
    list.append(article);
    cards.set(task.id, article);
  }
  const status = article.querySelector('.status');
  const elapsed = article.querySelector('.elapsed');
  const metrics = article.querySelector('.metrics');
  const progress = article.querySelector('progress');
  const p = task.progress;
  const running = task.status === 'running';
  const quiet = running && now - task.activityAt >= 30000;
  article.dataset.status = task.status;
  setText(status, running ? task.phase : task.status === 'done' ? '已完成' : '失败');
  setText(elapsed, '已用 ' + duration((task.finishedAt || now) - task.startedAt));
  progress.hidden = !p || p.total <= 0;
  if (!progress.hidden) progress.value = Math.min(100, p.transferred / p.total * 100);
  let detail = '';
  if (running && p) {
    detail = bytes(p.transferred) + (p.total > 0 ? ' / ' + bytes(p.total) + '  ·  ' + progress.value.toFixed(1) + '%' : '');
    if (p.speed > 0 && !quiet) {
      detail += '  ·  ' + bytes(p.speed) + '/s';
      if (p.total > p.transferred) detail += '  ·  约剩 ' + duration((p.total - p.transferred) / p.speed * 1000);
    }
  }
  if (quiet) detail += (detail ? '  ·  ' : '') + duration(now - task.activityAt) + (task.kind === 'command' ? '无新输出' : p ? '无新数据' : '无阶段更新');
  else if (running && task.kind === 'command' && (task.stdout || task.stderr)) detail = '最近输出 · ' + duration(now - task.activityAt) + '前';
  metrics.classList.toggle('quiet', quiet);
  setText(metrics, detail);
  article.querySelector('details').hidden = !task.stdout && !task.stderr;
  showOutput(article.querySelector('.stdout'), task.stdout);
  showOutput(article.querySelector('.stderr'), task.stderr);
  const error = article.querySelector('.error');
  error.hidden = !task.error;
  setText(error, task.error || '');
}

async function poll() {
  try {
    const response = await fetch(location.pathname + '/state', { signal: AbortSignal.timeout(4000) });
    if (response.status === 404) {
      setText(summary, '此任务窗口已结束');
      return;
    }
    if (!response.ok) throw new Error('Missing state');
    const { tasks, closeAt } = await response.json();
    const now = Date.now();
    const running = tasks.filter((task) => task.status === 'running').length;
    const failed = tasks.filter((task) => task.status === 'error').length;
    const ids = new Set(tasks.map((task) => task.id));
    for (const [id, card] of cards) {
      if (!ids.has(id)) { card.remove(); cards.delete(id); }
    }
    for (const task of tasks) render(task, now);
    const counts = [running + ' 进行中', (tasks.length - running - failed) + ' 已完成'];
    if (failed) counts.push(failed + ' 失败');
    setText(summary, closeAt ? '任务已完成，即将关闭' : counts.join('  ·  '));
    if (closeAt && now >= closeAt) {
      window.close();
      setText(summary, '任务已完成，可关闭此窗口');
      return;
    }
  } catch {
    setText(summary, '正在重新连接');
  }
  setTimeout(poll, 600);
}
poll();
</script>
</body>
</html>`;
