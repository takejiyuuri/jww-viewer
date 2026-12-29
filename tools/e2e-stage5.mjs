// 大きい図面の対策 段階 5-1（H・G改・エ）の検査。
// H：解析の前の仮置きと正式な保存の区別（落ちた・保存できない・容量不足・同じ名前・元のファイルとの SHA-256 一致・設定が消えない）
// G改：次の図面を解析する前に前の図面を手放し、開けなかったら拡大位置・レイヤ・計測・累進を保ったまま出し直す
// エ：線種と破線の位置を詰めて持ち、GPU のコンテキストを作り直しても同じ描画になる
// 確かめ用ビルドの追加：処理の段階の記録（L）・図面情報の 5 行（I）・K の GPU 精度検査と記録のコピー（K）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { startServer, projectRoot as root } from './serve.mjs';
import { samplesDir } from './samples.mjs';

const srv = await startServer({ port: 5327, host: false, quiet: true });
const fileA = path.join(samplesDir, 'a-ruishin.jww');
const fileB = path.join(samplesDir, 'b-synth.jww');
const bytesA = fs.readFileSync(fileA);
const bytesB = fs.readFileSync(fileB);
/** 形式は JWW に見えるが、途中で切れていて解析できない図面 */
const broken = { name: 'broken.jww', mimeType: 'application/octet-stream', buffer: bytesB.subarray(0, 4000) };
const sha = (b) => createHash('sha256').update(b).digest('hex');
/** ふだんの形が本命（既定 ON。VITE_STAGE5_BASE=off なら従来の形） */
const USUAL_ON = process.env.VITE_STAGE5_BASE !== 'off';

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

const results = [];
const check = (name, ok, info) => results.push({ name, ok: !!ok, ...(info ?? {}) });

const opened = (name) => page.waitForFunction((n) => document.getElementById('title')?.textContent === n && !window.__jww.active,
  name, { timeout: 60000 });
const idle = () => page.waitForFunction(() => !window.__jww.active, null, { timeout: 60000 });
const hintHas = (re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById('hint').textContent ?? ''),
  re.source, { timeout: 15000 }).then(() => true, () => false);
const setDev = (v) => page.evaluate((x) => {
  if (x === null) localStorage.removeItem('jww-viewer:dev-stage5');
  else localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify(x));
}, v);
/** IndexedDB の中身をそのまま見る（仮置き・直近の図面の記録・一覧・中身の SHA-256） */
const raw = () => page.evaluate(async () => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('jww-viewer'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const req = (q) => new Promise((res, rej) => { q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  const tx = db.transaction(['last', 'recent-meta', 'recent-data'], 'readonly');
  const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const pending = await req(tx.objectStore('last').get('pending'));
  const ref = await req(tx.objectStore('last').get('ref'));
  const file = await req(tx.objectStore('last').get('file'));
  const meta = await req(tx.objectStore('recent-meta').getAll());
  const dataKeys = await req(tx.objectStore('recent-data').getAllKeys());
  const data = {};
  for (const k of dataKeys) data[k] = await hex(await req(tx.objectStore('recent-data').get(k)));
  db.close();
  return {
    pending: pending ? { name: pending.name, key: pending.key } : null,
    ref: ref ? { name: ref.name, key: ref.key } : null,
    file: file ? { name: file.name } : null,
    meta: meta.map((m) => ({ name: m.name, key: m.key })), data,
  };
});

await page.goto(srv.url, { waitUntil: 'networkidle' });
await page.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase('jww-viewer'); q.onsuccess = q.onerror = q.onblocked = () => r(); }));
await page.evaluate(() => {
  localStorage.clear();
  // 端末ごとの設定（背景・計測の好み）を入れておき、最後まで消えないかを見る
  localStorage.setItem('jww-viewer:display', JSON.stringify({ background: 'light' }));
  localStorage.setItem('jww-viewer:measure', JSON.stringify({ color: 'blue', mode: 'length', height: 2500 }));
});
await page.reload({ waitUntil: 'networkidle' });
const settingsBefore = await page.evaluate(() => [localStorage.getItem('jww-viewer:display'), localStorage.getItem('jww-viewer:measure')]);

// ================= H：仮置きと正式な保存 =================

// ---------- H1. 開けた図面は正式に保存され、仮置きは残らない。中身は 1 つだけ持ち、元のファイルと SHA-256 まで同じ ----------
{
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
  await page.waitForFunction(() => window.__jww.recent.length === 1, null, { timeout: 10000 });
  const r = await raw();
  const key = r.ref?.key;
  check('H1 開けた図面は一覧と次に起動したときの図面に入り、仮置きは残らない',
    r.pending === null && r.ref?.name === 'a-ruishin.jww' && r.file === null && r.meta.length === 1 && r.meta[0].key === key, r);
  check('H1 保存した中身は元のファイルと SHA-256 まで同じで、1 つだけ持つ（同じ図面を 2 つ持たない）',
    Object.keys(r.data).length === 1 && r.data[key] === sha(bytesA), { keys: Object.keys(r.data).length });
}

// ---------- H2. 仮置きは一覧にも次に起動したときの図面にも出ない。落ちたら（次に起動したとき）消える ----------
{
  const before = await raw();
  const staged = await page.evaluate(async (bytes) => {
    const st = await import('/src/storage.ts');
    const buf = new Uint8Array(bytes).buffer;
    const key = st.recentKey('落ちた図面.jww', buf);
    await st.stagePending('落ちた図面.jww', buf, key);
    return { key, listed: (await st.listRecent()).map((x) => x.name), last: (await st.loadLast())?.name ?? null };
  }, [...bytesB]);
  const mid = await raw();
  check('H2 仮置きした図面は、一覧にも次に起動したときの図面にも出ない',
    !staged.listed.includes('落ちた図面.jww') && staged.last === 'a-ruishin.jww' && mid.pending?.key === staged.key && mid.data[staged.key] === sha(bytesB),
    { listed: staged.listed, last: staged.last, pending: !!mid.pending });
  // 開いている途中で落ちたことにして（印を置いたまま）起動し直す。
  // 読み込み直しでは、アプリはページを閉じるときに印を消すので（落ちたときはそれが届かない）、その後でもう一度置く
  await page.evaluate(() => {
    localStorage.setItem('jww-viewer:opening', '落ちた図面.jww');
    window.addEventListener('pagehide', () => localStorage.setItem('jww-viewer:opening', '落ちた図面.jww'));
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => !document.getElementById('welcome').classList.contains('hidden'), null, { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(800);
  const after = await raw();
  const ui = await page.evaluate(() => ({
    note: document.querySelector('#welcome .welcome-body p')?.textContent ?? '', scene: !!window.__jww.scene,
  }));
  check('H2 落ちたあとに起動すると、仮置きは消え、一覧・次に起動したときの図面・ほかの中身はそのまま',
    after.pending === null && !(staged.key in after.data) && JSON.stringify(after.meta) === JSON.stringify(before.meta)
      && after.ref?.key === before.ref?.key && after.data[before.ref?.key] === sha(bytesA),
    { pending: after.pending, left: staged.key in after.data, meta: after.meta.length });
  check('H2 落ちたあとは自動で開かず、知らせを出す（開き直して落ち続けない）', /途中でアプリが終了/.test(ui.note) && !ui.scene, ui);
  await page.evaluate(() => localStorage.removeItem('jww-viewer:opening'));
}

// ---------- H3. 同じ名前で中身の違う図面は別の図面として取っておき、それぞれ元と SHA-256 まで同じ ----------
{
  await page.setInputFiles('#file', { name: '同じ名前.jww', mimeType: 'application/octet-stream', buffer: bytesA });
  await opened('同じ名前.jww');
  await page.setInputFiles('#file', { name: '同じ名前.jww', mimeType: 'application/octet-stream', buffer: bytesB });
  await page.waitForFunction(() => window.__jww.recent.filter((r) => r.name === '同じ名前.jww').length === 2, null, { timeout: 30000 }).catch(() => {});
  await idle();
  const r = await raw();
  const same = r.meta.filter((m) => m.name === '同じ名前.jww');
  const hashes = same.map((m) => r.data[m.key]).sort();
  check('H3 同じ名前の別の図面は 2 件として残り、中身はそれぞれ元のファイルと SHA-256 まで同じ',
    same.length === 2 && hashes.join() === [sha(bytesA), sha(bytesB)].sort().join() && r.ref?.key === same.find((m) => r.data[m.key] === sha(bytesB))?.key
      && r.pending === null, { n: same.length, ref: r.ref?.name });
  // 同じ図面を開き直しても、一覧は 1 件のまま（中身は書き直さない）
  await page.setInputFiles('#file', { name: '同じ名前.jww', mimeType: 'application/octet-stream', buffer: bytesA });
  await opened('同じ名前.jww');
  await page.waitForTimeout(500);
  const r2 = await raw();
  check('H3 同じ図面を開き直しても一覧は増えず、次に起動したときの図面はそれになる',
    r2.meta.filter((m) => m.name === '同じ名前.jww').length === 2 && r2.data[r2.ref?.key] === sha(bytesA) && r2.pending === null,
    { n: r2.meta.length });
}

// ---------- H4. 容量が足りず仮置きできず、解析もできなかった図面のために、一覧の図面を外さない ----------
{
  const before = await raw();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...a) {
      if (this.name === 'recent-data') throw new DOMException('容量不足', 'QuotaExceededError');
      return put.apply(this, a);
    };
    window.__restorePut = () => { IDBObjectStore.prototype.put = put; };
  });
  await page.setInputFiles('#file', broken);
  await hintHas(/読み込めませんでした/);
  await idle();
  await page.evaluate(() => window.__restorePut());
  const after = await raw();
  check('H4 容量不足で仮置きできず、開けなかった図面のために一覧・中身・次に起動したときの図面を消さない',
    JSON.stringify(after.meta) === JSON.stringify(before.meta) && JSON.stringify(after.data) === JSON.stringify(before.data)
      && after.ref?.key === before.ref?.key && after.pending === null,
    { before: before.meta.length, after: after.meta.length });
}

// ---------- H5. 仮置きはできたが正式な保存（一覧の記録）に失敗したら、知らせて仮置きを消す。図面は見られる ----------
{
  const before = await raw();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...a) {
      if (this.name === 'recent-meta') throw new DOMException('保存の失敗', 'UnknownError');
      return put.apply(this, a);
    };
    window.__restorePut = () => { IDBObjectStore.prototype.put = put; };
  });
  await page.setInputFiles('#file', { name: '保存失敗.jww', mimeType: 'application/octet-stream', buffer: bytesB });
  await opened('保存失敗.jww');
  const hinted = await hintHas(/保存できませんでした/);
  await page.waitForTimeout(500);
  await page.evaluate(() => window.__restorePut());
  const after = await raw();
  const shown = await page.evaluate(() => !!window.__jww.scene && (window.__jww.renderer.lineCount > 0 || window.__jww.renderer.lineMethod?.method === 'k'));
  check('H5 正式な保存に失敗したら知らせ、仮置きは消し、一覧・ほかの中身は前のまま（図面は見られる）',
    hinted && shown && after.pending === null && JSON.stringify(after.meta) === JSON.stringify(before.meta)
      && JSON.stringify(after.data) === JSON.stringify(before.data) && after.ref?.key === before.ref?.key,
    { hinted, shown, meta: after.meta.length, data: Object.keys(after.data).length });
}

// ---------- H6. 1.4 までの形（中身ごと）で残っている直近の図面も開け、新しく開いたら指す形に移る ----------
{
  await page.evaluate(async (bytes) => {
    const buf = new Uint8Array(bytes).buffer;
    const db = await new Promise((res) => { const r = indexedDB.open('jww-viewer'); r.onsuccess = () => res(r.result); });
    await new Promise((res) => {
      const tx = db.transaction('last', 'readwrite');
      tx.objectStore('last').put({ name: '前の版.jww', buffer: buf, savedAt: Date.now() + 60000 }, 'file');
      tx.oncomplete = res;
    });
    db.close();
  }, [...bytesA]);
  await page.reload({ waitUntil: 'networkidle' });
  await opened('前の版.jww');
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await page.waitForTimeout(800);
  const r = await raw();
  check('H6 1.4 までの形の直近の図面を開け、次に開いた図面で指す形に移り、中身ごとの記録は消える',
    r.file === null && r.ref?.name === 'b-synth.jww' && r.data[r.ref.key] === sha(bytesB), { file: r.file, ref: r.ref?.name });
}

// ================= G改：前の図面を手放し、開けなかったら出し直す =================

/** 画面の 3 枚（線・文字・計測の印）の画素の指紋 */
const pixels = () => page.evaluate(async () => {
  const a = window.__jww;
  a.renderer.draw(a.view, a.dpr);
  const gl = a.renderer.gl;
  const c = a.renderer.canvas;
  const px = new Uint8Array(c.width * c.height * 4);
  gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].slice(0, 8).map((x) => x.toString(16).padStart(2, '0')).join('');
  a.textLayer.render(a.view);
  const text = document.getElementById('text');
  let lit = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] !== px[0] || px[i + 1] !== px[1]) lit++;
  return { gl: await hex(px), lit, text: text ? await hex(new TextEncoder().encode(text.toDataURL())) : null };
});
/** 図面ごとの状態（拡大位置・レイヤ・計測・記録・累進） */
const state = () => page.evaluate(() => {
  const a = window.__jww;
  return JSON.stringify({
    title: document.getElementById('title').textContent,
    view: a.view, mask: [...a.layerMask].join(''), colors: [...a.colorVisible].join(''),
    points: a.points.map((p) => [p.x, p.y, p.scale]), records: a.records.map((r) => [r.no, r.value, r.points.length]),
    ruishin: a.ruishinShown(), chains: a.chains.length, active: a.activeChain,
    origins: [...a.origins.entries()].map(([k, o]) => [k, JSON.stringify(o)]), tool: a.tool, scale: a.measureScale,
  });
});

// ---------- G1. 開けなかったら、前の図面を出し直し、拡大位置・隠したレイヤ・計測の途中・記録・累進をそのまま戻す ----------
await setDev({ releaseMinBytes: 0, freeMinBytes: 0 });
{
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
  await page.waitForTimeout(600);
  // 状態を作る：計測で 2 点置いて記録し、もう 1 点置いて途中にする。レイヤを 1 つ隠し、累進を入れて列を選び、拡大して動かす
  const box = await page.evaluate(() => {
    const r = document.getElementById('gl').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.touchscreen.tap(box.x - 40, box.y);
  await page.waitForTimeout(250);
  await page.touchscreen.tap(box.x + 40, box.y);
  await page.waitForTimeout(250);
  await page.evaluate(() => window.__jww.recordMeasure());
  await page.touchscreen.tap(box.x, box.y - 30);
  await page.waitForTimeout(250);
  await page.evaluate(() => {
    const a = window.__jww;
    const used = [...a.scene.layerCounts].map((n, k) => (n > 0 ? k : -1)).filter((k) => k >= 0);
    // 図形のあるレイヤが 2 つ以上なら 1 つを隠す（1 つだけなら、図形の無いレイヤを隠す。全部が消えて描画を比べられなくならないように）
    const unused = [...a.scene.layerCounts].findIndex((n) => n === 0);
    a.layers.applyHidden({ groups: [], layers: [used.length >= 2 ? used[used.length - 1] : unused], stash: null });
    a.applyDisplay();
    a.setRuishinOn(true);
    if (a.chains[0]) a.activeChain = a.chains[0].id;
    a.view = { cx: a.view.cx + 3 / a.view.zoom * 40, cy: a.view.cy - 2 / a.view.zoom * 40, zoom: a.view.zoom * 1.7 };
    a.textLayer.render(a.view);
    a.requestDraw(true);
  });
  await page.waitForTimeout(400);
  const s0 = await state();
  const p0 = await pixels();
  // 手放したかを見るため、描画側の「手放す」を数える
  await page.evaluate(() => {
    const r = window.__jww.renderer;
    const clear = r.clearScene.bind(r);
    window.__cleared = 0;
    window.__sceneBefore = window.__jww.scene;
    r.clearScene = () => { window.__cleared++; window.__sceneWhenCleared = window.__jww.scene; return clear(); };
  });
  await page.setInputFiles('#file', broken);
  const restored = await hintHas(/前の図面に戻しました/);
  await idle();
  await page.waitForTimeout(600);
  const s1 = await state();
  const p1 = await pixels();
  const g = await page.evaluate(() => ({
    cleared: window.__cleared, released: window.__jww.released, scene: !!window.__jww.scene, snap: !!window.__jww.snapIndex,
    opening: localStorage.getItem('jww-viewer:opening'), lines: window.__jww.renderer.lineCount || (window.__jww.renderer.lineMethod?.method === 'k' ? 1 : 0),
    // 手放した図面の大きな配列は、ごみ集めを待たずに中身が解放されている（長さ 0 になる）
    freedLines: window.__sceneBefore?.linePos.length, oldLines: window.__sceneBefore ? 1 : 0,
  }));
  check('G1 開く前に前の図面のデータ（GPU・図形の表・吸着の索引）を手放した', g.cleared === 1, g);
  check('G1 手放した図面の大きな配列は、ごみ集めを待たずにその場で解放した', g.oldLines === 1 && g.freedLines === 0, g);
  check('G1 開けなかったら前の図面に戻し、そう知らせる', restored && g.scene && g.snap && g.released === null && g.lines > 0 && g.opening === null, g);
  check('G1 戻した図面の拡大位置・隠したレイヤ・計測の途中・記録・累進の列と起点が、手放す前と同じ', s0 === s1,
    s0 === s1 ? {} : { before: JSON.parse(s0), after: JSON.parse(s1) });
  check('G1 戻した図面の描画（線・文字）が、手放す前と画素まで同じ', p0.gl === p1.gl && p0.text === p1.text && p0.lit > 0, { p0, p1 });
  // 戻したあとも吸着できる
  const snap = await page.evaluate(() => {
    const a = window.__jww;
    // 見えている線分の端で吸着するか
    const pos = a.scene.linePos;
    for (let i = 0; i < a.scene.lineLayer.length; i++) {
      if (!a.layerMask[a.scene.lineLayer[i]]) continue;
      return a.snapIndex.query(pos[i * 4], pos[i * 4 + 1], 5 * a.dpr / a.view.zoom).kind;
    }
    return 'none';
  });
  check('G1 戻した図面でも吸着できる', snap !== 'free' && snap !== 'none', { snap });
}

// ---------- G2. 端末に取っていない図面は手放さない（開けなくても、そのまま残る） ----------
{
  await page.evaluate(async () => {
    const st = await import('/src/storage.ts');
    const a = window.__jww;
    await st.removeRecent(a.shownKey);
    await a.refreshRecent();
    window.__cleared = 0;
  });
  const s0 = await state();
  await page.setInputFiles('#file', broken);
  await hintHas(/読み込めませんでした/);
  await idle();
  const g = await page.evaluate(() => ({ cleared: window.__cleared, scene: !!window.__jww.scene }));
  const s1 = await state();
  check('G2 端末に取っていない図面は手放さず、開けなくてもそのまま見られる', g.cleared === 0 && g.scene && s0 === s1, g);
}

// ---------- G3. 前の図面も出し直せなかったら、最初の画面に戻して知らせる（繰り返さない・落ちない） ----------
{
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await page.waitForTimeout(600);
  // 計測の記録を 1 件作り、累進を入れておく（出し直せなくても、この記録は消さない）
  {
    const box = await page.evaluate(() => {
      const r = document.getElementById('gl').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.touchscreen.tap(box.x - 40, box.y);
    await page.waitForTimeout(250);
    await page.touchscreen.tap(box.x + 40, box.y);
    await page.waitForTimeout(250);
    await page.evaluate(() => { window.__jww.recordMeasure(); window.__jww.setRuishinOn(true); });
    await page.waitForTimeout(250);
  }
  const before3 = await state();
  await page.evaluate(() => {
    // 端末の写しを読み出せないことにする
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (...a) {
      if (this.name === 'recent-data') throw new DOMException('読み出しの失敗', 'UnknownError');
      return get.apply(this, a);
    };
    window.__restoreGet = () => { IDBObjectStore.prototype.get = get; };
  });
  await page.setInputFiles('#file', broken);
  await page.waitForFunction(() => !document.getElementById('welcome').classList.contains('hidden'), null, { timeout: 30000 }).catch(() => {});
  await idle();
  await page.evaluate(() => window.__restoreGet());
  const g = await page.evaluate(() => ({
    welcome: !document.getElementById('welcome').classList.contains('hidden'),
    note: document.querySelector('#welcome .welcome-body p')?.textContent ?? '',
    loading: !document.getElementById('loading').classList.contains('hidden'),
    scene: !!window.__jww.scene, released: window.__jww.released, records: window.__jww.records.length,
    opening: localStorage.getItem('jww-viewer:opening'),
  }));
  const kept = await page.evaluate(() => ({ records: window.__jww.kept?.records.length ?? 0, ruishin: window.__jww.kept?.ruishinOn ?? null }));
  check('G3 前の図面も出し直せなければ、最初の画面で知らせ、画面からは前の図面の計測などを外す',
    g.welcome && /出し直せませんでした/.test(g.note) && !g.loading && !g.scene && g.released === null && g.records === 0 && g.opening === null, g);
  check('G3 出し直せなくても、計測の記録・累進の状態は消さずに控え、そう知らせる',
    kept.records === 1 && kept.ruishin === true && /計測の記録（1 件）は消していません/.test(g.note), { kept, note: g.note });
  // 同じ図面を開き直すと、記録・累進・拡大位置が戻る
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await page.waitForTimeout(600);
  const after3 = await state();
  check('G3 同じ図面を開き直すと、計測の記録・累進・拡大位置が出し直せなくなる前と同じに戻る', after3 === before3,
    { before: before3.slice(0, 300), after: after3.slice(0, 300) });
  check('G3 戻したことを知らせる', await hintHas(/前回の計測の記録（1 件）と累進の状態を戻しました/));
  // もう一度出し直せなくしてから、ほかの図面を開くと、控えは消えたと知らせる（これまでと同じ）
  // 記録は端末に残るので、ふだんは消えない（e2e-recstore.mjs）。ここでは残す先がないときの、これまでの確かめ方を見る
  await page.evaluate(() => window.__jww.recStore?.leave());
  await page.evaluate(() => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (...a) {
      if (this.name === 'recent-data') throw new DOMException('読み出しの失敗', 'UnknownError');
      return get.apply(this, a);
    };
    window.__restoreGet = () => { IDBObjectStore.prototype.get = get; };
  });
  await page.setInputFiles('#file', broken);
  await page.waitForFunction(() => !document.getElementById('welcome').classList.contains('hidden'), null, { timeout: 30000 }).catch(() => {});
  await idle();
  await page.evaluate(() => window.__restoreGet());
  // そのあと普通に開ける
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
  check('G3 そのあとほかの図面を普通に開ける', await page.evaluate(() => !!window.__jww.scene && !window.__jww.released && !window.__jww.kept));
  check('G3 ほかの図面を開いたときは、前の図面の記録が消えたことを知らせる（これまでと同じ）', await hintHas(/前の図面の計測の記録（1 件）は消えました/));
}

// 段階の記録は新しい 160 件だけを残すので、G改の段階はここで読んでおく（あとの L1 で確かめる）
const logAfterG = await page.evaluate(() => JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').map((e) => e.s));

// ---------- G4. 小さい図面どうし（既定の大きさの区切り未満）では手放さない ----------
await setDev(null);
{
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    const r = window.__jww.renderer;
    window.__cleared = 0;
    const clear = Object.getPrototypeOf(r).clearScene.bind(r);
    r.clearScene = () => { window.__cleared++; return clear(); };
  });
  await page.setInputFiles('#file', broken);
  await hintHas(/読み込めませんでした/);
  await idle();
  const g = await page.evaluate(() => ({ cleared: window.__cleared, scene: !!window.__jww.scene, title: document.getElementById('title').textContent }));
  check('G4 小さい図面どうしでは手放さず、開けなければ前の図面がそのまま残る（これまでと同じ）', g.cleared === 0 && g.scene && g.title === 'a-ruishin.jww', g);
}

// ---------- G5. 手放したあと、続けてほかの図面を開いたら、そちらが開く（前の図面に戻らない） ----------
await setDev({ releaseMinBytes: 0 });
{
  await page.setInputFiles('#file', broken);
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await page.waitForTimeout(1500);
  const g = await page.evaluate(() => ({
    title: document.getElementById('title').textContent, released: window.__jww.released, scene: !!window.__jww.scene,
    hint: document.getElementById('hint').textContent,
  }));
  check('G5 開いている途中で次の図面を開くと、次の図面が開き、前の図面に戻らない', g.title === 'b-synth.jww' && g.scene && g.released === null && !/前の図面に戻しました/.test(g.hint ?? ''), g);
}
await setDev(null);

// ================= エ：線種と破線の位置を詰めて持つ =================

// ---------- E1. 詰めて持っても、GPU のコンテキストを取り上げられて作り直したあと、画素まで同じに描く ----------
{
  // 破線と点線の線分を含む図面を描画側へ直接渡す（模様が出るよう拡大して）
  const r = await page.evaluate(async () => {
    const a = window.__jww;
    const rd = a.renderer;
    const gl = rd.gl;
    const dashes = new Uint32Array(128);
    dashes[2 * 2] = 0x99999999; dashes[2 * 2 + 1] = 4 | (1 << 8);
    dashes[9 * 2] = 0x22222222; dashes[9 * 2 + 1] = 4 | (1 << 8);
    const lines = [];
    const style = [];
    const dist = [];
    let sum = 0;
    // 補助線の円（細かく折る）、点線の横線、実線の縦線
    for (let i = 0; i < 360; i++) {
      const t0 = (i / 360) * Math.PI * 2, t1 = ((i + 1) / 360) * Math.PI * 2;
      const x0 = 30 * Math.cos(t0), y0 = 30 * Math.sin(t0), x1 = 30 * Math.cos(t1), y1 = 30 * Math.sin(t1);
      lines.push(x0, y0, x1, y1); style.push(9); dist.push(sum); sum += Math.hypot(x1 - x0, y1 - y0);
    }
    lines.push(-40, 5, 40, 5); style.push(2); dist.push(0);
    lines.push(0, -40, 0, 40); style.push(0); dist.push(0);
    const n = style.length;
    const make = () => ({
      linePos: new Float32Array(lines), lineColor: new Uint16Array(n), lineLayer: new Uint8Array(n),
      lineStyle: new Uint8Array(style), lineDist: new Float32Array(dist), dashes,
      triPos: new Float32Array(0), triColor: new Uint16Array(0), triLayer: new Uint8Array(0),
    });
    rd.setPalette(new Uint8Array([255, 255, 255, 255]));
    rd.setLayerVisibility(new Uint8Array(256).fill(1));
    rd.setBackground([0, 0, 0]);
    const view = { cx: 0, cy: 0, zoom: 8 * a.dpr };
    const shot = () => {
      rd.draw(view, a.dpr);
      const px = new Uint8Array(rd.canvas.width * rd.canvas.height * 4);
      gl.readPixels(0, 0, rd.canvas.width, rd.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    const diff = (p, q) => { let d = 0; for (let i = 0; i < p.length; i += 4) if (p[i] !== q[i]) d++; return d; };
    // 詰めない（これまでの持ち方）
    localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ compactStyle: false }));
    const plain = make();
    rd.setScene(plain);
    const before = shot();
    const plainKept = plain.lineStyle.length === n;
    // 詰める
    localStorage.removeItem('jww-viewer:dev-stage5');
    const sc = make();
    rd.setScene(sc);
    const compacted = shot();
    const emptied = sc.lineStyle.length === 0 && sc.lineDist.length === 0;
    // コンテキストを取り上げて作り直す
    const ext = gl.getExtension('WEBGL_lose_context');
    ext.loseContext();
    await new Promise((res) => setTimeout(res, 300));
    ext.restoreContext();
    await new Promise((res) => setTimeout(res, 800));
    const after = shot();
    let lit = 0;
    for (let i = 0; i < before.length; i += 4) if (before[i] > 128) lit++;
    return { n, plainKept, emptied, lit, 詰めたとき: diff(before, compacted), 作り直したあと: diff(before, after), lost: rd.isLost };
  });
  check('E1 詰めると線種と破線の位置の元の配列を手放す（詰めない設定では持ったまま）', r.emptied && r.plainKept, r);
  check('E1 詰めても描画は画素まで同じ', r.詰めたとき === 0 && r.lit > 0, r);
  check('E1 GPU のコンテキストを作り直したあとも、詰める前と画素まで同じ（破線・補助線の円・実線）', r.作り直したあと === 0 && !r.lost, r);
  // 図面を描き直しておく
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
}

// ================= ウ：図形ごとの属性の表を詰めて持つ =================

// ---------- U1. 切り替えで従来の形に戻せる。どちらの形でも、表の値・属性の表示・全体の範囲・累進の列が同じ ----------
{
  const snapshot = () => page.evaluate(async () => {
    const a = window.__jww;
    const sc = a.scene;
    const E = window.__jwwEnt;
    const x = E.expandEntities(sc);
    const cols = {};
    for (const [k, v] of Object.entries(x)) cols[k] = ArrayBuffer.isView(v) ? Array.from(v) : v;
    // 属性パネルの文（図形を 1 つずつ選ぶ。多ければ飛び飛びに 400 個）
    document.getElementById('btn-tool-inspect').click();
    const panel = [];
    const step = Math.max(1, Math.floor(sc.entities.count / 400));
    for (let i = 0; i < sc.entities.count; i += step) {
      a.select(i);
      panel.push(document.getElementById('inspect-panel').innerText);
    }
    a.select(-1);
    return {
      full: !!sc.entities.lineStart && !!sc.entities.text,
      compact: !!sc.entities.textKey && !sc.entities.lineStart,
      table: JSON.stringify(cols),
      panel: JSON.stringify(panel),
      fit: JSON.stringify(sc.fitBounds),
      chains: (() => { a.setRuishinOn(true); const c = JSON.stringify(a.chains); a.setRuishinOn(false); return c; })(),
      count: sc.entities.count,
    };
  });
  // b-synth は図形が多い図面、a-ruishin は累進の列ができる図面
  const both = async () => {
    await page.setInputFiles('#file', fileB);
    await opened('b-synth.jww');
    const b = await snapshot();
    await page.setInputFiles('#file', fileA);
    await opened('a-ruishin.jww');
    const a = await snapshot();
    return { ...b, chains: b.chains + a.chains, panel: b.panel + a.panel, table: b.table + a.table, fit: b.fit + a.fit, aChains: a.chains };
  };
  await setDev({ compactTable: false });
  const full = await both();
  await setDev(null);
  const compact = await both();
  check('U1 切り替えで従来の形（全部の欄を図形の数だけ持つ）に戻せ、ふだんは詰めた形になる', full.full && !full.compact && compact.compact && !compact.full,
    { full: full.full, compact: compact.compact });
  check('U1 どちらの形でも、全部の図形・全部の欄の値が同じ', full.table === compact.table && full.count > 1000, { count: full.count });
  check('U1 どちらの形でも、属性パネルの表示・全体の範囲・累進の列が同じ',
    full.panel === compact.panel && full.fit === compact.fit && full.chains === compact.chains && full.panel.length > 1000 && full.aChains.length > 10,
    { panel: full.panel === compact.panel, fit: full.fit === compact.fit, chains: full.chains === compact.chains });
}

// ================= 確かめ用ビルドの追加：処理の段階の記録・図面情報の 5 行・K の GPU 精度検査 =================
{
  // ここまでの G改の検査で、前の図面を手放す・戻す・戻せない、の段階も記録されている
  const before = logAfterG;
  check('L1 前の図面を手放す・前の図面へ戻す（読んだ・戻した・戻せず）の段階も記録される',
    ['release', 'release-ok', 'restore', 'restore-read', 'restore-ok', 'restore-fail', 'launch'].every((x) => before.includes(x)), { seq: before.slice(-60).join(' ') });
  await page.evaluate(() => localStorage.removeItem('jww-viewer:stage-log'));
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
  // 開き終わり（文字まで描き終えた印）は少し遅れて記録する
  await page.waitForFunction(() => (localStorage.getItem('jww-viewer:stage-log') ?? '').split('"shown"').length >= 3, null, { timeout: 15000 }).catch(() => {});
  await page.setInputFiles('#file', broken);
  await hintHas(/読み込めませんでした/);
  await idle();
  const log = await page.evaluate(() => localStorage.getItem('jww-viewer:stage-log') ?? '');
  const list = JSON.parse(log || '[]');
  const seq = list.map((e) => e.s);
  // 1 回の読み込みの段階が、この順に並んでいるか
  const inOrder = (from, names) => {
    let i = from;
    for (const n of names) {
      i = seq.indexOf(n, i);
      if (i < 0) return -1;
      i++;
    }
    return i;
  };
  const steps = ['open', 'pending', 'pending-ok', 'parse', 'parse-ok', 'gpu', 'gpu-ok', 'draw1', 'shown'];
  const first = inOrder(0, steps);
  const second = first < 0 ? -1 : inOrder(first, steps);
  check('L1 図面を開くと、開く・仮保存・解析・GPU へ送る・最初の描画・開き終わりの段階が順に記録される', first > 0 && second > 0, { seq: seq.join(' ') });
  check('L1 正式保存の始めと終わりも記録される', seq.filter((x) => x === 'commit-ok').length >= 2 && seq.includes('commit'), { seq: seq.join(' ') });
  check('L1 開けなかった図面は、解析できずと記録される', seq.lastIndexOf('parse-fail') > seq.lastIndexOf('open'), { seq: seq.join(' ') });
  const parsed = list.find((e) => e.s === 'parse-ok');
  check('L1 解析の終わりには図形の数（千）と描画用線分（千本）を記録する', parsed && parsed.a > 0 && parsed.b > 0, { parsed });
  check('L1 記録には図面の名前・中身を入れない（数と段階だけ）',
    !/ruishin|synth|broken|\.jww/i.test(log) && list.every((e) => Object.keys(e).every((k) => ['n', 'l', 't', 's', 'a', 'b', 'f'].includes(k))), { sample: log.slice(0, 200) });

  // 図面情報の 5 行
  await page.click('#btn-info');
  await page.waitForTimeout(200);
  const kv = await page.$$eval('#info-body dl.kv dt', (dts) => Object.fromEntries(dts.map((dt) => [dt.textContent, dt.nextElementSibling?.textContent ?? ''])));
  const kb = `${Math.round(bytesA.length / 1024)} KB`;
  check('I1 図面情報に、ファイル容量・部品の配置数・展開後の図形数・描画用線分数・未表示図形数が出る',
    kv['ファイル容量'] === kb && /^\d[\d,]* 個（部品の中の配置も含む）$/.test(kv['部品の配置数']) && /^\d[\d,]* 個$/.test(kv['展開後の図形数'])
    && /^\d[\d,]* 本（上限 5,000,000 本）$/.test(kv['描画用線分数']) && kv['未表示図形数'] === 'なし', { kv, kb });
  const counts = await page.evaluate(() => ({ ents: window.__jww.scene.entities.count, segs: window.__jww.scene.linePos.length / 4 }));
  check('I1 展開後の図形数・描画用線分数は、読み込んだデータの数と同じ',
    kv['展開後の図形数'] === `${counts.ents.toLocaleString()} 個` && kv['描画用線分数'].startsWith(`${counts.segs.toLocaleString()} 本`), { kv, counts });
  // 期待値は版で分ける：ふだんの版（CHECK_BUILD = false）では出ない、確かめ用ビルド（true）では ?check なしでも出る
  const checkBuildOn = /export const CHECK_BUILD = true;/.test(fs.readFileSync(path.join(root, 'src', 'checkbuild.ts'), 'utf8'));
  const shownNoParam = !!(await page.$('#btn-check-k2'));
  check(checkBuildOn ? 'I1 確かめ用ビルドでは、?check なしでも確かめ用の欄が出る' : 'I1 確かめ用の欄は、ふだんの版では出ない',
    shownNoParam === checkBuildOn, { checkBuildOn, shownNoParam });
  await page.click('#btn-info-close');

  // 確かめ用の欄（?check）：段階の記録のコピーと、K の GPU 精度検査
  await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
  await opened('a-ruishin.jww');
  await page.evaluate(() => { window.__copied = []; navigator.clipboard.writeText = async (t) => { window.__copied.push(t); }; });
  await page.click('#btn-info');
  await page.click('#btn-check-stage');
  await page.click('#btn-check-k');
  await page.waitForFunction(() => window.__copied.length >= 2, null, { timeout: 30000 }).catch(() => {});
  const copied = await page.evaluate(() => window.__copied);
  const result = await page.textContent('#check-result');
  check('K1 強制終了の記録を 1 回押すだけでコピーでき、起動と段階が入っていて名前は入らない',
    /処理の段階の記録/.test(copied[0] ?? '') && /launch 起動/.test(copied[0]) && /parse-ok 解析 終わり/.test(copied[0]) && !/ruishin|synth/.test(copied[0]), { head: (copied[0] ?? '').slice(0, 300) });
  check('K1 GPU の精度検査を 1 回押すだけで調べてコピーでき、提案は全部の場合で今と同等以上',
    /K GPU 精度検査/.test(copied[1] ?? '') && /すべて OK/.test(result ?? '') && (copied[1].match(/\] 曲線/g) ?? []).length === 6, { result, head: (copied[1] ?? '').slice(0, 400) });
  const drawn = await page.evaluate(() => !!window.__jww.scene && !window.__jww.renderer.isLost);
  check('K1 検査のあとも、図面の表示はそのまま（別の描画の場で計算する）', drawn);
  await page.click('#btn-info-close');

  // 円の描き方の比べ（K2）：円のある図面で。調べたあと別の描画面は閉じ、図面の表示と普段の描画はそのまま
  await page.setInputFiles('#file', path.join(samplesDir, 'b-synth.jww'));
  await opened('b-synth.jww');
  // 確かめ用の画面と同じに、比べる検査には従来の形の写し（円の線分を持つ形）を渡す（表示中の図面が本命の形のとき。D-142）
  const baseInfo = await page.evaluate(async () => {
    const shown = window.__jww.scene;
    const st = await import('/src/storage.ts');
    const sc = await import('/src/scheck.ts');
    const k = await import('/src/kcheck2.ts');
    const sg = await import('/src/render/segs.ts');
    const lazy = shown.linePos.length / 4 !== sg.segsOf(shown).count;
    window.__baseSc = lazy ? await sc.parseCopy(await st.loadRecent(window.__jww.shownKey), false, new k.K2Control()) : shown;
    return { lazy, segs: sg.segsOf(window.__baseSc).count, shownSegs: sg.segsOf(shown).count, baseLazy: window.__baseSc.linePos.length / 4 !== sg.segsOf(window.__baseSc).count };
  });
  check('K2 比べる検査の土台：表示中の図面がふだんの形（既定 ON なら円の線分を持たない形）で、検査には線分の数が同じ従来の形の写しを渡す',
    baseInfo.lazy === USUAL_ON && baseInfo.segs === baseInfo.shownSegs && !baseInfo.baseLazy, { baseInfo });
  // D-143：本命が既定 ON で実際に動いているかを、確かめ用の欄のいちばん上の行と、ふだんの読み込みの記録（mode）で見られる
  // b-synth を開いたあとの記録（開き終わりの 400 ms あと）を待つ
  await page.waitForFunction(() => {
    const a = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').map((e) => e.s);
    return a.lastIndexOf('mode') > a.lastIndexOf('open');
  }, null, { timeout: 10000 }).catch(() => {});
  await page.click('#btn-info');
  const modeLine = await page.textContent('#check-mode');
  await page.click('#btn-info-close');
  const modeLog = await page.evaluate(() => JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').filter((e) => e.s === 'mode').pop() ?? null);
  check('M1 確かめ用の欄に、ふだんの形と表示中の図面の形（持たない円・索引）が出て、ふだんの読み込みの記録に開いた形が残る',
    (USUAL_ON ? /^ふだんの形：本命（既定 ON）・表示中の図面：本命で開いた（線分を持たない円 [1-9][\d,]* 個・.*何段かの升目・円を 1 件にした [1-9]/.test(modeLine ?? '')
      : /^ふだんの形：従来の形・表示中の図面：従来の形で開いた（線分を持たない円 0 個・.*従来の 1 段の升目）/.test(modeLine ?? ''))
    && !!modeLog && modeLog.a === (USUAL_ON ? 1 : 0) && modeLog.b === (USUAL_ON ? 825 : 0), { modeLine, modeLog });
  const k2Before = await page.evaluate(() => ({ style: window.__jww.scene.lineStyle.length, dist: window.__jww.scene.lineDist.length }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    await page.waitForTimeout(200);
    await cdp.send('HeapProfiler.collectGarbage');
    const m = (await cdp.send('Performance.getMetrics')).metrics;
    return Math.round(m.find((x) => x.name === 'JSHeapUsedSize').value / 1e5) / 10;
  };
  const k2Run = async () => {
    await page.click('#btn-check-k2');
    await page.waitForFunction(() => !document.querySelector('#btn-check-k2')?.disabled && /終わりました|止めました|調べられません/.test(document.querySelector('#check-result')?.textContent ?? ''), null, { timeout: 300000 });
    const n = await page.evaluate(() => window.__copied.length);
    await page.click('#btn-check-k2-copy');
    await page.waitForFunction((m) => window.__copied.length > m, n, { timeout: 10000 }).catch(() => {});
    return { text: await page.evaluate(() => window.__copied[window.__copied.length - 1] ?? ''), result: await page.textContent('#check-result') };
  };
  await page.click('#btn-info');
  const heap0 = await heap();
  const runs = [];
  const heaps = [];
  for (let k = 0; k < 4; k++) { runs.push(await k2Run()); heaps.push(await heap()); }
  const k2 = runs[0].text;
  check('K2 円の描き方の比べを押すと調べ、結果をまとめてコピーできる（時間・画素・後片付け）',
    /K 描き方の比べ/.test(k2) && /最初の 1 枚/.test(k2) && /移動を続けて/.test(k2) && /拡大縮小を続けて/.test(k2) && /後片付け：済み/.test(k2) && /比べ終わりました/.test(runs[0].result ?? ''), { r: runs[0].result, head: k2.slice(0, 900) });
  check('K2 送る時間は、作る計算・GPU へ渡す・GPU の終わり待ちに分けて出る。続けて描く時間は平均・最大・続けて出したときを出す',
    /表の内訳：作る計算 [\d.]+ ms（曲線を集める [\d.]+・表を作る [\d.]+）・GPU へ渡す [\d.]+ ms・シェーダ [\d.]+ ms・GPU の終わり待ち -?[\d.]+ ms/.test(k2) && /平均 [\d.]+ ms（\d+コマ\/秒）・最大 [\d.]+ ms・続けて出すと [\d.]+ ms/.test(k2), { head: k2.slice(0, 900) });
  check('K2 結果に図面の名前は入らない', !/b-synth|\.jww/.test(k2));
  check('M1 コピーの版の行に、ふだんの形と表示中の図面の形が入る', new RegExp(`版: .* ／ ふだんの形：${USUAL_ON ? '本命（既定 ON）' : '従来の形'}・表示中の図面：`).test(k2), { tail: k2.split('\n').pop() });
  check('K2 続けて 4 回調べても、閉じていない検査の描画面は残らず、回数が増える',
    runs.every((r, k) => new RegExp(`この起動で ${k + 1} 回目`).test(r.text) && /閉じていない検査の描画面 0/.test(r.text) && /後片付け：済み/.test(r.text)), { tails: runs.map((r) => r.text.split('\n').find((l) => /後片付け/.test(l))) });
  check('K2 続けて 4 回調べても、JS のメモリが増え続けない（1 回目のあとから 4 回目のあとまで +8MB 未満）', heaps[3] - heaps[0] < 8, { heap0, heaps });
  // 途中で中止：すぐに止まり、後片付けまでする
  await page.click('#btn-check-k2');
  await page.click('#btn-check-k2-stop');
  await page.waitForFunction(() => !document.querySelector('#btn-check-k2')?.disabled, null, { timeout: 60000 });
  const stopText = await page.textContent('#check-result');
  check('K2 「比べるのを中止」を押すと止まり、検査用のデータを消して描画面を閉じる', /止めました：中止を押した（後片付け 済み）/.test(stopText ?? ''), { stopText });
  // 裏へ回った：止まり、後片付けまでする
  await page.click('#btn-check-k2');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForFunction(() => !document.querySelector('#btn-check-k2')?.disabled, null, { timeout: 60000 });
  const hidText = await page.textContent('#check-result');
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  check('K2 検査中にアプリが裏へ回ると止まり、検査用のデータを消す', /止めました：アプリが裏へ回った（後片付け 済み）/.test(hidText ?? ''), { hidText });
  // 失敗：GPU の部品が作れないときも後片付けする（検査の描画面の作成を失敗させる）
  const failRep = await page.evaluate(async () => {
    const m = await import('/src/kcheck2.ts');
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function () { return null; };
    try {
      const sc = window.__baseSc;
      const r = await m.runKDrawCheck({ scene: sc, style: new Uint8Array(sc.lineColor.length), dist: new Float32Array(sc.lineColor.length), palette: new Uint8Array(256 * 4), layers: new Uint8Array(256).fill(1), background: [0, 0, 0], width: 200, height: 200, dpr: 1, fileBytes: 1000 }, new m.K2Control());
      return { error: r.error, live: r.liveAfter };
    } finally { HTMLCanvasElement.prototype.getContext = orig; }
  });
  check('K2 途中で失敗しても、結果に失敗と出て、閉じていない検査の描画面は残らない', !!failRep.error && failRep.live === 0, { failRep });
  const big = await page.evaluate(async () => {
    const m = await import('/src/kcheck2.ts');
    const sc = window.__baseSc;
    const r = await m.runKDrawCheck({ scene: sc, style: new Uint8Array(0), dist: new Float32Array(0), palette: new Uint8Array(0), layers: new Uint8Array(0), background: [0, 0, 0], width: 200, height: 200, dpr: 1, fileBytes: 195 * 1024 * 1024 }, new m.K2Control());
    return { stopped: r.stopped, segs: r.views.length };
  });
  check('K2 200MB 近い図面（150MB 以上）では調べない', /当面行いません/.test(big.stopped ?? '') && big.segs === 0, { big });
  // 暫定の安全対策：原点から 1km（図面のデータ上の座標 1,000,000）を超える図面は順番の表を使わない。ちょうど 1km までは使う。マイナスも同じ
  const far = await page.evaluate(async () => {
    const kp = await import('/src/proto/kpull2.ts');
    const at = (v) => kp.kFarCheck({ bounds: { minX: 0, minY: 0, maxX: 10, maxY: 10, ...v } }).far;
    const m = await import('/src/kcheck2.ts');
    const sc = window.__baseSc;
    const run = async (shift, study = false) => {
      const b = sc.bounds;
      const r = await m.runKDrawCheck({ scene: { ...sc, bounds: { ...b, minX: b.minX + shift, maxX: b.maxX + shift } }, style: new Uint8Array(sc.lineColor.length), dist: new Float32Array(sc.lineColor.length), palette: new Uint8Array(256 * 4), layers: new Uint8Array(256).fill(1), background: [0, 0, 0], width: 200, height: 200, dpr: 1, fileBytes: 1000, study }, new m.K2Control());
      return { method: r.method, study: !!r.study, fallback: r.fallback ?? '', views: r.views.length, made: r.glMade, released: r.released, ratios: r.views.every((v) => Number.isFinite(v.ratio) && Number.isFinite(v.stepPx)), text: m.kDrawReportText(r, false).split('\n')[1], all: m.kDrawReportText(r, false) };
    };
    return {
      x999: at({ maxX: 999000 }), x1000: at({ maxX: 1000000 }), x1001: at({ maxX: 1001000 }), xJust: at({ maxX: 1000000.5 }),
      negX: at({ minX: -1001000 }), negY: at({ minY: -1001000 }), neg999: at({ minX: -999000, minY: -999000 }),
      // 原点から遠い所にある小さな図面（幅 10mm、x = 5km）
      smallFar: at({ minX: 5000000, maxX: 5000010 }),
      runFar: await run(2000000), runNear: await run(0), runStudy: await run(2000000, true),
    };
  });
  check('K2 調べるだけの比べ：1km を超える図面でも比べるが、使った描き方は「今」のまま（決まりは変えない）。見え方ごとに「座標÷見えている幅」と刻みの目安が出て、後片付けもする',
    far.runStudy.method === '今' && far.runStudy.study && far.runStudy.views > 0 && far.runStudy.ratios && far.runStudy.released
      && /使った描き方：今の描き方/.test(far.runStudy.text) && /調べるだけの比べ/.test(far.runStudy.all) && /・比 [\d.e+]+・刻み/.test(far.runStudy.all), { runStudy: { ...far.runStudy, all: far.runStudy.all.slice(0, 600) } });
  check('K2 1km 以内の比べにも「座標÷見えている幅」と刻みの目安が出る', far.runNear.ratios && !/調べるだけの比べ/.test(far.runNear.all), {});
  // シェーダの作り置き：別の描画面で作る時間を測り、終わったら閉じる。図面の表示はそのまま
  const sh = await page.evaluate(async () => {
    const m = await import('/src/kshader.ts');
    const r = await m.runShaderCheck();
    return { r, text: m.shaderReportText(r), drawn: !!window.__jww.scene && !window.__jww.renderer.isLost };
  });
  check('K3 シェーダの作り置きの検査：順番の表と今の描き方で、初めて・もう一度・描画面を作り直して・並行して作るを測り、後片付けし、図面の表示はそのまま',
    !sh.r.error && sh.r.table.first > 0 && sh.r.now.first > 0 && sh.r.released && sh.r.made >= 6 && sh.drawn && /シェーダの作り置きの検査/.test(sh.text), { r: sh.r });
  // 描き方を速くする試作 A3 の比べ：今の描き方と画素が同じ、後片付けをする、止められる、150MB 以上では調べない
  const a3 = await page.evaluate(async () => {
    const m = await import('/src/acheck.ts');
    const k = await import('/src/kcheck2.ts');
    const sc = window.__baseSc;
    const inp = (bytes) => ({ scene: sc, style: new Uint8Array(sc.lineColor.length), dist: new Float32Array(sc.lineColor.length), palette: new Uint8Array(256 * 4).fill(255), layers: new Uint8Array(256).fill(1), background: [0, 0, 0], width: 240, height: 320, dpr: 2, fileBytes: bytes, frames: 4 });
    const ok = await m.runA3Check(inp(1000), new k.K2Control());
    const c2 = new k.K2Control(); c2.stop('user');
    const stop = await m.runA3Check(inp(1000), c2);
    const big = await m.runA3Check(inp(200 * 1024 * 1024), new k.K2Control());
    const log = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').slice(-40).map((e) => e.s);
    return { ok, stop, big, text: m.a3ReportText(ok, false), log, drawn: !!window.__jww.scene && !window.__jww.renderer.isLost };
  });
  check('A3 比べ：6 つの操作と拡大鏡で今の描き方と画素が同じ（違う画素 0）、後片付けをして描画面が残らず、図面の表示はそのまま',
    !a3.ok.error && !a3.ok.stopped && a3.ok.gestures.length === 6 && a3.ok.gestures.every((g) => g.diff === 0 && g.compared > 0) && a3.ok.magnifier.diff === 0 && a3.ok.magnifier.compared === 4
      && a3.ok.released && a3.ok.liveAfter === 0 && a3.ok.glMade > 0 && a3.drawn && /■ A3 描き方の比べ/.test(a3.text) && a3.log.includes('a3-ok') && a3.log.includes('a3-free'),
    { gestures: a3.ok.gestures, magnifier: a3.ok.magnifier, released: a3.ok.released, cpuKB: a3.ok.cpuKB, error: a3.ok.error });
  check('A3 比べ：中止すると途中で止めて後片付けする。150MB 以上の図面では調べない（検査用のデータを作らない）',
    a3.stop.stopped === '中止を押した' && a3.stop.released && a3.stop.liveAfter === 0 && /150MB 以上/.test(a3.big.stopped ?? '') && a3.big.glMade === 0 && a3.log.includes('a3-stop'),
    { stop: a3.stop.stopped, big: a3.big.stopped });
  // 吸着の索引の比べ（確かめ用）：従来の索引と答えが同じ、切り替えを元に戻す、設定に書かない、止められる、150MB 以上では調べない、100MB 以上ではもう一度読まない
  const sc = await page.evaluate(async () => {
    const m = await import('/src/scheck.ts');
    const k = await import('/src/kcheck2.ts');
    const st = await import('/src/storage.ts');
    const sn = await import('/src/measure/snap.ts');
    const sc = window.__baseSc;
    const recents = await st.listRecent();
    const readFile = async () => st.loadRecent(recents[0].key);
    const devBefore = localStorage.getItem('jww-viewer:dev-stage5');
    const shown = window.__jww.scene;
    const ok = await m.runSnapCheck({ scene: sc, fileBytes: 1000, readFile, points: 12, repeats: 20 }, new k.K2Control());
    // 表示中の図面が本命の形なら、確かめ用の画面と同じにそれをそのまま使う形も（もう一度読まない）
    const okShown = shown !== sc ? await m.runSnapCheck({ scene: sc, lazyScene: shown, fileBytes: 1000, readFile, points: 12, repeats: 20 }, new k.K2Control()) : null;
    const c2 = new k.K2Control(); c2.stop('user');
    const stop = await m.runSnapCheck({ scene: sc, fileBytes: 1000, readFile, points: 12, repeats: 20 }, c2);
    const mid = await m.runSnapCheck({ scene: sc, fileBytes: 120 * 1024 * 1024, readFile, points: 12, repeats: 20 }, new k.K2Control());
    const big = await m.runSnapCheck({ scene: sc, fileBytes: 200 * 1024 * 1024, readFile, points: 12, repeats: 20 }, new k.K2Control());
    const log = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').slice(-60).map((e) => e.s);
    return { ok, stop, mid, big, table: { ...sn.snapTable }, devBefore, devAfter: localStorage.getItem('jww-viewer:dev-stage5'), text: m.snapReportText(ok, false), log,
      kept: window.__jww.scene === shown && !!window.__jww.snapIndex, okShown, shownLazy: shown !== sc };
  });
  check('S1 吸着の索引の比べ：5 つの索引（今・3-1・第2段階・第2段階＋3-1・第2段階＋3-1＋3-2）で従来の索引と答えが同じ（違った答え 0）、円を 1 件にした索引がある',
    !sc.ok.error && !sc.ok.stopped && sc.ok.indexes.length === 5 && sc.ok.indexes.slice(1).every((x) => x.diff === 0 && x.compared > 0) && sc.ok.indexes[4].curveItems > 0 && sc.ok.lazyCurves > 0 && /■ 吸着の索引の比べ/.test(sc.text),
    { indexes: sc.ok.indexes.map((x) => [x.label, x.diff, x.compared, x.curveItems]), skipped: sc.ok.skippedLazy, error: sc.ok.error });
  check('S1 吸着の索引の比べ：円を何度作り直しても同じ値で、今の形の線分とも同じ',
    sc.ok.regen && sc.ok.regen.curves > 0 && sc.ok.regen.unstable === 0 && sc.ok.regen.vsStored === 0 && sc.ok.regen.viaPoint === 0, { regen: sc.ok.regen });
  check('S1 吸着の索引の比べのあと、ふだんの吸着の切り替えは元のまま・開発用の設定に何も書かない・図面と索引はそのまま',
    sc.ok.restored && sc.stop.restored && sc.mid.restored && sc.table.levels === USUAL_ON && sc.table.curves === USUAL_ON && sc.devBefore === null && sc.devAfter === null && sc.kept, { table: sc.table, dev: [sc.devBefore, sc.devAfter] });
  check('S1 表示中の図面が本命の形なら、それをそのまま使って比べ（もう一度読まない）、答えは同じ',
    USUAL_ON ? !!sc.okShown && !sc.okShown.error && sc.okShown.lazyFromShown && sc.okShown.indexes.length === 5 && sc.okShown.indexes.slice(1).every((x) => x.diff === 0 && x.compared > 0) && !!sc.okShown.regen && sc.okShown.regen.vsStored === 0
      : sc.okShown === null, { shown: sc.okShown && { from: sc.okShown.lazyFromShown, idx: sc.okShown.indexes.map((x) => [x.label, x.diff, x.compared]), err: sc.okShown.error } });
  check('S1 中止すると止める。100MB 以上はもう一度読む比べをしない。150MB 以上の図面では調べない',
    sc.stop.stopped === '中止を押した' && sc.mid.indexes.length === 2 && /100MB 未満だけ/.test(sc.mid.skippedLazy ?? '') && /150MB 以上/.test(sc.big.stopped ?? '') && sc.big.indexes.length === 0,
    { stop: sc.stop.stopped, mid: [sc.mid.indexes.length, sc.mid.skippedLazy], big: sc.big.stopped });
  check('S1 段階の記録に、吸着の比べの始め・途中・終わり・中断・後片付けが入る（途中は続けて来たら最後の 1 件だけ）',
    ['sc', 'sc-step', 'sc-ok', 'sc-stop', 'sc-free'].every((x) => sc.log.includes(x)) && sc.log.filter((x) => x === 'sc-step').length <= 4, { log: sc.log.filter((x) => x.startsWith('sc')).join(' ') });
  // 描き方の使い分けと全体表示の作り置き（確かめ用）：今と画素が同じ、状態が変わったら古い絵を使わない、後片付け、止められる、150MB 以上では調べない
  const dc = await page.evaluate(async () => {
    const m = await import('/src/dcheck.ts');
    const k = await import('/src/kcheck2.ts');
    const sc = window.__baseSc;
    const inp = (bytes) => ({ scene: sc, style: new Uint8Array(sc.lineColor.length), dist: new Float32Array(sc.lineColor.length), palette: new Uint8Array(256 * 4).fill(255), layers: new Uint8Array(256).fill(1), background: [0, 0, 0], width: 240, height: 320, dpr: 2, fileBytes: bytes, frames: 4 });
    const ok = await m.runDrawCheck(inp(1000), new k.K2Control());
    const c2 = new k.K2Control(); c2.stop('user');
    const stop = await m.runDrawCheck(inp(1000), c2);
    const big = await m.runDrawCheck(inp(200 * 1024 * 1024), new k.K2Control());
    // D-139：確かめ用の画面と同じに、今の分けて作る形（A）と D も比べる（C は渡しても比べない）
    const vr = await m.runDrawCheck({ ...inp(1000), variants: ['A', 'C', 'D'] }, new k.K2Control());
    const vtext = m.drawReportText(vr, false);
    const log = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').slice(-60).map((e) => e.s);
    return { ok, stop, big, vr, vtext, text: m.drawReportText(ok, false), log, drawn: !!window.__jww.scene && !window.__jww.renderer.isLost && window.__jww.renderer.lineHook === null,
      dev: localStorage.getItem('jww-viewer:dev-stage5') };
  });
  check('D1 描き方の比べ：9 つの操作で A3・詰めた写し・使い分け・分けて作る（D-135 の試作）が今の描き方と画素が同じ、拡大鏡も同じ',
    !dc.ok.error && !dc.ok.stopped && dc.ok.gestures.length === 9 && dc.ok.gestures.every((g) => [g.a3, g.copy, g.select, g.sliced].every((x) => x.diff === 0 && x.compared > 0)) && dc.ok.magnifier.diff === 0 && dc.ok.magnifier.compared === 4,
    { gestures: dc.ok.gestures.map((g) => [g.label, g.a3.diff, g.copy.diff, g.select.diff]), error: dc.ok.error });
  check('D1 分けて作る（D-136）：作りかけ・古い写しを使ったこま 0、出来上がった写しを使ったこまは毎こま画素が同じ、止めたら出来上がって画素が同じ、拡大鏡も同じ',
    dc.ok.gestures.every((g) => g.sliced.stale === 0 && g.sliced.usedDiff === 0 && g.sliced.usedCompared === g.sliced.used && g.sliced.stop.diff === 0 && (!g.sliced.stop.pending || g.sliced.stop.done)
      && g.sliced.starts >= g.sliced.done && g.sliced.rebuildFrame.max >= g.sliced.rebuild.max)
      && dc.ok.magnifierSliced.diff === 0 && dc.ok.magnifierSliced.compared >= 4 && /始めた \d+・出来上がった \d+・取りやめた \d+/.test(dc.text) && /拡大鏡（分けて作る）/.test(dc.text),
    { gestures: dc.ok.gestures.map((g) => [g.label, g.sliced.stale, g.sliced.used, g.sliced.usedDiff, g.sliced.starts, g.sliced.done, g.sliced.cancels, g.sliced.stop]), mag: dc.ok.magnifierSliced });
  check('D1 分けて作る（D-136）：次を作り始めたら古い写しを使わず、作りかけ・取りやめたあとも使わず、出来上がったら使って今と画素が同じ。回数は始めた・出来上がった・取りやめたを分けて数える',
    !!dc.ok.sliceStale && dc.ok.sliceStale.ran && dc.ok.sliceStale.firstCovers && dc.ok.sliceStale.oldRefused && dc.ok.sliceStale.pendingRefused && dc.ok.sliceStale.cancelRefused
      && dc.ok.sliceStale.finalCovers && dc.ok.sliceStale.finalDiff === 0 && dc.ok.sliceStale.counts.starts === 3 && dc.ok.sliceStale.counts.done === 2 && dc.ok.sliceStale.counts.cancels === 1,
    { stale: dc.ok.sliceStale });
  check('D1v 確かめ用の画面の描き方の比べ（D-139）：ふだんの比べに加えて、操作ごとに A（今の分けて作る形）と D を比べ（C は比べない）、画素が同じ・作りかけや古い写しを使わない・止めたら出来上がる・拡大鏡も同じ、結果に回数・無駄・止めてからの時間・表の量が出る',
    !dc.vr.error && !dc.vr.stopped && dc.vr.gestures.length === 9 && dc.vr.variants?.length === 9
      && dc.vr.variants.every((g) => g.list.map((v) => v.key).join() === 'A,D' && g.list.every((v) => v.method.diff === 0 && v.method.compared > 0 && v.usedDiff === 0 && v.stale === 0 && v.stop.diff === 0 && (!v.stop.pending || v.stop.done) && v.starts >= v.done))
      && dc.vr.magnifierSplit?.diff === 0 && dc.vr.magnifierSplit.compared >= 4 && dc.vr.released && dc.vr.liveAfter === 0 && dc.vr.glMade === dc.vr.glFreed
      && /D-139：A＝今の分けて作る形/.test(dc.vtext) && /取りやめで無駄になった作業/.test(dc.vtext) && /KB、数えた量/.test(dc.vtext) && /止めたあと/.test(dc.vtext) && !/ C 範囲も分ける＋広めに作る/.test(dc.vtext)
      // D-142 3：A／D の行は 0 の欄（取りやめた・写す形で作れた・選んで作れなかった・無駄になった作業）を省き、違う画素・古い写し・止めたあとは 0 でも出す
      && dc.vtext.split('\n').filter((l) => /^  [AD] /.test(l)).every((l) => !/取りやめた 0|写す形で作れた 0|選んで作れなかった 0|無駄になった作業 0/.test(l) && /今と違う画素 \d+/.test(l) && /作りかけや古い写しを使ったこま \d+/.test(l) && /止めたあと/.test(l))
      && /0 の欄（取りやめた・写す形で作れた・選んで作れなかった・取りやめで無駄になった作業）は省いた/.test(dc.vtext),
    { variants: dc.vr.variants?.map((g) => [g.label, g.list.map((v) => [v.key, v.method.diff, v.usedDiff, v.stale, v.stop])]), mag: dc.vr.magnifierSplit, err: dc.vr.error, stopped: dc.vr.stopped });
  check('D1 全体表示の作り置き：同じ表示なら今と同じ絵。位置・倍率・レイヤ・線色・画面の大きさ・背景・図面が変わったら古い絵を使わない、手放したあとも使わない',
    dc.ok.full && dc.ok.full.diff === 0 && dc.ok.full.blitError === 0 && dc.ok.full.changes.length === 7 && dc.ok.full.changes.every((c) => c.refused && c.diff === 0) && dc.ok.full.releasedRefused,
    { full: dc.ok.full && { diff: dc.ok.full.diff, changes: dc.ok.full.changes, rel: dc.ok.full.releasedRefused } });
  check('D1 描き方の比べのあと：後片付けして描画面が残らず、普段の描画・設定はそのまま',
    dc.ok.released && dc.ok.liveAfter === 0 && dc.ok.glMade > 0 && dc.ok.glMade === dc.ok.glFreed && dc.drawn && dc.dev === null && /■ 描き方の使い分けと全体表示の作り置き/.test(dc.text),
    { released: dc.ok.released, made: dc.ok.glMade, freed: dc.ok.glFreed, live: dc.ok.liveAfter });
  check('D1 中止すると止めて後片付けする。150MB 以上の図面では調べない（検査用のデータを作らない）',
    dc.stop.stopped === '中止を押した' && dc.stop.released && dc.stop.liveAfter === 0 && /150MB 以上/.test(dc.big.stopped ?? '') && dc.big.glMade === 0,
    { stop: dc.stop.stopped, big: dc.big.stopped });
  check('D1 段階の記録に、描き方の比べの始め・途中・終わり・中断・後片付けが入る（途中は続けて来たら最後の 1 件だけ）',
    ['dc', 'dc-step', 'dc-ok', 'dc-stop', 'dc-free'].every((x) => dc.log.includes(x)) && dc.log.filter((x) => x === 'dc-step').length <= 3, { log: dc.log.filter((x) => x.startsWith('dc')).join(' ') });
  check('K2 1km の判定：999m・ちょうど1km は使う、1001m・1km を少しでも超える・マイナス側・遠くの小さな図面は使わない',
    !far.x999 && !far.x1000 && far.x1001 && far.xJust && far.negX && far.negY && !far.neg999 && far.smallFar, { far });
  check('K2 1km を超える図面の検査は「今の描き方」と理由を出し、比べず、検査用のデータも作らない',
    far.runFar.method === '今' && /1km を超える/.test(far.runFar.fallback) && far.runFar.views === 0 && far.runFar.made === 0 && /使った描き方：今の描き方/.test(far.runFar.text) && /比べる検査はしていません/.test(far.runFar.all) && !/要確認/.test(far.runFar.all), { runFar: far.runFar });
  check('K2 1km 以内の図面の検査は「順番の表」を使ったと出る', far.runNear.method === '表' && far.runNear.views > 0 && /使った描き方：順番の表/.test(far.runNear.text), { runNear: far.runNear });
  // 途中で切れた円（線分の上限で途中までしか入らなかった円）は線分のまま描き、その数を数える
  const part = await page.evaluate(async () => {
    const kp = await import('/src/proto/kpull2.ts');
    const sc = window.__baseSc;
    const full = kp.packPull(sc, { bigRadius: 1e9, minSegs: 4, anchorL: 100, smallR: 0 });
    const cl = Uint32Array.from(sc.curveLines);
    let k = -1;
    for (let j = 0; j < cl.length / 2; j++) if (cl[j * 2 + 1] >= 8) { k = j; break; }
    cl[k * 2 + 1] -= 3;
    const cut = kp.packPull({ ...sc, curveLines: cl }, { bigRadius: 1e9, minSegs: 4, anchorL: 100, smallR: 0 });
    return { k, full: [full.n, full.partialKept], cut: [cut.n, cut.partialKept] };
  });
  check('K2 途中で切れた円は順番の表に入れず線分のまま描き、その数を結果に出す', part.k >= 0 && part.full[1] === 0 && part.cut[1] === 1 && part.cut[0] === part.full[0] - 1, { part });
  // 検査の記録：始め・途中・終わり・中断・後片付けが段階の記録に入る
  const k2seq = await page.evaluate(() => JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').map((e) => e.s).filter((x) => x.startsWith('k2')));
  check('K2 段階の記録に、検査の始め・途中・終わり・中断・後片付けが入る',
    ['k2', 'k2-step', 'k2-ok', 'k2-stop', 'k2-free'].every((x) => k2seq.includes(x)), { k2seq: k2seq.slice(-12).join(' ') });
  await page.click('#btn-info-close');
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => ({ lost: window.__jww.renderer.isLost, scene: !!window.__jww.scene, hook: window.__jww.renderer.lineHook, style: window.__jww.scene.lineStyle.length, dist: window.__jww.scene.lineDist.length }));
  check('K2 検査のあとも、普段の描画はそのまま（描画面は別・線の描き方の差し替えなし・図面の線種の配列も書き換えない）',
    !after.lost && after.hook === null && after.scene && after.style === k2Before.style && after.dist === k2Before.dist, { after, k2Before });
  // 破線のある図面（a-ruishin：破線 11 本）。普段の描画が線種を詰めて持っていても、広げた線種で比べる
  await page.setInputFiles('#file', path.join(samplesDir, 'a-ruishin.jww'));
  await opened('a-ruishin.jww');
  const packed = await page.evaluate(() => window.__jww.scene.lineStyle.length);
  await page.click('#btn-info');
  const kd = await k2Run();
  // A3 の比べもボタンから：終わったら結果をコピーできる
  await page.click('#btn-check-a3');
  await page.waitForFunction(() => !document.querySelector('#btn-check-a3')?.disabled && /比べ終わりました|止めました|調べられません/.test(document.querySelector('#check-result')?.textContent ?? ''), null, { timeout: 600000 });
  const a3say = await page.evaluate(() => document.querySelector('#check-result')?.textContent ?? '');
  const a3n = await page.evaluate(() => window.__copied.length);
  await page.click('#btn-check-a3-copy');
  await page.waitForFunction((m) => window.__copied.length > m, a3n, { timeout: 10000 }).catch(() => {});
  const a3copied = await page.evaluate(() => window.__copied[window.__copied.length - 1] ?? '');
  check('A3 比べ：ボタンで比べ、今と違う画素 0、後片付け済み、結果をコピーできる（破線のある図面）',
    /今と違う画素 0・後片付け 済み/.test(a3say) && /■ A3 描き方の比べ/.test(a3copied) && /版: /.test(a3copied), { a3say, head: a3copied.slice(0, 300) });
  // 吸着の比べと描き方の比べもボタンから：終わったら結果をコピーできる
  for (const [id, head] of [['snap', '■ 吸着の索引の比べ'], ['draw', '■ 描き方の使い分けと全体表示の作り置き']]) {
    await page.click(`#btn-check-${id}`);
    await page.waitForFunction((i) => !document.querySelector(`#btn-check-${i}`)?.disabled && /比べ終わりました|止めました|調べられません/.test(document.querySelector('#check-result')?.textContent ?? ''), id, { timeout: 900000 });
    const say = await page.evaluate(() => document.querySelector('#check-result')?.textContent ?? '');
    // 9,000 字を超えたら分けてコピーする（D-142 3）：全部の分を集めて、頭と終わりの行を除いてつなぐ
    const got = [];
    for (let k = 0, n = 1; k < n; k++) {
      const n0 = await page.evaluate(() => window.__copied.length);
      await page.click(`#btn-check-${id}-copy`);
      await page.waitForFunction((m) => window.__copied.length > m, n0, { timeout: 10000 }).catch(() => {});
      got.push(await page.evaluate(() => window.__copied[window.__copied.length - 1] ?? ''));
      const m = /^【1\/(\d+)】/.exec(got[0]);
      n = m ? Number(m[1]) : 1;
    }
    const copied = got.length === 1 ? got[0] : got.map((p, i) => p.split('\n').slice(1, i + 1 < got.length ? -1 : undefined).join('\n')).join('\n');
    const pointsOk = id === 'snap' ? /^■ 要点（合否に要る所。くわしくは下）\n- 吸着：比べ終わった・従来の索引と違った答え 0・円の作り直しで違った値 /.test(copied) && /  後片付け：検査の索引と写しを捨てた・切り替えは元のまま/.test(copied)
      : /^■ 要点（合否に要る所。くわしくは下）\n- 描き方：比べ終わった・今の描き方と違う画素 0・古い絵や作りかけを使ってしまった所 0・後片付け 済み/.test(copied) && /分けて作る形（操作ごとのこまの 95%／最大/.test(copied);
    check(`${id === 'snap' ? 'S2b 吸着' : 'D2b 描き方'}の比べのコピー（D-142 3）：要点が先頭、9,000 字以内ずつ、分けたら各分に【k/n】と同じ結果番号`,
      pointsOk && got.every((p) => p.length <= 9000) && (got.length === 1 || got.every((p, i) => p.startsWith(`【${i + 1}/${got.length}】`) && p.split('\n')[0].split('・結果番号 ')[1] === got[0].split('\n')[0].split('・結果番号 ')[1])),
      { n: got.length, lens: got.map((p) => p.length), head: copied.slice(0, 400) });
    check(id === 'snap' ? 'S2 吸着の比べ：ボタンで比べ、違った答え 0、結果をコピーでき、図面の名前は入らない' : 'D2 描き方の比べ：ボタンで比べ、今と違う画素 0・古い絵を使ってしまった所 0・後片付け済み、結果をコピーでき、図面の名前は入らない',
      (id === 'snap' ? /比べ終わりました（従来の索引と違った答え 0・/.test(say) : /今と違う画素 0・古い絵を使ってしまった所 0・後片付け 済み/.test(say)) && copied.includes(head) && /版: /.test(copied) && !/ruishin|synth|\.jww/.test(copied),
      { say, head: copied.slice(0, 300) });
  }
  await page.click('#btn-info-close');
  check('K2 普段の描画が線種を詰めていても、広げた線種で比べる（破線 11 本が入る）', /線分 90（破線 11）/.test(kd.text), { packed, line: kd.text.split('\n').find((l) => /破線 /.test(l)) });
  // 検査の途中で強制終了したとき（ここでは読み込み直しで代わりにする）：次の起動で「検査中に終わった」と分かり、普段の読み込み中の印は付かない
  await page.setInputFiles('#file', path.join(samplesDir, 'b-synth.jww'));
  await opened('b-synth.jww');
  await page.click('#btn-info');
  await page.click('#btn-check-k2');
  await page.waitForFunction(() => /画素を比べています（2\//.test(document.querySelector('#check-result')?.textContent ?? ''), null, { timeout: 120000 });
  await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  const crash = await page.evaluate(() => {
    const list = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]');
    const lastLaunch = list.filter((e) => e.s === 'launch').pop();
    return { k2: list.some((e) => e.s === 'launch-k2' && e.l === lastLaunch.l), launchA: lastLaunch.a, tail: list.slice(-8).map((e) => `${e.l}:${e.s}`).join(' ') };
  });
  check('K2 検査の途中で終わると、次の起動で「検査中に終わった」と記録し、普段の読み込み中の印（a=1）は付けない', crash.k2 && crash.launchA === 0, { crash });
  // 吸着の比べの途中で終わったときも、次の起動で「検査中に終わった」と分かる
  await page.setInputFiles('#file', path.join(samplesDir, 'b-synth.jww'));
  await opened('b-synth.jww');
  await page.click('#btn-info');
  await page.click('#btn-check-snap');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').slice(-1)[0]?.s === 'sc-step', null, { timeout: 120000 });
  await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  const crash2 = await page.evaluate(() => {
    const list = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]');
    const lastLaunch = list.filter((e) => e.s === 'launch').pop();
    return { k2: list.some((e) => e.s === 'launch-k2' && e.l === lastLaunch.l), launchA: lastLaunch.a, dev: localStorage.getItem('jww-viewer:dev-stage5'), tail: list.slice(-8).map((e) => `${e.l}:${e.s}`).join(' ') };
  });
  check('S3 吸着の比べの途中で終わると、次の起動で「検査中に終わった」と記録し、開発用の設定は空のまま（次の起動はふだんどおり）', crash2.k2 && crash2.launchA === 0 && crash2.dev === null, { crash2 });
}

// ---------- 段階5-14：読み込み中の「ミテハカール」と案内文 ----------
{
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  const watch = () => page.evaluate(() => {
    window.__lt = [];
    const lt = document.getElementById('loading-text'), lo = document.getElementById('loading');
    window.__ltObs?.disconnect();
    window.__ltObs = new MutationObserver(() => window.__lt.push(lo.classList.contains('hidden') ? '(隠れた)' : lt.textContent));
    window.__ltObs.observe(lo, { attributes: true, subtree: true, childList: true, characterData: true });
  });
  const seen = () => page.evaluate(() => window.__lt.filter((x, i, a) => x !== a[i - 1]));
  await watch();
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await page.waitForFunction(() => document.getElementById('loading').classList.contains('hidden'), null, { timeout: 30000 });
  const seq = await seen();
  check('W1 案内文が「ファイルを読み込み中…」→「図面データを解析中…」→「計測機能を準備中…」→「図面を表示中…」の順に替わり、終わると消える。割合（%）は出さない',
    JSON.stringify(seq) === JSON.stringify(['ファイルを読み込み中…', '図面データを解析中…', '計測機能を準備中…', '図面を表示中…', '(隠れた)']) && !seq.some((x) => /[%％]/.test(x)), { seq });
  // 動きと色（読み込み中の幕を一時的に出して調べ、すぐ隠す）
  const wave = await page.evaluate(() => {
    const lo = document.getElementById('loading');
    lo.classList.remove('hidden');
    const chs = [...document.querySelectorAll('#loading .mh-ch')];
    const r = {
      text: chs.map((c) => c.querySelector('.mh-k').textContent).join(''),
      tint: chs.map((c) => getComputedStyle(c.querySelector('.mh-c')).color),
      black: chs.map((c) => getComputedStyle(c.querySelector('.mh-k')).color),
      size: getComputedStyle(chs[0]).fontSize, weight: getComputedStyle(chs[0]).fontWeight,
      jump: chs.map((c) => { const a = c.getAnimations()[0]; const t = a?.effect.getTiming(); return a && { name: a.animationName, dur: t.duration, delay: t.delay, it: t.iterations, state: a.playState, up: a.effect.getKeyframes().some((k) => /translateY\(-11px\)/.test(k.transform ?? '')) }; }),
      tintAnim: chs.map((c) => { const a = c.querySelector('.mh-c').getAnimations()[0]; const t = a?.effect.getTiming(); return a && { name: a.animationName, dur: t.duration, delay: t.delay, top: a.effect.getKeyframes().some((k) => k.opacity === '1') }; }),
      illust: document.querySelectorAll('#loading img, #loading svg, #loading .spinner').length,
    };
    lo.classList.add('hidden');
    r.afterHide = chs.reduce((s, c) => s + c.getAnimations().length + c.querySelector('.mh-c').getAnimations().length, 0);
    return r;
  });
  const want = ['rgb(224, 90, 84)', 'rgb(227, 161, 58)', 'rgb(120, 172, 103)', 'rgb(53, 159, 166)', 'rgb(80, 141, 212)', 'rgb(164, 123, 200)'];
  check('W2 「ミテハカール」の 6 文字が、黒い字から順に（0.16 秒ずつずらして、2.1 秒ごとに繰り返し）11px 跳ね、跳ねている間だけ指定の色になる。27px・太字。イラストは使わない',
    wave.text === 'ミテハカール' && JSON.stringify(wave.tint) === JSON.stringify(want) && wave.black.every((c) => c === 'rgb(17, 17, 17)') && wave.size === '27px' && Number(wave.weight) >= 700
      && wave.jump.every((a, i) => a && a.name === 'mh-jump' && a.dur === 2100 && Math.abs(a.delay - i * 160) < 1 && a.it === Infinity && a.state === 'running' && a.up)
      && wave.tintAnim.every((a, i) => a && a.name === 'mh-tint' && a.dur === 2100 && Math.abs(a.delay - i * 160) < 1 && a.top) && wave.illust === 0,
    { wave });
  check('W2 読み込みの幕を隠すと、動きも止まる（隠れたまま動き続けない）', wave.afterHide === 0, { afterHide: wave.afterHide });
  // 縦向き・横向きで真ん中
  const center = async () => page.evaluate(() => {
    const lo = document.getElementById('loading');
    lo.classList.remove('hidden');
    const b = document.querySelector('#loading .loading-card').getBoundingClientRect();
    lo.classList.add('hidden');
    return { dx: Math.abs(b.left + b.width / 2 - innerWidth / 2), dy: Math.abs(b.top + b.height / 2 - innerHeight / 2), w: b.width, vw: innerWidth };
  });
  const vp = page.viewportSize();
  const portrait = await center();
  await page.setViewportSize({ width: vp.height, height: vp.width });
  await page.waitForTimeout(300);
  const landscape = await center();
  await page.setViewportSize(vp);
  await page.waitForTimeout(300);
  check('W3 縦向き・横向きのどちらでも、画面の真ん中に出て、はみ出さない', [portrait, landscape].every((c) => c.dx <= 1 && c.dy <= 1 && c.w < c.vw), { portrait, landscape });
  // 失敗したとき・途中でほかの図面に替えたとき
  await watch();
  await page.setInputFiles('#file', broken);
  const failSaid = await hintHas(/読み込めませんでした/);
  await page.waitForFunction(() => !window.__jww.active, null, { timeout: 30000 });
  const failHidden = await page.evaluate(() => document.getElementById('loading').classList.contains('hidden'));
  check('W4 開けなかったときは、読み込み中の表示が残らない（知らせは出る）', failSaid && failHidden, { failSaid, failHidden, seq: await seen() });
  await watch();
  await page.setInputFiles('#file', fileB);
  await page.waitForFunction(() => /解析中|準備中|表示中/.test(document.getElementById('loading-text').textContent) && !document.getElementById('loading').classList.contains('hidden'), null, { timeout: 30000 });
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
  await page.waitForTimeout(500);
  const swap = await page.evaluate(() => ({ hidden: document.getElementById('loading').classList.contains('hidden'), title: document.getElementById('title').textContent, scene: !!window.__jww.scene }));
  check('W4 読み込み中にほかの図面を開くと、前の読み込みは止まり、次の図面が出て、読み込み中の表示は残らない', swap.hidden && swap.title === 'a-ruishin.jww' && swap.scene, { swap, seq: await seen() });
}

// ---------- 最後：設定は消えていない ----------
{
  const after = await page.evaluate(() => [localStorage.getItem('jww-viewer:display'), localStorage.getItem('jww-viewer:measure')]);
  check('端末ごとの設定（背景・計測の好み）は最後まで消えない', JSON.stringify(after) === JSON.stringify(settingsBefore), { after });
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ results, errors: errors.filter((e) => !/読み込めませんでした|Failed to load resource/.test(e)), 失敗: failed.length }, null, 2));
await browser.close();
await srv.close();
process.exit(failed.length ? 1 : 0);
