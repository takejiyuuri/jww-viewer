// 色選択モードの強調（1.6.0、D-206 2-5・D-207・追補1 2 章）を確かめる。
//   1. 強調して → 閉じる／別の色／隠して全部表示／反転を 2 回 のあとに描いた正確な絵が、強調したことのない絵と 1 画素も違わない
//   2. 強調しているあいだも、見える色（吸着・属性・累進の列の判定）は変わらない
//   3. 速さ：色を選んで強調が出るまで・閉じて戻るまでの描き直しの時間（平均・p95・最大）を、今の色の切り替え（1 色を隠す）と比べる
// 引数：図面（いくつでも。省くと見本の図面）。PC（swiftshader）での時間なので iPhone の速さではない（比べの目安）。
// node tools/e2e-emphasis.mjs [図面 ...]
import { chromium, devices } from 'playwright';
import path from 'node:path';
import { startServer, projectRoot as root } from './serve.mjs';

const srv = await startServer({ port: 5354, host: false, quiet: true });
const files = process.argv.slice(2);
if (files.length === 0) files.push(path.join(root, 'public', 'ruishin-sample.jww'));

const browser = await chromium.launch({
  ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const results = [];
const check = (name, ok, info) => { results.push({ name, ok, ...(info ? { info } : {}) }); if (!ok) console.log('NG', name, JSON.stringify(info ?? {})); };
const times = [];

for (const file of files) {
  const name = path.basename(file).replace(/\.jww$/, '');
  const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.setInputFiles('#file', file);
  await page.waitForFunction(() => window.__jww?.scene?.entities?.count > 0, null, { timeout: 300000 });
  await page.waitForTimeout(1500);
  await page.click('#btn-display');
  await page.waitForTimeout(500);

  const r = await page.evaluate(async () => {
    const a = window.__jww;
    const s = a.scene;
    const gl = a.renderer.gl;
    const W = a.renderer.canvas.width, H = a.renderer.canvas.height;
    const view = { ...a.view };
    /** その場で正確な絵を描いて画素を読む（読む前に強調の色の表を合わせる＝こまの描き方と同じ） */
    const shot = () => {
      Object.assign(a.view, view);
      a.syncEmphasis();
      a.renderer.draw(a.view, a.dpr);
      const px = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    const diff = (p, q) => { let n = 0; for (let i = 0; i < p.length; i += 4) if (p[i] !== q[i] || p[i + 1] !== q[i + 1] || p[i + 2] !== q[i + 2]) n++; return n; };
    /** 描き直し 1 回の時間（GPU を待つ） */
    const timed = (fn) => {
      const t0 = performance.now();
      fn();
      a.syncEmphasis();
      a.renderer.draw(a.view, a.dpr);
      gl.finish();
      return performance.now() - t0;
    };
    // 線の多い色から順に、その色の図形を 1 つずつ
    const tally = new Map();
    for (let i = 0; i < s.entities.count; i++) { const g = s.colorGroup[s.entities.color[i]]; if (!tally.has(g)) tally.set(g, { n: 0, e: i }); tally.get(g).n++; }
    const picks = [...tally.entries()].sort((x, y) => y[1].n - x[1].n).map(([g, v]) => ({ g, e: v.e }));
    const visible0 = a.colorVisible.join('');
    const base = shot();
    const out = { groups: picks.length, entities: s.entities.count, diffs: {}, visibleSame: true, snapSame: true, t: { pick: [], close: [], hide: [] } };
    // 吸着の候補（強調の前後で同じか）
    const probes = Array.from({ length: 30 }, (_, k) => { const j = Math.floor((k / 30) * (s.linePos.length / 4)) * 4; return [s.linePos[j], s.linePos[j + 1]]; });
    const snaps = () => probes.map(([x, y]) => { const q = a.snapIndex.query(x, y, 3); return `${q.kind}:${q.x?.toFixed?.(4)}:${q.y?.toFixed?.(4)}`; }).join('|');
    const snap0 = snaps();
    // 1a 強調 → 閉じる
    a.setColorPick(picks[0].e);
    shot();
    if (a.colorVisible.join('') !== visible0) out.visibleSame = false;
    if (snaps() !== snap0) out.snapSame = false;
    a.setColorPick(-1);
    out.diffs['強調→選びを消す'] = diff(shot(), base);
    // 1b 強調 → 別の色 → 消す
    if (picks.length > 1) {
      a.setColorPick(picks[0].e); shot();
      a.setColorPick(picks[1].e); shot();
      a.setColorPick(-1);
      out.diffs['強調→別の色→消す'] = diff(shot(), base);
    }
    // 1c 強調 → 隠す → すべて表示 → 消す
    a.setColorPick(picks[0].e); shot();
    a.changeColors(() => a.hiddenGroups.add(picks[0].g)); shot();
    a.changeColors(() => a.hiddenGroups.clear());
    a.setColorPick(-1);
    out.diffs['強調→隠す→すべて表示→消す'] = diff(shot(), base);
    // 1d 強調 → 反転 2 回 → 消す
    a.setColorPick(picks[0].e); shot();
    const inv = () => a.changeColors(() => { const next = new Set(); s.groups.forEach((_, i) => { if (!a.hiddenGroups.has(i)) next.add(i); }); a.hiddenGroups = next; });
    inv(); shot(); inv(); shot();
    a.setColorPick(-1);
    out.diffs['強調→反転2回→消す'] = diff(shot(), base);
    // 3. 時間（色を選ぶ・選びを消す・今の色の切り替え〈1 色を隠して戻す〉）
    for (let k = 0; k < 12; k++) {
      const p = picks[k % picks.length];
      out.t.pick.push(timed(() => a.setColorPick(p.e)));
      out.t.close.push(timed(() => a.setColorPick(-1)));
      out.t.hide.push(timed(() => { a.hiddenGroups.add(p.g); a.applyDisplay(false); }));
      a.hiddenGroups.delete(p.g); a.applyDisplay(false); a.syncEmphasis(); a.renderer.draw(a.view, a.dpr); gl.finish();
    }
    return out;
  });
  for (const [k, v] of Object.entries(r.diffs)) check(`${name}：${k}の絵が、強調したことのない絵と同じ`, v === 0, { 違う画素: v });
  check(`${name}：強調しているあいだも、見える色と吸着の候補は変わらない`, r.visibleSame && r.snapSame, { visible: r.visibleSame, snap: r.snapSame });
  const stat = (xs) => { const v = xs.slice().sort((p, q) => p - q); return { 平均: +(v.reduce((p, q) => p + q, 0) / v.length).toFixed(1), p95: +v[Math.min(v.length - 1, Math.floor(v.length * 0.95))].toFixed(1), 最大: +v[v.length - 1].toFixed(1) }; };
  times.push({ 図面: name, 図形: r.entities, 色: r.groups, 色を選ぶ: stat(r.t.pick), 選びを消す: stat(r.t.close), 参考_1色を隠す: stat(r.t.hide) });
  check(`${name}：画面のエラーなし`, errors.length === 0, { errors: errors.slice(0, 3) });
  await context.close();
}

console.log('\n描き直しの時間（ms、PC の swiftshader）');
for (const t of times) console.log(JSON.stringify(t));
const ng = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'OK' : 'NG'} ${r.name}`);
console.log(`\n${results.length - ng.length}/${results.length} OK`);
await browser.close();
await srv.close?.();
process.exit(ng.length ? 1 : 0);
