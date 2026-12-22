// 累進の起点の覚え方（I-123・I-121、1.5.3）を画面で確かめる。
// I-123：レイヤ・色の表示を切り替えて列を作り直すと、同じ寸法線の上の別の列の起点を取り違えていた（動かさなくても起きた）。
// I-121：隠れている列の起点は、戻る・進むで戻らなかった。
// 見本の図面を作って開き、起点を動かす・レイヤや色を隠す・戻る・進む・全列を戻すを順に行い、そのたびに次を確かめる。
//   1. 各列の起点（列は寸法 1 本ずつの両端で見分け、期待する起点を検査の中で決めておく）
//   2. 画面に書かれた累進の値（寸法値の文字から検査の中で足し上げた値と、すべて一致するか）
//   3. 要所では、同じ表示・同じ起点を新しい画面で作り直したものと、画面の絵（矢印・起点の丸・伸ばした寸法線も含む）が同じか
// 最後に、表示の切り替え・起点の操作・戻る・進むをでたらめな順に繰り返し、決まり（表示を元に戻せば起点も元どおり、
// 戻るを全部押せば最初の端、戻ってから同じ数だけ進めば元どおり）が崩れないかを見る。
// 引数：出力先のフォルダ（違ったときの画像）。node tools/e2e-ruishin-origin.mjs [出力先]
import { chromium, devices } from 'playwright';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const srv = await startServer({ port: 5350, host: false, quiet: true });
const outDir = process.argv[2] ?? '.';

// ---------- 見本の図面（縮尺 1/100。グループ 1 だけ 1/50） ----------
const S = 100;
const p = (mm) => mm / S;
const ents = [];
const dims = []; // 検査の中で使う、寸法 1 本ずつ（実寸 mm、どのレイヤ・色か、寸法値）
const dim = (y, a, b, value, layer = [0, 0], color = 1, scale = S) => {
  ents.push({ dim: [a / scale, y / scale, b / scale, y / scale], value, layer, color, ext: 300 / scale });
  dims.push({ y: y / scale, a: a / scale, b: b / scale, value: Number(value), layer: layer[0] * 16 + layer[1], color, group: layer[0] });
};
// 線 1（y = -1000）：列 A（2000-3000 だけレイヤ 0-1）、列 B、列 C（レイヤ 0-5）。同じ寸法線の上に 3 列
for (const [a, b] of [[0, 1000], [1000, 2000], [2000, 3000], [3000, 4000], [4000, 5000]]) dim(-1000, a, b, String(b - a), a === 2000 ? [0, 1] : [0, 0]);
for (const [a, b] of [[8000, 9000], [9000, 10000]]) dim(-1000, a, b, String(b - a));
for (const [a, b] of [[13000, 14000], [14000, 15000], [15000, 16000]]) dim(-1000, a, b, String(b - a), [0, 5]);
// 線 2（y = -3000）：同じ位置にレイヤ 0-3 と 0-4 の寸法が重なる（寸法値も違う）。さらに同じ位置に縮尺 1/50 のグループ 1 の寸法
for (const [a, b] of [[0, 1000], [1000, 2000], [2000, 3000]]) dim(-3000, a, b, '1000', [0, 3]);
[['1000', 0, 1000], ['1050', 1000, 2000], ['950', 2000, 3000]].forEach(([v, a, b]) => dim(-3000, a, b, v, [0, 4]));
for (const [a, b] of [[0, 500], [500, 1000], [1000, 1500]]) dim(-1500, a, b, '500', [1, 3], 1, 50);
// 線 3（y = -5000）：真ん中の 1 本だけ線色 3（色を隠すと列が分かれる。左は 1 本だけになるので列にならない）
for (const [a, b] of [[0, 1000], [1000, 2000], [2000, 3000], [3000, 4000]]) dim(-5000, a, b, String(b - a), [0, 0], a === 1000 ? 3 : 1);
// 表示の切り替えのきっかけにするだけの、関係ないレイヤ 0-2 の線
ents.push({ line: [p(0), p(3000), p(16000), p(3000)], layer: [0, 2] });
for (const x of [0, 1000, 2000, 3000, 4000, 5000, 8000, 9000, 10000, 13000, 14000, 15000, 16000]) ents.push({ line: [p(x), p(-6000), p(x), p(1000)] });
const work = mkdtempSync(path.join(tmpdir(), 'ruishin-origin-'));
const file = path.join(work, 'origin.jww');
writeFileSync(file, makeJww({ entities: ents, scale: S, groupScales: [S, 50] }));

// ---------- 検査の中の決まり（アプリの計算を使わずに、期待する値を出す） ----------
/** 見えている寸法（レイヤ・色） */
const visibleDims = (vis) => dims.filter((d) => vis.layers[d.layer] && !vis.colors.includes(d.color));
/**
 * 見えている寸法から作られるはずの列の、端（図面座標 x）と各端の累進の元になる実寸の足し上げ。
 * 同じ寸法線（y・グループ）で端がつながる寸法をまとめ、2 本以上のものを列とする。重なる寸法は同じ区間なので 1 本と数える
 */
function expectedChains(vis) {
  const lines = new Map();
  for (const d of visibleDims(vis)) {
    const key = `${d.group}|${d.y}`;
    if (!lines.has(key)) lines.set(key, []);
    lines.get(key).push(d);
  }
  const out = [];
  for (const [key, list] of lines) {
    list.sort((p, q) => p.a - q.a || p.b - q.b);
    let run = [];
    const flush = () => {
      const spans = [];
      for (const d of run) if (!spans.some((s) => Math.abs(s.a - d.a) < 1e-6 && Math.abs(s.b - d.b) < 1e-6)) spans.push(d);
      if (spans.length >= 2) {
        const stops = [spans[0].a, ...spans.map((s) => s.b)];
        const cum = [0];
        for (const s of spans) cum.push(cum[cum.length - 1] + s.value);
        out.push({ key, y: spans[0].y, group: spans[0].group, stops, cum });
      }
      run = [];
    };
    for (const d of list) {
      if (run.length && d.a > Math.max(...run.map((r) => r.b)) + 1e-6) flush();
      run.push(d);
    }
    flush();
  }
  return out;
}
/** 列の名前（グループ・寸法線・範囲。実寸 mm で書く） */
const nameOf = (c) => `g${c.group} y${Math.round(c.y * S)} [${Math.round(c.stops[0] * S)}..${Math.round(c.stops[c.stops.length - 1] * S)}]`;
/** 期待する累進の値の文字（この検査では起点は端の上にだけ置く。起点の 0 は書かれない） */
function expectedLabels(vis, originOf) {
  const out = [];
  for (const c of expectedChains(vis)) {
    const ox = originOf(c);
    const i0 = c.stops.findIndex((s) => Math.abs(s - ox) < 1e-6);
    if (i0 < 0) throw new Error(`起点が端に無い ${nameOf(c)} ${ox}`);
    // 起点そのものは値を書かず丸だけ
    for (let i = 0; i < c.stops.length; i++) if (i !== i0) out.push(String(Math.abs(c.cum[i] - c.cum[i0])));
  }
  return out.sort();
}

// ---------- 画面 ----------
const browser = await chromium.launch({
  ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const errors = [];
async function openPage() {
  const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  // 画面に書かれた文字を拾う（累進の値は重ね描きの画面に書かれる）
  await page.addInitScript(() => {
    const orig = CanvasRenderingContext2D.prototype.fillText;
    window.__texts = null;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
      if (window.__texts && this.canvas.id === window.__overlayId) window.__texts.push(String(text));
      return orig.call(this, text, x, y, ...rest);
    };
  });
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.setInputFiles('#file', file);
  await page.waitForFunction(() => window.__jww?.scene?.entities?.count > 0, null, { timeout: 60000 });
  await page.waitForTimeout(800);
  await page.click('#btn-tool-ruishin');
  await page.click('#btn-ruishin-on');
  await page.evaluate(() => { window.__overlayId = window.__jww.overlay.canvas.id; });
  await page.waitForTimeout(300);
  return { context, page };
}

const results = [];
const check = (name, ok, info) => { results.push({ name, ok, ...(info ? { info } : {}) }); if (!ok) console.log('NG', name, JSON.stringify(info ?? {})); };

const { page } = await openPage();
const allLayers = () => Array.from({ length: 256 }, (_, k) => k < 32);
const vis = { layers: allLayers(), colors: [] };
const api = {
  /** アプリの列（端は図面座標の x、起点は x） */
  chains: () => page.evaluate(() => {
    const a = window.__jww;
    return a.chains.map((c) => ({ id: c.id, group: c.group, y: c.offset * c.ny, stops: c.stops.map((s) => s * c.ux), origin: a.origins.get(c.id) }));
  }),
  toggleLayer: async (k) => { await page.evaluate((k) => window.__jww.toggleLayer(k), k); vis.layers[k] = !vis.layers[k]; },
  toggleColor: async (pen) => {
    await page.evaluate((pen) => {
      const a = window.__jww;
      const g = a.scene.groups.findIndex((x) => x.penColor === pen);
      if (a.hiddenGroups.has(g)) a.hiddenGroups.delete(g); else a.hiddenGroups.add(g);
      a.afterVisibilityChange();
    }, pen);
    vis.colors = vis.colors.includes(pen) ? vis.colors.filter((c) => c !== pen) : [...vis.colors, pen];
  },
  /** 期待する列（範囲 lo..hi、実寸 mm）を見つけ、その列の起点を実寸 x へ */
  setOrigin: (group, y, lo, x) => page.evaluate(({ group, y, lo, x, S }) => {
    const a = window.__jww;
    const c = a.chains.find((c) => c.group === group && Math.abs(c.offset * c.ny - y / S) < 1e-6 && Math.abs(c.stops[0] * c.ux - lo / S) < 1e-6);
    if (!c) throw new Error(`列が無い g${group} y${y} ${lo}`);
    a.setOrigin(c.id, { x: x / S, y: y / S });
  }, { group, y, lo, x, S }),
  undo: () => page.evaluate(() => window.__jww.undoOrigin()),
  redo: () => page.evaluate(() => window.__jww.redoOrigin()),
  resetAll: () => page.evaluate(() => { window.__jww.activeChain = -1; window.__jww.updateRuishinPanel(); document.getElementById('btn-ruishin-reset').click(); }),
  labels: async () => {
    await page.evaluate(() => { window.__jww.activeChain = -1; window.__texts = []; window.__jww.requestDraw(true); });
    await page.waitForTimeout(250);
    return page.evaluate(() => { const t = window.__texts; window.__texts = null; return t.slice().sort(); });
  },
  hint: () => page.evaluate(() => document.getElementById('hint')?.textContent ?? ''),
};

/**
 * 今の列と起点を、期待（expect: 列の名前 → 起点の実寸 x。書いていない列は最初の端）と比べる。
 * 列の数・範囲がずれていないか、起点が合っているか、書かれた値が合っているかを見る
 */
async function verify(step, expect = {}) {
  const got = await api.chains();
  const want = expectedChains(vis);
  const gotNames = got.map(nameOf).sort();
  const wantNames = want.map(nameOf).sort();
  check(`${step}：列`, JSON.stringify(gotNames) === JSON.stringify(wantNames), JSON.stringify(gotNames) === JSON.stringify(wantNames) ? undefined : { got: gotNames, want: wantNames });
  const wantOrigin = (c) => (expect[nameOf(c)] !== undefined ? expect[nameOf(c)] / S : c.stops[0]);
  const bad = [];
  for (const c of got) {
    const w = want.find((x) => nameOf(x) === nameOf(c));
    if (!w) continue;
    const ox = c.origin.x, oy = c.origin.y;
    if (Math.abs(ox - wantOrigin(w)) > 1e-6 || Math.abs(oy - c.y) > 1e-6) bad.push(`${nameOf(c)} 起点 ${Math.round(ox * S)}（期待 ${Math.round(wantOrigin(w) * S)}）`);
  }
  for (const k of Object.keys(expect)) if (!wantNames.includes(k)) bad.push(`期待に書いた列が無い ${k}`);
  check(`${step}：起点`, bad.length === 0, bad.length ? { bad } : undefined);
  const labels = await api.labels();
  const wantLabels = expectedLabels(vis, wantOrigin);
  check(`${step}：書かれた値`, JSON.stringify(labels) === JSON.stringify(wantLabels), JSON.stringify(labels) === JSON.stringify(wantLabels) ? undefined : { got: labels.join(' '), want: wantLabels.join(' ') });
}

/** 同じ表示・同じ起点を新しい画面で作り直し、画面の絵が同じか（矢印・起点の丸・伸ばした寸法線も含めて） */
async function sameAsFresh(step, expect = {}) {
  const shot = async (pg) => {
    // 数秒で消える案内は比べない
    await pg.evaluate(() => { window.__jww.activeChain = -1; document.getElementById('hint').classList.add('hidden'); window.__jww.requestDraw(true); });
    await pg.waitForTimeout(400);
    // 図面の部分だけ（パネルの「進む」ボタンなどは履歴の有無で違うので比べない）
    const h = await pg.evaluate(() => Math.floor(document.getElementById('ruishin-panel').getBoundingClientRect().top));
    return pg.screenshot({ clip: { x: 0, y: 0, width: await pg.evaluate(() => innerWidth), height: h } });
  };
  const view = await page.evaluate(() => ({ ...window.__jww.view }));
  const a = await shot(page);
  const fresh = await openPage();
  const pg = fresh.page;
  await pg.evaluate(({ layers, colors }) => {
    const app = window.__jww;
    for (let k = 0; k < 32; k++) if (!layers[k]) app.toggleLayer(k);
    for (const pen of colors) { app.hiddenGroups.add(app.scene.groups.findIndex((x) => x.penColor === pen)); }
    app.afterVisibilityChange();
  }, { layers: vis.layers, colors: vis.colors });
  for (const [name, x] of Object.entries(expect)) {
    const m = /^g(\d+) y(-?\d+) \[(-?\d+)\.\./.exec(name);
    await pg.evaluate(({ group, y, lo, x, S }) => {
      const a = window.__jww;
      const c = a.chains.find((c) => c.group === group && Math.abs(c.offset * c.ny - y / S) < 1e-6 && Math.abs(c.stops[0] * c.ux - lo / S) < 1e-6);
      a.setOrigin(c.id, { x: x / S, y: y / S });
    }, { group: Number(m[1]), y: Number(m[2]), lo: Number(m[3]), x, S });
  }
  await pg.evaluate((v) => { Object.assign(window.__jww.view, v); }, view);
  const b = await shot(pg);
  const same = a.equals(b);
  if (!same) {
    writeFileSync(path.join(outDir, `origin-${step}-操作後.png`), a);
    writeFileSync(path.join(outDir, `origin-${step}-作り直し.png`), b);
  }
  check(`${step}：新しく作り直した画面と同じ絵`, same);
  await fresh.context.close();
}

const A = 'g0 y-1000 [0..5000]', B = 'g0 y-1000 [8000..10000]', C = 'g0 y-1000 [13000..16000]';
const A1 = 'g0 y-1000 [0..2000]', A2 = 'g0 y-1000 [3000..5000]';
const D = 'g0 y-3000 [0..3000]', H = 'g0 y-5000 [0..4000]', H2 = 'g0 y-5000 [2000..4000]';

// 1. 開いた直後：どの列も最初の端
await verify('1 開いた直後');
// 2. 動かさずに、関係ないレイヤを隠して戻す（I-123 の「動かさなくても起きる」）
await api.toggleLayer(2); await verify('2a 関係ないレイヤを隠した');
await api.toggleLayer(2); await verify('2b 表示に戻した');
await sameAsFresh('2b');
// 3. 列 B の起点を最後の端へ→関係ないレイヤを隠して戻す：A・C は最初の端のまま
await api.setOrigin(0, -1000, 8000, 10000); await verify('3a 列Bを動かした', { [B]: 10000 });
await api.toggleLayer(2); await api.toggleLayer(2); await verify('3b 関係ないレイヤを隠して戻した', { [B]: 10000 });
// 4. 戻る（列 B が最初の端へ）
await api.undo(); await verify('4 戻る', {});
await api.redo(); await verify('4b 進む', { [B]: 10000 });
// 5. 分割と再結合：列 A の起点を 4000 へ→真ん中（レイヤ 0-1）を隠す→表示
await api.setOrigin(0, -1000, 0, 4000); await verify('5a 列Aを4000へ', { [A]: 4000, [B]: 10000 });
await api.toggleLayer(1); await verify('5b 真ん中を隠した（分割）', { [A2]: 4000, [B]: 10000 });
await sameAsFresh('5b', { [A2]: 4000, [B]: 10000 });
// 6. 分かれている間に左の列を 2000 へ→再結合すると最後の覚え（2000）
await api.setOrigin(0, -1000, 0, 2000); await verify('6a 分割中に左の列を2000へ', { [A1]: 2000, [A2]: 4000, [B]: 10000 });
await api.toggleLayer(1); await verify('6b 再結合', { [A]: 2000, [B]: 10000 });
await api.undo(); await verify('6c 戻る（再結合のまま 4000 へ）', { [A]: 4000, [B]: 10000 });
await api.redo(); await verify('6d 進む', { [A]: 2000, [B]: 10000 });
await sameAsFresh('6d', { [A]: 2000, [B]: 10000 });
// 7. I-121：列 C を動かす→列 C のレイヤを隠す→戻る→表示すると最初の端。進むも隠れているあいだに
await api.setOrigin(0, -1000, 13000, 16000); await verify('7a 列Cを動かした', { [A]: 2000, [B]: 10000, [C]: 16000 });
await api.toggleLayer(5);
await api.undo();
check('7b 隠れている列を戻したときの案内', (await api.hint()).includes('隠れている列'), { hint: await api.hint() });
await api.toggleLayer(5); await verify('7c 表示すると最初の端', { [A]: 2000, [B]: 10000 });
await api.toggleLayer(5); await api.redo(); await api.toggleLayer(5); await verify('7d 隠れているあいだに進む→表示', { [A]: 2000, [B]: 10000, [C]: 16000 });
// 8. 同じ位置の別のレイヤ・別の縮尺の寸法：レイヤ 0-3 だけのときに起点を動かしても、0-4 やグループ 1 の列には当てない
await api.toggleLayer(4); await verify('8a レイヤ0-4を隠した', { [A]: 2000, [B]: 10000, [C]: 16000 });
await api.setOrigin(0, -3000, 0, 3000); await verify('8b 0-3の列を3000へ', { [A]: 2000, [B]: 10000, [C]: 16000, [D]: 3000 });
await api.toggleLayer(3); await api.toggleLayer(4); await verify('8c 0-3を隠して0-4を表示（当てない）', { [A]: 2000, [B]: 10000, [C]: 16000 });
await api.toggleLayer(3); await verify('8d 両方表示（元の寸法を含むので当てる）', { [A]: 2000, [B]: 10000, [C]: 16000, [D]: 3000 });
await sameAsFresh('8d', { [A]: 2000, [B]: 10000, [C]: 16000, [D]: 3000 });
// 9. 色で分かれる列：列 H を 4000 へ→線色 3 を隠す（右だけ列）→表示
await api.setOrigin(0, -5000, 0, 4000);
const base9 = { [A]: 2000, [B]: 10000, [C]: 16000, [D]: 3000 };
await verify('9a 列Hを4000へ', { ...base9, [H]: 4000 });
await api.toggleColor(3); await verify('9b 線色3を隠した', { ...base9, [H2]: 4000 });
await api.toggleColor(3); await verify('9c 線色3を表示', { ...base9, [H]: 4000 });
// 10. 全列を戻す（1 回の操作）→戻るで全部戻る
await api.resetAll(); await verify('10a 全列を戻す', {});
await api.toggleLayer(2); await api.toggleLayer(2); await verify('10b 関係ないレイヤを隠して戻した', {});
await api.undo(); await verify('10c 戻る（全列が元の起点へ）', { ...base9, [H]: 4000 });
await sameAsFresh('10c', { ...base9, [H]: 4000 });

// 11. でたらめな順に繰り返して、決まりが崩れないか
{
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const snapshot = async () => (await api.chains()).map((c) => `${nameOf(c)}=${Math.round(c.origin.x * S)}`).sort().join(' ');
  const keys = [1, 2, 3, 4, 5, 16 + 3];
  let broken = 0, undoBad = 0, roundBad = 0;
  for (let round = 0; round < 60; round++) {
    // (a) 表示を切り替えて元に戻すと、起点も元どおり
    const before = await snapshot();
    const ks = [keys[rnd(keys.length)], keys[rnd(keys.length)]];
    for (const k of ks) await api.toggleLayer(k);
    if (rnd(3) === 0) await api.toggleColor(3);
    if (vis.colors.includes(3)) await api.toggleColor(3);
    for (const k of ks.slice().reverse()) await api.toggleLayer(k);
    const after = await snapshot();
    if (before !== after) { broken++; if (broken <= 3) console.log('表示を戻したのに起点が違う', { before, after }); }
    // 起点をでたらめに動かす（見えている列の、でたらめな端へ）
    const cs = await api.chains();
    const c = cs[rnd(cs.length)];
    const x = c.stops[rnd(c.stops.length)];
    await page.evaluate(({ id, x, y }) => window.__jww.setOrigin(id, { x, y }), { id: c.id, x, y: c.y });
    // ときどき表示を変えたまま次へ（分割したまま動かすことも試す）
    if (rnd(4) === 0) await api.toggleLayer(keys[rnd(keys.length)]);
    // (b) n 回戻って n 回進むと元どおり
    if (rnd(3) === 0) {
      const s0 = await snapshot();
      const n = 1 + rnd(4);
      for (let i = 0; i < n; i++) await api.undo();
      for (let i = 0; i < n; i++) await api.redo();
      if (s0 !== await snapshot()) { roundBad++; if (roundBad <= 3) console.log('戻って進んだのに違う', s0, await snapshot()); }
    }
  }
  check('11a でたらめ：表示を戻せば起点も元どおり（60 回）', broken === 0, { broken });
  check('11b でたらめ：戻って同じ数だけ進めば元どおり', roundBad === 0, { roundBad });
  // (c) 全部表示に戻し、戻るを全部押すと、どの列も最初の端（項目 1〜10 も履歴に入っている）
  for (let k = 0; k < 32; k++) if (!vis.layers[k]) await api.toggleLayer(k);
  for (let i = 0; i < 400; i++) await api.undo();
  const left = (await api.chains()).filter((c) => Math.abs(c.origin.x - c.stops[0]) > 1e-6).map(nameOf);
  if (left.length) undoBad++;
  check('11c 戻るを全部押すと、どの列も最初の端', undoBad === 0, { left });
  await verify('11d 最後の状態');
}

check('画面のエラーなし', errors.length === 0, { errors: errors.slice(0, 5) });
const ng = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'OK' : 'NG'} ${r.name}`);
console.log(`\n${results.length - ng.length}/${results.length} OK`);
await browser.close();
await srv.close?.();
process.exit(ng.length ? 1 : 0);
