// DSH 作业桥 - 本地中转服务（无依赖）
// 只在本机 127.0.0.1 监听，不对外暴露。
//   POST /hw      网页提交题目 JSON  -> 落盘 hw.json
//   GET  /cmd     网页拉取指令       <- 读 cmd.json
//   POST /result  网页回报执行结果    -> 落盘 result.json
//   GET  /*.user.js  便于 Tampermonkey 从 URL 安装

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.argv[2] || 8788);

const fileOf = (n) => path.join(ROOT, n);

function readJson(name, def) {
  try {
    return JSON.parse(fs.readFileSync(fileOf(name), 'utf8'));
  } catch {
    return def;
  }
}

function writeJson(name, obj) {
  fs.writeFileSync(fileOf(name), JSON.stringify(obj, null, 2), 'utf8');
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (req.method === 'GET' && p === '/health') {
    send(res, 200, { ok: true, ts: Date.now(), seq: readJson('cmd.json', { seq: 0 }).seq });
    return;
  }

  if (req.method === 'GET' && p === '/cmd') {
    send(res, 200, readJson('cmd.json', { seq: 0, answers: [] }));
    return;
  }

  if (req.method === 'POST') {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 8e6) req.destroy();
    });
    req.on('end', () => {
      let data = {};
      try {
        data = JSON.parse(body || '{}');
      } catch (e) {
        send(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      if (p === '/hw') {
        writeJson('hw.json', Object.assign({}, data, { receivedAt: Date.now() }));
        console.log('[hw] ' + (data.questions || []).length + ' questions from ' + (data.url || '?'));
      } else if (p === '/result') {
        writeJson('result.json', Object.assign({}, data, { receivedAt: Date.now() }));
        const rs = data.results || [];
        console.log('[result] seq=' + data.seq + ' ok=' + rs.filter((x) => x.ok).length + '/' + rs.length);
      }
      send(res, 200, { ok: true, seq: readJson('cmd.json', { seq: 0 }).seq });
    });
    return;
  }

  if (req.method === 'GET' && p.endsWith('.user.js')) {
    const name = path.basename(p);
    fs.readFile(path.join(ROOT, name), (e, d) => {
      if (e) {
        send(res, 404, { ok: false });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(d);
    });
    return;
  }

  send(res, 404, { ok: false, path: p });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('DSH 作业桥已启动: http://127.0.0.1:' + PORT);
  console.log('安装/更新脚本: http://127.0.0.1:' + PORT + '/bridge.user.js');
});
