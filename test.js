// Smoke test: node test.js
// relay (opaque payloads), 2-person rooms, late-joiner replay, proxy safety/limits, m3u8 rewrite, M3U parser
const { spawn } = require('child_process'), http = require('http'), fs = require('fs'), assert = require('assert');
const wait = ms => new Promise(r => setTimeout(r, ms));
const srv = (port, env = {}) => spawn('node', ['server.js'], { env: { ...process.env, PORT: port, ...env }, cwd: __dirname });
// open an event stream; resolves once the server has answered
const open = (port, id) => new Promise(ok => {
  const got = [];
  const req = http.get(`http://localhost:${port}/events?r=t&id=${id}`, res => {
    res.on('data', d => d.toString().split('\n').filter(l => l.startsWith('data:')).forEach(l => got.push(JSON.parse(l.slice(5)))));
    ok({ got, req, status: res.statusCode });
  });
});
const post = (id, m) => new Promise(r => http.request(`http://localhost:3999/send?r=t&id=${id}`, { method: 'POST' }, r).end(JSON.stringify(m))).then(r => r.statusCode);
const px = (port, u, room = 't') => fetch(`http://localhost:${port}/proxy?r=${room}&u=${encodeURIComponent(u)}`);
 
const up = http.createServer((q, s) => {
  if (q.url === '/a.m3u8') s.writeHead(200, { 'content-type': 'application/octet-stream' }).end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:4,\nseg.ts\n');
  else if (q.url === '/seg.ts') s.writeHead(200, { 'content-type': 'video/mp2t' }).end(Buffer.from([1, 2, 3, 4]));
  else if (q.url === '/big') s.writeHead(200).end(Buffer.alloc(5000));
  else if (q.url === '/list.m3u') s.writeHead(200).end('#EXTM3U\n#EXTINF:-1 group-title="News",CNN\nhttp://example.com/cnn.m3u8\n');
  else s.writeHead(404).end();
}).listen(3997);
const p3 = srv(3995, { RELAY_FILE: '/tmp/relay-test.json' }), p1 = srv(3999, { RELAY_FILE: '/nonexistent' }), p2 = srv(3996, { ALLOW_LOCAL: 1, PROXY_MB: 0.004 }); // p2 may reach localhost; its room cap is ~4 KB
 
(async () => {
  await wait(600);
  // relay: the server only sees { t, c } and never echoes to the sender
  const a = await open(3999, 'a'), b = await open(3999, 'b');
  await post('a', { t: 'load', c: 'L1' }); await post('a', { t: 'play', c: 'P1' }); await wait(100);
  assert(b.got.some(m => m.t === 'load' && m.c === 'L1') && b.got.some(m => m.t === 'play' && m.c === 'P1'), 'relay');
  assert(!a.got.some(m => m.t === 'play'), 'no echo to sender');
  await post('a', { t: 'subs', c: 'S1' }); await post('a', { t: 'queue', c: 'Q1' }); await post('a', { t: 'pl', c: 'PL1' }); await post('a', { t: 'wait', c: 'W1' }); await post('a', { t: 'turn', c: 'T1' }); await wait(100);
  assert(['subs', 'queue', 'pl', 'wait', 'turn'].every(t => b.got.some(m => m.t === t)), 'all types relayed');
  assert.equal(await post('a', { t: 'evil', c: 'x' }), 400, 'unknown type refused');
  assert.equal(await post('a', { t: 'chat', c: 5 }), 400, 'non-string payload refused');
 
  // two people per room
  assert.equal((await open(3999, 'c')).status, 403, 'third person refused');
  b.req.destroy(); await wait(150);
  const c = await open(3999, 'c'); assert.equal(c.status, 200, 'seat freed when someone leaves'); await wait(100);
  assert(['pl', 'queue', 'subs', 'load'].every(t => c.got.some(m => m.t === t)), 'late joiner replay');
  assert(c.got.some(m => m.t === 'play' && m.c === 'P1' && m.age >= 0), 'late joiner gets state + age');
 
  // default relay: live room only, served from the file, 404 when there is none
  fs.writeFileSync('/tmp/relay-test.json', '[{"urls":"turn:x:1"}]');
  const rl = (port, room) => fetch(`http://localhost:${port}/relay?r=${room}`);
  assert.equal((await rl(3996, 'nope')).status, 403, 'relay needs a live room');
  assert.equal((await rl(3999, 't')).status, 404, 'no relay file, no relay');
  await open(3995, 'z'); assert.deepEqual(await (await rl(3995, 't')).json(), [{ urls: 'turn:x:1' }], 'relay served');

  // proxy
  await open(3996, 'x');
  assert.equal((await px(3999, 'http://localhost:3997/seg.ts')).status, 502, 'private addresses blocked');
  assert.equal((await px(3996, 'http://localhost:3997/seg.ts', 'nope')).status, 403, 'needs a live room');
  const m3 = await (await px(3996, 'http://localhost:3997/a.m3u8')).text();
  assert(m3.includes(encodeURIComponent('http://localhost:3997/seg.ts')) && m3.includes(encodeURIComponent('http://localhost:3997/key.bin')), 'manifest rewritten');
  assert.deepEqual([...Buffer.from(await (await px(3996, 'http://localhost:3997/seg.ts')).arrayBuffer())], [1, 2, 3, 4], 'segment passthrough');
  assert((await (await px(3996, 'http://localhost:3997/list.m3u')).text()).includes('http://example.com/cnn.m3u8'), 'channel list untouched');
  assert.equal((await (await px(3996, 'http://localhost:3997/big')).arrayBuffer()).byteLength, 5000, 'big file served');
  assert.equal((await px(3996, 'http://localhost:3997/seg.ts')).status, 429, 'room data cap enforced');
 
  // M3U parser, pulled straight out of index.html
  const parseM3u = new Function(fs.readFileSync(__dirname + '/index.html', 'utf8').match(/\/\/ M3U-START([\s\S]*?)\/\/ M3U-END/)[1] + ';return parseM3u')();
  const L = parseM3u('#EXTM3U\n#EXTINF:-1 tvg-name="A, B" group-title="News, UK",BBC, One\nhttp://x/1.m3u8\n#EXTVLCOPT:foo\n#EXTINF:-1,Plain\nhttps://x/2\njunk\n#EXTINF:-1,Bad\nrtmp://x/3\n');
  assert.deepEqual(L.map(c => [c.name, c.group, c.url]), [['BBC, One', 'News, UK', 'http://x/1.m3u8'], ['Plain', '', 'https://x/2']], 'm3u parser');
  console.log('ok');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { p1.kill(); p2.kill(); p3.kill(); up.close(); process.exit(process.exitCode); });
