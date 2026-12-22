// 端末への仮保存ができないときに、図面を開く途中のメモリがどれだけ増えるかを測る（年末開発強化 作業6・I-006、調べるだけ）。
//   node tools/measure-nostore.mjs 状態[,状態…] 図面 [続けて開く図面 …]
// 状態：ok（ふだん）・write（初めから書けない）・mid（書いている途中で足りなくなる）・read（書けたが、あとで読めない）
// - ASK=1 なら、保存できていない前の図面を先に閉じる試作（askRelease）を入れて測る（聞かれたら「開く」を押す）
// - 図面を順番に開き、1 枚ごとに「開く途中の最大」と「開いた 2 秒後」を出す。状態ごとに新しいブラウザを使う
// - 実測：/proc の VmRSS を 50ms ごと（ページのプロセス。裏の作業場の分も入る）。PC の Chromium の値で、iPhone の値ではない。
//   保存の書き込みはブラウザ本体の側のプロセスなので「そのほか」に分けて出す
// - PC の Chromium は約 133MB を超える図面を端末に置けないので、ok と read では分けて置く（sabotage の中）
// - 数えた量：開いたあとに画面の側が持っている図面のデータと吸着の索引の、配列のバイト数を足したもの
import { chromium, devices } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './serve.mjs';

const [states, ...files] = process.argv.slice(2);
const port = Number(process.env.PORT ?? 5358);
if (!files.length) {
  console.error('使い方: node tools/measure-nostore.mjs ok,write,mid,read 図面 [続けて開く図面 …]');
  process.exit(1);
}

/** 保存を失敗させる（ページの始めに差し込む。図面の中身の置き場 recent-data だけ） */
function sabotage(state) {
  const full = () => new DOMException('空きが足りない（検査）', 'QuotaExceededError');
  const proto = IDBObjectStore.prototype;
  const put = proto.put, get = proto.get;
  proto.put = function (value, key) {
    if (this.name !== 'recent-data' || !(value instanceof ArrayBuffer)) return put.call(this, value, key);
    if (state === 'ok' || state === 'read') {
      // PC の Chromium は 1 件が約 133MB を超えると置けない（iPhone では 195MB も置けている）。
      // 「保存できた」ときの量を測るために、大きいものは 50MB ずつに分けて置く（書く量は同じ。中身は読み返さない）
      const step = 50e6;
      if (value.byteLength <= 120e6) return put.call(this, value, key);
      for (let i = 0; i * step < value.byteLength; i++) put.call(this, value.slice(i * step, (i + 1) * step), `${key}#${i}`);
      return put.call(this, new ArrayBuffer(8), key);
    }
    if (state === 'write') throw full();
    // 書き終えてから、しめくくり（commit）の前に取り消す
    const req = put.call(this, value, key), tx = this.transaction;
    req.addEventListener('success', () => { try { tx.abort(); } catch { /* もう終わっている */ } });
    return req;
  };
  // 読むと中身が無い（書いた印はある）
  if (state === 'read') proto.get = function (key) { return get.call(this, this.name === 'recent-data' ? '(無い鍵)' : key); };
}

function procMem(root) {
  const kids = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(Number(d));
    } catch { /* 消えた */ }
  }
  const out = { page: 0, gpu: 0, other: 0 };
  const walk = (p) => {
    for (const c of kids.get(p) ?? []) {
      try {
        const cmd = fs.readFileSync(`/proc/${c}/cmdline`, 'utf8');
        const rss = Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${c}/status`, 'utf8'))?.[1] ?? 0) * 1024;
        out[cmd.includes('--type=renderer') ? 'page' : cmd.includes('--type=gpu-process') ? 'gpu' : 'other'] += rss;
      } catch { /* 消えた */ }
      walk(c);
    }
  };
  walk(root);
  return out;
}
const MB = (b) => Math.round(b / 1e6);

const srv = await startServer({ port, host: false, quiet: true });
for (const state of states.split(',')) {
  const server = await chromium.launchServer({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const pid = server.process().pid;
  const browser = await chromium.connect(server.wsEndpoint());
  const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  await context.addInitScript(sabotage, state);
  if (process.env.ASK === '1') await context.addInitScript(() => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ askRelease: true })));
  const page = await context.newPage();
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const base = procMem(pid);
  for (const [i, f] of files.entries()) {
    const before = procMem(pid);
    const peak = { page: 0, gpu: 0, other: 0, sum: 0 };
    let done = false;
    const poll = (async () => {
      while (!done) {
        const m = procMem(pid);
        for (const k of ['page', 'gpu', 'other']) peak[k] = Math.max(peak[k], m[k]);
        peak.sum = Math.max(peak.sum, m.page + m.gpu);
        await new Promise((r) => setTimeout(r, 50));
      }
    })();
    const t0 = Date.now();
    await page.setInputFiles('#file', f);
    const name = path.basename(f);
    // 聞かれたら「開く」（聞かれなければ何もしない）
    let asked = false;
    const yes = process.env.ASK === '1' ? page.waitForSelector('#confirm-dialog:not(.hidden)', { timeout: 60000 }).then(async () => { asked = true; await page.waitForTimeout(500); await page.click('#btn-confirm-ok'); }).catch(() => {}) : null;
    void yes;
    await page.waitForFunction((n) => document.getElementById('title')?.textContent === n && !window.__jww.active, name, { timeout: 300000, polling: 100 });
    const ms = Date.now() - t0;
    await page.waitForTimeout(2000);
    done = true;
    await poll;
    const after = procMem(pid);
    const held = await page.evaluate(() => {
      const seen = new Set();
      let n = 0;
      const add = (v, depth) => {
        if (!v || typeof v !== 'object' || depth > 4) return;
        if (ArrayBuffer.isView(v)) { if (!seen.has(v.buffer)) { seen.add(v.buffer); n += v.buffer.byteLength; } return; }
        if (Array.isArray(v) || v.constructor === Object) for (const x of Object.values(v)) if (typeof x === 'object') add(x, depth + 1);
      };
      add({ ...window.__jww.scene, texts: null }, 0);
      return { scene: n, index: window.__jww.snapIndex?.bytes ?? 0, stored: window.__jww.recent.length, hint: document.getElementById('hint').textContent };
    });
    console.log(JSON.stringify({
      state, ...(process.env.ASK === '1' ? { asked } : {}), no: i + 1, file: name, fileMB: MB(fs.statSync(f).size), ms,
      peakPage: MB(peak.page - base.page), peakSum: MB(peak.sum - base.page - base.gpu), peakOther: MB(peak.other - base.other),
      startPage: MB(before.page - base.page), afterPage: MB(after.page - base.page), sceneMB: MB(held.scene), indexMB: MB(held.index), stored: held.stored, hint: held.hint.slice(0, 40),
    }));
  }
  await browser.close();
  await server.close();
}
await srv.close();
process.exit(0);
