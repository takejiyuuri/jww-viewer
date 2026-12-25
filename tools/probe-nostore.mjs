// 端末への仮保存ができないときの、画面のふるまいを確かめる（年末開発強化 作業6・I-006、調べるだけ。合否は付けない）。
//   node tools/probe-nostore.mjs
// 状態（ok・write・mid・read）ごとに、図面を開いたあとで「開けない図面」を選び、前の図面が残るかを見る。
// もう 1 つ、PC の Chromium で端末に置ける 1 件の大きさの限りを調べる
import { chromium, devices } from 'playwright';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const srv = await startServer({ port: Number(process.env.PORT ?? 5359), host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });

/** 図面の中身の置き場（recent-data）だけを失敗させる。read は「書けて、あると答えるのに、読むと無い」 */
function sabotage(state) {
  // この検査の図面は小さいので、前の図面を手放す大きさの境目を下げる（ふだんは 2 枚合わせて大きいときだけ）
  localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ releaseMinBytes: 0 }));
  if (state === 'ok') return;
  const proto = IDBObjectStore.prototype;
  const { put, get } = proto;
  if (state === 'read') {
    proto.get = function (key) { return get.call(this, this.name === 'recent-data' ? '(無い鍵)' : key); };
    return;
  }
  proto.put = function (value, key) {
    if (this.name !== 'recent-data') return put.call(this, value, key);
    if (state === 'write') throw new DOMException('空きが足りない（検査）', 'QuotaExceededError');
    const req = put.call(this, value, key), tx = this.transaction;
    req.addEventListener('success', () => { try { tx.abort(); } catch { /* もう終わっている */ } });
    return req;
  };
}

const lines = Array.from({ length: 3000 }, (_, i) => ({ line: [i % 60, Math.floor(i / 60), i % 60 + 0.8, Math.floor(i / 60) + 0.5] }));
const good = makeJww({ scale: 100, entities: lines });
const broken = Buffer.from(good.subarray(0, good.length >> 1));
for (const state of ['ok', 'write', 'mid', 'read']) {
  const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  await context.addInitScript(sabotage, state);
  const page = await context.newPage();
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.setInputFiles('#file', { name: 'A.jww', mimeType: 'application/octet-stream', buffer: Buffer.from(good) });
  await page.waitForFunction(() => document.getElementById('title')?.textContent === 'A.jww' && !window.__jww.active, null, { timeout: 15000 });
  await page.waitForTimeout(1000);
  const said = await page.evaluate(() => document.getElementById('hint').textContent);
  await page.setInputFiles('#file', { name: 'B.jww', mimeType: 'application/octet-stream', buffer: broken });
  await page.waitForTimeout(3000);
  const r = await page.evaluate(() => ({
    lines: window.__jww.scene?.entities.count ?? 0,
    startScreen: !document.getElementById('welcome').classList.contains('hidden'),
    text: [document.getElementById('hint').textContent, document.getElementById('welcome').innerText.slice(0, 200)],
    steps: JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').map((e) => e.s),
  }));
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  const again = await page.evaluate(() => window.__jww.scene?.entities.count ?? 0);
  console.log(`■ ${state}\n  1枚目を開いたときの知らせ：${said.replace(/\n/g, '／')}\n  開けない図面を選んだあと：前の図面 ${r.lines ? 'が残る' : 'は消える'}・最初の画面 ${r.startScreen ? 'に戻る' : 'は出ない'}\n  知らせ：${r.text[r.startScreen ? 1 : 0].replace(/\n+/g, '／').slice(0, 200)}\n  段階：${r.steps.slice(-22).join(' ')}\n  開き直したとき：前回の図面 ${again ? 'が出る' : 'は出ない'}`);
  await context.close();
}

const page = await browser.newPage();
await page.goto(srv.url, { waitUntil: 'networkidle' });
const limit = await page.evaluate(async () => {
  const db = await new Promise((ok, ng) => { const r = indexedDB.open('probe', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error); });
  const out = [];
  for (const mb of [100, 130, 133, 134, 136, 140, 150]) {
    out.push(`${mb}MB=${await new Promise((ok) => {
      try {
        const tx = db.transaction('s', 'readwrite');
        const q = tx.objectStore('s').put(new ArrayBuffer(mb * 1e6), 'k');
        q.onerror = () => ok(`× ${q.error?.name} ${q.error?.message.slice(0, 90)}`);
        tx.oncomplete = () => ok('○');
        tx.onabort = () => ok(`× ${tx.error?.name}`);
      } catch (e) { ok(`× ${e.name} ${e.message.slice(0, 120)}`); }
    })}`);
  }
  return out;
});
console.log('■ PC の Chromium で端末に置ける 1 件の大きさ\n  ' + limit.join('\n  '));
await browser.close();
await srv.close();
process.exit(0);
