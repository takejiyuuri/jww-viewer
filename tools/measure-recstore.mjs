// 計測の記録を残す試作（既定は切）の速さと大きさを測る（合否は付けない）。
// 件数 50・200・1000・5000 で、一覧の書き直し・図面の札・記録 1 件の保存・読み戻し・メモリ。図面の指紋の時間と余分なメモリ。
// CPU は 4 倍遅くして測る（この機械の値。iPhone の実機の値ではない）
import { chromium, devices } from 'playwright';
import { makeJww } from './jww-synth.mjs';

process.env.VITE_RECSTORE = 'on';
const { startServer } = await import('./serve.mjs');
const srv = await startServer({ port: 5381, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--js-flags=--expose-gc', '--enable-precise-memory-info'] });
const ctx = await browser.newContext({ ...devices['iPhone 14 Pro'] });
const page = await ctx.newPage();
await page.goto(srv.url, { waitUntil: 'load' });
await page.waitForFunction(() => window.__jww?.recPlus);
const bytes = makeJww({ scale: 50, entities: [{ line: [0, 0, 200, 0] }, { line: [200, 0, 200, 120] }, { line: [200, 120, 0, 120] }, { line: [0, 120, 0, 0] }] });
await page.setInputFiles('#file', { name: 'a.jww', mimeType: 'application/octet-stream', buffer: Buffer.from(bytes) });
await page.waitForFunction(() => window.__jww.recPlus.keptView !== '');
const cdp = await ctx.newCDPSession(page);
const rows = [];
for (const slow of [1, 4]) {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow });
  for (const n of [50, 200, 1000, 5000]) {
    rows.push(await page.evaluate(async ({ n, slow }) => {
      const a = window.__jww;
      const p = a.recPlus;
      const med = (list) => list.sort((x, y) => x - y)[list.length >> 1];
      const time = async (k, fn) => { const t = []; for (let i = 0; i < k; i++) { const s = performance.now(); await fn(); t.push(performance.now() - s); } return +med(t).toFixed(1); };
      const mk = (i) => ({ uid: `${slow}-${n}-${i}`, no: i + 1, mode: 'area', name: '外壁 南面', value: '24.000 m²', detail: '外周 20.000 m ／ 4 点', raw: 24e6, scale: 50, fixedScale: false, scaleText: '1/50', color: 'orange', height: 1000, time: Date.now(),
        points: [[0, 0], [80, 0], [80, 120], [0, 120]].map(([x, y]) => ({ x: x + (i % 40), y: y * ((i % 97) / 97), glayer: 0, kind: 'free', scale: 50 })) });
      a.records = []; gc(); const h0 = performance.memory.usedJSHeapSize;
      const list = Array.from({ length: n }, (_, i) => mk(i));
      a.records = list; a.nextRecordNo = n + 1; gc();
      const heap = performance.memory.usedJSHeapSize - h0;
      a.openSheet('records-panel');
      const render = await time(5, () => { p.render(); document.getElementById('rec-list').offsetHeight; });
      p.picked = new Set(list.map((r) => r.uid));
      const pick = await time(5, () => { p.render(); document.getElementById('rec-list').offsetHeight; });
      p.picked = null;
      a.openSheet(null);
      const badges = await time(9, () => a.recordBadges());
      const frame = await time(9, () => a.drawOverlay());
      a.showBadges = false;
      const frameNone = await time(9, () => a.drawOverlay());
      a.showBadges = true;
      const all = await time(1, async () => { p.changed(list.map((r) => r.uid)); await p.idle(); });
      const one = await time(5, async () => { p.changed([list[0].uid]); await p.idle(); });
      const load = await time(3, () => p.store.load(p.cur.id));
      return { slow, n, 'メモリKB': Math.round(heap / 1024), '一覧ms': render, '選ぶ1回ms': pick, '札の計算ms': badges, '図面の上の1こまms': frame, '札なしms': frameNone, '全件保存ms': all, '1件保存ms': one, '読み戻しms': load };
    }, { n, slow }));
    await page.evaluate(async () => { const p = window.__jww.recPlus; await p.store.remove(p.cur.id); });
  }
}
console.table(rows);
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
const ids = [];
for (const mb of [10, 50, 100, 200]) {
  ids.push(await page.evaluate(async (mb) => {
    const { drawingId } = await import('/src/records/identity.ts');
    const b = new ArrayBuffer(mb * 1048576);
    const v = new Uint32Array(b); for (let i = 0; i < v.length; i += 1024) v[i] = i;
    const t = performance.now(); await drawingId(b); const cut = performance.now() - t;
    const t2 = performance.now(); await crypto.subtle.digest('SHA-256', b); const whole = performance.now() - t2;
    let own = null;
    if (mb === 10) { const t3 = performance.now(); await drawingId(b, () => false, async (d) => (await import('/src/records/identity.ts')).sha256(d)); own = Math.round(performance.now() - t3); }
    return { 'MB': mb, '区切り(4MB)ms': Math.round(cut), '丸ごとms': Math.round(whole), '自前ms': own };
  }, mb));
}
console.table(ids);
await browser.close();
await srv.close();
process.exit(0);
