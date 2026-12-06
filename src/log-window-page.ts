export const LOG_WINDOW_PAGE = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>实时日志</title>
<style>
  :root {
    color-scheme: dark;
    --surface: #171f27;
    --console: #10171e;
    --line: #303c47;
    --ink: #e4edf2;
    --muted: #a2b1bf;
    --accent: #78e2cc;
    --warn: #ffc58c;
    --mono: "Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace;
    --ui: "Bahnschrift", "Microsoft YaHei UI", "PingFang SC", sans-serif;
    --columns: 7ch 9ch minmax(0, 1fr);
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body { height: 100%; margin: 0; }
  body {
    display: flex; flex-direction: column; color: var(--ink); font: 14px var(--ui);
    background: #1c252e;
  }
  button, input { font: inherit; color: inherit; }
  button {
    display: inline-flex; align-items: center; justify-content: center; gap: 7px;
    min-height: 34px; padding: 0 10px; border: 1px solid var(--line); border-radius: 6px;
    background: var(--surface); white-space: nowrap; cursor: pointer;
  }
  button:hover:not(:disabled) { background: #293842; }
  button:disabled { opacity: .48; cursor: default; }
  button[aria-pressed="true"] { background: #223d3d; border-color: #45635f; color: var(--accent); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .glyph { width: 16px; height: 16px; flex: none; }
  .masthead {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 16px;
    padding: 22px 26px 18px;
    background: radial-gradient(ellipse at left top, #233940, transparent 62%), #1c252e;
  }
  .identity { flex: 1; min-width: 0; }
  .context { display: flex; align-items: center; gap: 9px; min-width: 0; color: var(--muted); }
  .context .glyph { color: var(--accent); }
  .product { flex: none; font-size: 12px; font-weight: 650; letter-spacing: .08em; }
  .host { font: 12px var(--mono); padding-left: 10px; border-left: 1px solid #4e6069; }
  .host, h1, .source { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  h1 { margin: 9px 0 4px; font: 600 clamp(21px, 3.5vw, 32px)/1.2 var(--mono); letter-spacing: -.035em; }
  .source { margin: 0; color: var(--muted); font: 12px/1.5 var(--mono); }
  .session { display: flex; align-items: center; gap: 10px; flex: none; }
  .state { color: var(--muted); display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; font-size: 12px; }
  .state::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .state[data-state="live"] { color: var(--accent); }
  .state[data-state="live"]::before { box-shadow: 0 0 0 3px #335858; }
  .state[data-state="error"], .state[data-state="retry"] { color: var(--warn); }
  #stop { color: #ffc0b8; }
  #notice { margin: 0 20px 10px; padding: 8px 12px; color: var(--warn); background: #352a24; border-radius: 6px; overflow-wrap: anywhere; }
  .workspace {
    position: relative; display: flex; flex: 1; min-height: 0; flex-direction: column;
    margin: 0 18px 16px; border: 1px solid var(--line); border-radius: 10px;
    background: var(--surface); box-shadow: 0 8px 24px #080d142e;
  }
  .toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px; border-bottom: 1px solid var(--line); }
  .search {
    display: flex; flex: 1 1 170px; min-width: 0; align-items: center; gap: 8px;
    min-height: 34px; padding-left: 10px; color: var(--muted); background: var(--console);
    border: 1px solid var(--line); border-radius: 6px;
  }
  .search:focus-within { border-color: var(--accent); }
  #query { flex: 1; min-width: 0; border: 0; background: transparent; color: var(--ink); outline: none; padding: 6px 0; }
  #query::placeholder { color: var(--muted); }
  #clear { min-height: 26px; margin-right: 3px; padding: 0 5px; border: 0; background: transparent; }
  kbd { margin-right: 8px; padding: 1px 5px; border: 1px solid var(--line); border-radius: 4px; font: 11px var(--mono); }
  .channels { display: flex; padding: 2px; border: 1px solid var(--line); background: var(--console); border-radius: 6px; }
  .channels button { min-height: 28px; border: 0; padding: 0 9px; font: 12px var(--mono); color: var(--muted); border-radius: 4px; background: transparent; }
  .channels button[aria-pressed="true"] { background: #29403f; color: var(--accent); }
  .channels button[data-channel="stderr"][aria-pressed="true"] { background: #3c3027; color: var(--warn); }
  .actions { display: flex; gap: 6px; margin-left: auto; }
  .actions button { font-size: 12px; }
  #viewport { flex: 1; min-height: 0; position: relative; overflow: auto; background: var(--console); scrollbar-color: #495c6b var(--console); }
  #viewport:focus-visible { outline-offset: -2px; }
  .grid-row {
    display: grid; grid-template-columns: var(--columns); column-gap: 1ch;
    font: 13px/1.6 var(--mono); padding: 4px 13px;
  }
  .column-head {
    position: sticky; top: 0; z-index: 1; user-select: none; padding-top: 7px; padding-bottom: 7px;
    color: var(--muted); background: #1b2731; border-bottom: 1px solid var(--line);
  }
  .column-head span { font-size: .88em; }
  .row { min-height: 30px; }
  .row:nth-child(even) { background: #151e26; }
  .row:hover { background: #1e303a; }
  .row.stderr { background: #2a2220; box-shadow: inset 2px 0 #c68a59; }
  .row.stderr:hover { background: #362c28; }
  .row-id, .row-channel { user-select: none; }
  .row-id, .column-head span:first-child { text-align: right; padding-right: .75ch; color: var(--muted); }
  .row-channel { color: #b4bec7; }
  .stderr .row-channel, .stderr .row-text { color: var(--warn); }
  .row-text { white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }
  .unwrapped #rows { width: max-content; min-width: 100%; --columns: 7ch 9ch 1fr; }
  .unwrapped .row-text { white-space: pre; }
  mark { color: #192420; background: #a0e6ba; border-radius: 2px; }
  #empty { text-align: center; padding: 50px 14px 28px; color: var(--muted); }
  #empty .glyph { color: var(--accent); display: block; margin: 0 auto 12px; width: 26px; height: 26px; }
  #empty strong { display: block; color: var(--ink); margin-bottom: 6px; font-size: 15px; }
  #footer {
    display: flex; flex-wrap: wrap; gap: 6px 16px; align-items: center; padding: 8px 10px 8px 14px;
    border-top: 1px solid var(--line); color: var(--muted); font-size: 12px;
  }
  #counts { font: 12px var(--mono); }
  #feedback { color: var(--accent); }
  #follow { margin-left: auto; font-size: 12px; min-height: 30px; }
  @media (max-width: 620px) {
    :root { --columns: 5ch 7ch minmax(0, 1fr); }
    .masthead { padding: 14px 12px 12px; gap: 8px; }
    .session { gap: 6px; }
    .workspace { margin: 0 8px 8px; }
    .search { flex-basis: 100%; }
    .actions { margin-left: 0; }
    .toolbar { padding: 8px; }
    .grid-row { font-size: 12px; padding-left: 5px; padding-right: 8px; }
    .unwrapped #rows { --columns: 5ch 7ch 1fr; }
  }
</style>
</head>
<body>
<header class="masthead">
  <div class="identity">
    <div class="context">
      <svg class="glyph" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="2"/><path d="m6.5 9 3 3-3 3m6 0h5"/></svg>
      <span class="product">实时日志</span>
      <span class="host" id="host"></span>
    </div>
    <h1 id="title"></h1>
    <p class="source" id="source"></p>
  </div>
  <div class="session">
    <span class="state" id="status" role="status">连接中</span>
    <button type="button" id="stop" disabled><svg class="glyph" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>停止</button>
  </div>
</header>
<p id="notice" role="alert" hidden></p>
<main class="workspace" aria-label="日志查看器">
  <div class="toolbar">
    <div class="search">
      <svg class="glyph" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 4 4"/></svg>
      <input id="query" type="text" aria-label="筛选日志" placeholder="筛选日志内容" autocomplete="off" spellcheck="false">
      <kbd id="shortcut" aria-hidden="true">/</kbd>
      <button type="button" id="clear" aria-label="清除筛选" title="清除筛选" hidden><svg class="glyph" aria-hidden="true" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="m7 7 10 10M17 7 7 17"/></svg></button>
    </div>
    <div class="channels" role="group" aria-label="输出流">
      <button type="button" data-channel="all" aria-pressed="true">全部</button>
      <button type="button" data-channel="stdout" aria-pressed="false" title="标准输出">stdout</button>
      <button type="button" data-channel="stderr" aria-pressed="false" title="标准错误">stderr</button>
    </div>
    <div class="actions">
      <button type="button" id="wrap" aria-pressed="true" title="切换长行自动换行">换行</button>
      <button type="button" id="copy" disabled title="复制当前筛选结果">复制</button>
      <button type="button" id="download" disabled title="下载当前筛选结果"><svg class="glyph" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v11m-4-4 4 4 4-4M5 15v5h14v-5"/></svg>下载</button>
    </div>
  </div>
  <section id="viewport" tabindex="0" aria-label="日志内容">
    <div class="grid-row column-head" aria-hidden="true"><span>行号</span><span>输出流</span><span>日志内容</span></div>
    <div id="rows"></div>
    <div id="empty">
      <svg class="glyph" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h5l3-7 4 14 3-7h5"/></svg>
      <strong id="empty-title">等待日志</strong>
      <span id="empty-detail">连接后，输出会显示在这里。</span>
    </div>
  </section>
  <footer id="footer">
    <span id="counts">0 行</span>
    <span id="retention" hidden></span>
    <span id="feedback" role="status"></span>
    <button type="button" id="follow" aria-pressed="true" title="点击暂停或回到最新日志"><svg class="glyph" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v12m-4-4 4 4 4-4M5 20h14"/></svg><span id="follow-label">跟随最新</span></button>
  </footer>
</main>
<script type="application/json" id="boot">__BOOT__</script>
<script>
const boot = JSON.parse(document.getElementById('boot').textContent);
const byId = (id) => document.getElementById(id);
const viewport = byId('viewport');
const rows = byId('rows');
const query = byId('query');
const follow = byId('follow');
const stop = byId('stop');
const copy = byId('copy');
const download = byId('download');
const status = byId('status');
const notice = byId('notice');
const channels = [...document.querySelectorAll('[data-channel]')];
const base = location.pathname;
const number = new Intl.NumberFormat('zh-CN');
const lines = [];
let incoming = [];
let frame = 0;
let channel = 'all';
let search = null;
let visible = 0;
let lastSeen = 0;
let following = true;
let unread = 0;
let feedbackTimer = 0;
let streamState = 'connecting';
let stopping = false;
let previousScroll = 0;

document.title = boot.title + ' · 实时日志';
for (const [id, text] of [['title', boot.title], ['source', boot.source], ['host', boot.serverId]]) {
  byId(id).textContent = text;
  byId(id).title = text;
}

function matches(line) {
  return (channel === 'all' || line.which === channel) && (!search || line.text.search(search) !== -1);
}

function appendRow(line, target) {
  const row = document.createElement('div');
  row.className = 'grid-row row ' + line.which;
  row.dataset.line = line.n;
  const id = document.createElement('span');
  id.className = 'row-id';
  id.textContent = line.n;
  const stream = document.createElement('span');
  stream.className = 'row-channel';
  stream.textContent = line.which;
  const text = document.createElement('span');
  text.className = 'row-text';
  if (search) {
    let start = 0;
    for (const match of line.text.matchAll(search)) {
      const highlight = document.createElement('mark');
      highlight.textContent = match[0];
      text.append(line.text.slice(start, match.index), highlight);
      start = match.index + match[0].length;
    }
    text.append(line.text.slice(start));
  } else {
    text.textContent = line.text;
  }
  row.append(id, stream, text);
  target.append(row);
}

function updateView() {
  byId('counts').textContent = search || channel !== 'all'
    ? '显示 ' + number.format(visible) + ' / ' + number.format(lines.length) + ' 行'
    : number.format(lines.length) + ' 行';
  const retention = byId('retention');
  retention.hidden = !lines.length || lines[0].n === 1;
  retention.textContent = '仅保留最近 ' + number.format(boot.maxLines) + ' 行';
  byId('empty').hidden = visible !== 0;
  if (visible === 0) {
    const ended = streamState === 'closed' || streamState === 'error';
    byId('empty-title').textContent = lines.length ? '没有匹配的日志' : ended ? '没有日志输出' : '等待日志';
    byId('empty-detail').textContent = lines.length ? '试试其他关键词或输出流。' : ended ? '' : '收到输出后，会显示在这里。';
  }
  copy.disabled = download.disabled = visible === 0;
  updateFollow();
}

function jump() {
  viewport.scrollTop = viewport.scrollHeight;
  previousScroll = viewport.scrollTop;
}

function updateFollow() {
  follow.setAttribute('aria-pressed', String(following));
  byId('follow-label').textContent = following ? '跟随最新' : unread ? '跳到最新 · +' + number.format(unread) : '跟随已暂停';
}

function setFollowing(active) {
  following = active;
  unread = 0;
  if (following) jump();
  updateFollow();
}

function flush() {
  frame = 0;
  if (!incoming.length) return;
  const batch = incoming;
  incoming = [];
  lines.push(...batch);
  if (lines.length > boot.maxLines) lines.splice(0, lines.length - boot.maxLines);
  while (rows.firstChild && Number(rows.firstChild.dataset.line) < lines[0].n) {
    rows.firstChild.remove();
    visible--;
  }
  const fragment = document.createDocumentFragment();
  for (const line of batch) {
    if (line.n < lines[0].n || !matches(line)) continue;
    appendRow(line, fragment);
    visible++;
    if (!following) unread++;
  }
  rows.append(fragment);
  updateView();
  if (following) jump();
}

function refilter() {
  const term = query.value.trim();
  search = term ? new RegExp(term.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'), 'giu') : null;
  byId('clear').hidden = !query.value;
  byId('shortcut').hidden = Boolean(query.value);
  const fragment = document.createDocumentFragment();
  visible = 0;
  for (const line of lines) {
    if (matches(line)) {
      appendRow(line, fragment);
      visible++;
    }
  }
  rows.replaceChildren(fragment);
  unread = 0;
  viewport.scrollTop = 0;
  updateView();
  if (following) jump();
}

function setNotice(message) {
  notice.hidden = !message;
  notice.textContent = message;
}

function applyStatus(data) {
  streamState = data.status;
  status.dataset.state = streamState;
  status.textContent = { live: '接收中', closed: '已结束', error: '连接异常' }[streamState];
  stop.disabled = stopping || streamState !== 'live';
  setNotice(data.error || (data.exit_code ? '远程进程退出，退出码 ' + data.exit_code : ''));
  updateView();
  if (data.dismiss) window.close();
}

function announce(message) {
  byId('feedback').textContent = message;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { byId('feedback').textContent = ''; }, 3200);
}

function filteredText() {
  return lines.filter(matches).map((line) => line.text).join('\n') + '\n';
}

query.addEventListener('input', refilter);
byId('clear').addEventListener('click', () => {
  query.value = '';
  query.focus();
  refilter();
});
for (const button of channels) {
  button.addEventListener('click', () => {
    channel = button.dataset.channel;
    for (const item of channels) item.setAttribute('aria-pressed', String(item === button));
    refilter();
  });
}
byId('wrap').addEventListener('click', (event) => {
  const unwrapped = viewport.classList.toggle('unwrapped');
  event.currentTarget.setAttribute('aria-pressed', String(!unwrapped));
  if (following) jump();
});
follow.addEventListener('click', () => setFollowing(!following));
new ResizeObserver(() => {
  if (following) jump();
}).observe(viewport);
viewport.addEventListener('scroll', () => {
  const top = viewport.scrollTop;
  if (following && top < previousScroll && top + viewport.clientHeight < viewport.scrollHeight - 4) setFollowing(false);
  previousScroll = top;
});
document.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
  if (event.target === query && event.key === 'Escape') {
    query.value = '';
    refilter();
    return;
  }
  if (event.target.closest('input, button, [contenteditable]')) return;
  if (event.key === '/' || event.key === 'End') {
    event.preventDefault();
    if (event.key === '/') query.focus();
    else setFollowing(true);
  }
});
copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(filteredText());
    announce('已复制当前筛选结果');
  } catch {
    announce('复制失败，可下载日志文件');
  }
});
download.addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([filteredText()], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = (boot.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80).trim() || 'ssh') + '-logs.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  announce('已下载当前筛选结果');
});
stop.addEventListener('click', async () => {
  stopping = stop.disabled = true;
  try {
    const response = await fetch(base + '/stop', { method: 'POST' });
    if (!response.ok) throw new Error('stop failed');
    applyStatus(await response.json());
  } catch {
    setNotice('停止请求失败，请重试。');
  } finally {
    stopping = false;
    stop.disabled = streamState !== 'live';
  }
});

const events = new EventSource(base + '/stream');
events.addEventListener('line', (event) => {
  const line = JSON.parse(event.data);
  if (line.n <= lastSeen) return;
  lastSeen = line.n;
  incoming.push(line);
  if (incoming.length >= boot.maxLines * 2) incoming = incoming.slice(-boot.maxLines);
  if (!frame) frame = requestAnimationFrame(flush);
});
events.addEventListener('status', (event) => applyStatus(JSON.parse(event.data)));
events.onerror = () => {
  if (streamState === 'closed' || streamState === 'error') return;
  status.dataset.state = 'retry';
  status.textContent = events.readyState === EventSource.CLOSED ? '连接已断开' : '重新连接中';
};
</script>
</body>
</html>`;
