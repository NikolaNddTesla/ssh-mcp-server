import { openLogWindow } from '../dist/log-window.js';

const requests = [
  'INFO  GET  /healthz              200  1ms    upstream=local',
  'INFO  GET  /api/v1/projects      200  34ms   upstream=projects',
  'INFO  GET  /api/v1/projects/42   304  8ms    upstream=projects',
  'WARN  upstream timeout          504  3000ms upstream=metrics retry=1/2',
  'INFO  GET  /api/v1/metrics       200  42ms   upstream=metrics retry=1',
  'INFO  POST /api/v1/events        202  12ms   upstream=events',
  'INFO  GET  /api/v1/status        200  6ms    upstream=local',
  'ERROR connection refused        502  18ms   upstream=reports target=10.20.0.8:8080',
  'INFO  GET  /api/v1/reports       200  53ms   upstream=reports fallback=cache',
  'INFO  GET  /api/v1/metrics       200  39ms   upstream=metrics',
  'INFO  POST /api/v1/events        202  10ms   upstream=events',
  'INFO  GET  /healthz              200  1ms    upstream=local',
];

const preview = await openLogWindow({
  serverId: 'demo@edge-02',
  title: 'gateway.log',
  source: '/var/log/gateway/gateway.log',
  launch: !process.argv.includes('--no-launch'),
  async onStart(feed) {
    let count = 0;
    function emit(now) {
      const message = requests[count % requests.length];
      const timestamp = new Date(now).toISOString();
      const request = (0x4ae120 + count++).toString(16);
      const stream = message.startsWith('INFO') ? 'stdout' : 'stderr';
      feed.ingest(timestamp + '  ' + message + '  #' + request + '\n', stream);
    }

    for (let i = 36; i > 0; i--) emit(Date.now() - i * 1500);
    const timer = setInterval(() => emit(Date.now()), 1500);
    return { stop: () => clearInterval(timer) };
  },
});

console.log('Log window preview with sample output: ' + preview.url);
console.log('Press Ctrl+C to exit.');
