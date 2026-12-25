// I-105（D-163）：図面を続けて選んだら、利用者が最後に選んだ図面が開く。古い読み出し・読み込み・出し直しが新しい選択を上書きしない。
//   node tools/e2e-pick-latest.mjs        （samples/ の .jww を 3 つ使う）
// 1. 開けないファイルを選んですぐ別の図面を選ぶ（e2e-stage5 の G5 と同じ操作）を前の図面を手放す設定で 6 回：毎回あとの図面が開き、前の図面に戻らない
// 2. 選んだファイルの読み出しが遅いあいだに別のファイルを選ぶ：あとのファイルだけが開く（先のファイルは読み込まない）
// 3. 3 つ続けて選ぶ（1 つ目の読み出しが遅い）：3 つ目だけが開く
// 4. 最近の図面の読み出しが遅いあいだにファイルを選ぶ：選んだファイルが開く／ファイルの読み出し中に最近の図面を押す：押した図面が開く
// 5. 最近の図面の同じ行を続けて押す：読み出しも読み込みも 1 回だけ（同じ図面を二重に読み出さない）
// 6. 開けなかったので前の図面を出し直している途中に別の図面を選ぶ：選んだ図面が開き、そのあと前の図面に戻らない
// 図面の名前や中身は結果に出さない
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { startServer } from './serve.mjs';
import { samplesDir } from './samples.mjs';

const srv = await startServer({ port: 5361, host: false, quiet: true });
const samples = fs.readdirSync(samplesDir).filter((f) => f.endsWith('.jww')).sort();
if (samples.length < 3) throw new Error('samples/ に .jww が 3 つ以上必要です');
const [fileA, fileB, fileC] = samples.slice(0, 3).map((f) => path.join(samplesDir, f));
const [nameA, nameB, nameC] = [fileA, fileB, fileC].map((f) => path.basename(f));
const broken = { name: 'broken.jww', mimeType: 'application/octet-stream', buffer: fs.readFileSync(fileB).subarray(0, 4000) };

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('crash', () => errors.push('crash'));
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};

const settled = (name, ms = 30000) => page.waitForFunction((n) => document.getElementById('title')?.textContent === n && !window.__jww.active
  && document.getElementById('loading').classList.contains('hidden'), name, { timeout: ms }).then(() => true, () => false);
const state = () => page.evaluate(() => ({
  title: document.getElementById('title')?.textContent, scene: !!window.__jww.scene, active: !!window.__jww.active,
  loading: !document.getElementById('loading').classList.contains('hidden'), released: !!window.__jww.released,
  hint: document.getElementById('hint').textContent, loads: window.__loads ?? null,
}));
/** app.load を数える */
const countLoads = () => page.evaluate(() => {
  const app = window.__jww;
  if (!app.__origLoad) app.__origLoad = app.load.bind(app);
  window.__loads = [];
  app.load = (buf, name, ...rest) => { window.__loads.push(name); return app.__origLoad(buf, name, ...rest); };
});
/** 名前が name の選んだファイルの読み出し（中身の全部）を止める。window.__releaseFile() で届ける */
const holdFile = (name) => page.evaluate((n) => {
  if (!window.__origFileAB) window.__origFileAB = File.prototype.arrayBuffer;
  const orig = window.__origFileAB;
  window.__releaseFile = null;
  File.prototype.arrayBuffer = function () {
    if (this.name !== n) return orig.call(this);
    return new Promise((res, rej) => {
      window.__releaseFile = () => orig.call(this).then(res, rej);
      window.__failFile = () => rej(new DOMException('読み出しの失敗', 'NotReadableError'));
    });
  };
}, name);
const unholdFile = () => page.evaluate(() => { if (window.__origFileAB) File.prototype.arrayBuffer = window.__origFileAB; });
/** 図面の解析（ワーカーへの受け渡し）を止める。window.__releaseParse() で渡す。読み込みは始まったまま、終わりも失敗もしない */
const holdParse = () => page.evaluate(() => {
  const proto = Worker.prototype;
  if (!window.__origPost) window.__origPost = proto.postMessage;
  const orig = window.__origPost;
  window.__heldPosts = [];
  proto.postMessage = function (...a) { window.__heldPosts.push(() => orig.apply(this, a)); };
  window.__releaseParse = () => { proto.postMessage = orig; const h = window.__heldPosts; window.__heldPosts = []; for (const f of h) f(); return h.length; };
});
/** 端末の写しの読み出しを止める（key が無ければ全部）。window.__releaseGet() で届ける。数も数える */
const holdGet = () => page.evaluate(() => {
  const proto = IDBObjectStore.prototype;
  if (!window.__origGet) window.__origGet = proto.get;
  const orig = window.__origGet;
  window.__gets = 0;
  window.__heldGets = [];
  window.__releaseGet = () => { const h = window.__heldGets; window.__heldGets = []; for (const f of h) f(); };
  proto.get = function (...a) {
    if (this.name !== 'recent-data') return orig.apply(this, a);
    window.__gets++;
    const req = orig.apply(this, a);
    // 結果の知らせ（onsuccess）を、届けると言うまで遅らせる
    const wrap = { result: undefined, error: null, onsuccess: null, onerror: null };
    req.onsuccess = () => { wrap.result = req.result; window.__heldGets.push(() => wrap.onsuccess?.({ target: wrap })); };
    req.onerror = () => { wrap.error = req.error; window.__heldGets.push(() => wrap.onerror?.({ target: wrap })); };
    return wrap;
  };
});
const unholdGet = () => page.evaluate(() => { if (window.__origGet) IDBObjectStore.prototype.get = window.__origGet; });
const stages = () => page.evaluate(async () => (await import('/src/stagelog.ts')).stageEntries().map((e) => e.s));
const keyOf = (name) => page.evaluate((n) => window.__jww.recent.find((r) => r.name === n)?.key, name);
const openList = async () => {
  await page.evaluate(() => document.getElementById('btn-open').click());
  await page.waitForFunction(() => !document.getElementById('files-panel').classList.contains('hidden'));
};
const clickRow = (key, times = 1) => page.evaluate(([k, n]) => {
  const btn = document.querySelector(`#recent-list [data-open="${k.replace(/["\\]/g, '\\$&')}"]`);
  if (!btn) return false;
  for (let i = 0; i < n; i++) btn.click();
  return true;
}, [key, times]);

await page.goto(srv.url, { waitUntil: 'networkidle' });
await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'networkidle' });
// 3 つとも一度開いて、最近の一覧（端末の写し）に入れておく
for (const [f, n] of [[fileC, nameC], [fileB, nameB], [fileA, nameA]]) {
  await page.setInputFiles('#file', f);
  check(`準備：${n === nameA ? 'A' : n === nameB ? 'B' : 'C'} を開ける`, await settled(n, 60000));
}
await page.waitForFunction(() => window.__jww.recent.length >= 3, null, { timeout: 15000 });

// 1. 開けないファイル → すぐ別の図面（前の図面を手放す設定）
await page.evaluate(() => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ releaseMinBytes: 0 })));
{
  let good = 0;
  const bad = [];
  for (let k = 0; k < 6; k++) {
    const next = k % 2 === 0 ? fileB : fileA, nn = path.basename(next);
    await page.setInputFiles('#file', broken);
    await page.setInputFiles('#file', next);
    const ok = await settled(nn);
    await page.waitForTimeout(800);
    const s = await state();
    if (ok && s.title === nn && s.scene && !s.released && !/前の図面に戻しました/.test(s.hint)) good++;
    else bad.push({ k, ok, title: s.title === nameA ? 'A' : s.title === nameB ? 'B' : s.title, released: s.released, loading: s.loading, st: (await stages()).slice(-30).join(' ') });
    if (!ok) await settled(nameA, 10000);
  }
  check('1 開けないファイルを選んですぐ別の図面を選ぶ（前の図面を手放す設定）：6 回とも、あとの図面が開き前の図面に戻らない', good === 6, bad);
}
await page.evaluate(() => localStorage.removeItem('jww-viewer:dev-stage5'));
await settled(nameA, 10000).then(async (ok) => { if (!ok) { await page.setInputFiles('#file', fileA); await settled(nameA); } });

// 2. 読み出しが遅いあいだに別のファイル
{
  await countLoads();
  await holdFile(nameB);
  await page.setInputFiles('#file', fileB);
  await page.waitForFunction(() => typeof window.__releaseFile === 'function', null, { timeout: 10000 });
  await page.setInputFiles('#file', fileC);
  await page.waitForTimeout(300);
  const mid = await state();
  check('2 先のファイルを読み出している間は、あとのファイルを預けて読み込み中を出したまま', mid.loading && mid.loads.length === 0, mid);
  await page.evaluate(() => window.__releaseFile());
  const ok = await settled(nameC);
  await page.waitForTimeout(800);
  const s = await state();
  check('2 先の読み出しが終わると、あとのファイルが開き、先のファイルは読み込まない', ok && s.title === nameC && s.loads.length === 1 && s.loads[0] === nameC, s);
  const st = await stages();
  check('2 段階の記録に、預けた（pick-wait）と預けた図面を開き始めた（pick-next）が残る', st.includes('pick-wait') && st.includes('pick-next'), st.slice(-12));
  await unholdFile();
}

// 3. 3 つ続けて（1 つ目の読み出しが遅い）
{
  await countLoads();
  await holdFile(nameA);
  await page.setInputFiles('#file', fileA);
  await page.waitForFunction(() => typeof window.__releaseFile === 'function', null, { timeout: 10000 });
  await page.setInputFiles('#file', fileC);
  await page.setInputFiles('#file', fileB);
  await page.waitForTimeout(200);
  await page.evaluate(() => window.__releaseFile());
  const ok = await settled(nameB);
  await page.waitForTimeout(800);
  const s = await state();
  check('3 3 つ続けて選ぶと、3 つ目だけが開く（1 つ目・2 つ目は読み込まない）', ok && s.title === nameB && s.loads.length === 1 && s.loads[0] === nameB, s);
  await unholdFile();
}

// 4. 最近の図面の読み出しが遅いあいだにファイルを選ぶ／ファイルの読み出し中に最近の図面を押す
{
  const keyA = await keyOf(nameA);
  await countLoads();
  await holdGet();
  await openList();
  await clickRow(keyA);
  await page.waitForFunction(() => window.__heldGets.length > 0 || window.__gets > 0, null, { timeout: 10000 });
  await page.setInputFiles('#file', fileC);
  await page.waitForTimeout(300);
  await page.evaluate(() => window.__releaseGet());
  // 預けたファイルの読み込みが始まってからの端末の読み出し（保存のあとの一覧の読み直しなど）は止めない
  await unholdGet();
  await page.evaluate(() => window.__releaseGet());
  const ok = await settled(nameC);
  await page.waitForTimeout(800);
  const s = await state();
  check('4a 最近の図面の読み出しが遅いあいだにファイルを選ぶと、選んだファイルが開く（最近の図面は読み込まない）',
    ok && s.title === nameC && s.loads.length === 1 && s.loads[0] === nameC, s);

  await countLoads();
  await holdFile(nameB);
  await page.setInputFiles('#file', fileB);
  await page.waitForFunction(() => typeof window.__releaseFile === 'function', null, { timeout: 10000 });
  await page.evaluate(([k]) => window.__jww.openRecent(k), [keyA]).catch(async () => {
    // 一覧から押す（openRecent が外から呼べない版のため）
    await openList(); await clickRow(keyA);
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => window.__releaseFile());
  const ok2 = await settled(nameA);
  await page.waitForTimeout(800);
  const s2 = await state();
  check('4b ファイルの読み出し中に最近の図面を押すと、押した図面が開く（先のファイルは読み込まない）',
    ok2 && s2.title === nameA && s2.loads.length === 1 && s2.loads[0] === nameA, s2);
  await unholdFile();
}

// 5. 同じ行を続けて押す
{
  const keyB = await keyOf(nameB);
  await countLoads();
  await holdGet();
  await openList();
  await clickRow(keyB, 3);
  await page.waitForTimeout(300);
  await unholdGet();
  await page.evaluate(() => window.__releaseGet());
  const ok = await settled(nameB);
  await page.waitForTimeout(800);
  const s = await state();
  const gets = await page.evaluate(() => window.__gets);
  check('5 最近の図面の同じ行を続けて 3 回押す：読み出しも読み込みも 1 回だけ', ok && s.loads.length === 1 && gets === 1, { ...s, gets });
}

// 6. 前の図面を出し直している途中に別の図面を選ぶ
await page.evaluate(() => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ releaseMinBytes: 0 })));
{
  await countLoads();
  await holdGet();
  await page.setInputFiles('#file', broken);
  // 開けなかったので前の図面（B）の出し直しが始まり、端末の写しの読み出しで止まっている
  await page.waitForFunction(() => window.__gets > 0, null, { timeout: 15000 });
  await page.setInputFiles('#file', fileC);
  await page.waitForTimeout(300);
  await unholdGet();
  await page.evaluate(() => window.__releaseGet());
  const ok = await settled(nameC);
  await page.waitForTimeout(2000);
  const s = await state();
  check('6 前の図面を出し直している途中に別の図面を選ぶと、選んだ図面が開き、そのあと前の図面に戻らない',
    ok && s.title === nameC && s.scene && !s.released && !/前の図面に戻しました/.test(s.hint), s);
}

// 7. 開けないファイルの解析の途中で別の図面を選び、その読み出しが遅い：前の図面の出し直しは始めず、選んだ図面が開く。
//    選んだ図面も読み出せなければ、そのとき前の図面を出し直す
{
  await page.setInputFiles('#file', fileA);
  await settled(nameA);
  await countLoads();
  await holdFile(nameB);
  // 開けないファイルの解析は、次の図面を選び終えるまで止めておく（止めないと、パソコンが混んでいるときに、選ぶより先に解析が失敗して
  // 前の図面の出し直しまで終わり、確かめたい順番〈解析の途中で選ぶ〉にならない。2026-12-25）。出し直しが先に始まる順番は 6 で見ている
  await holdParse();
  await page.setInputFiles('#file', broken);
  await page.waitForFunction(() => window.__loads.length > 0 && window.__heldPosts.length > 0, null, { timeout: 10000 });
  await page.setInputFiles('#file', fileB);
  await page.waitForFunction(() => typeof window.__releaseFile === 'function', null, { timeout: 10000 });
  await page.evaluate(() => window.__releaseParse());
  // 開けないファイルの解析が失敗し終わるまで待つ（ここで前の図面の出し直しを預ける）
  await page.waitForTimeout(1500);
  const mid = await state();
  const st1 = await stages();
  // 選んだのが先なので、出し直しは始めずに預ける（restore-later）。記録は前の項目の分も残っているので、開けないファイルを開いた所から見る
  const cur = st1.slice(st1.lastIndexOf('open'));
  check('7a 選んだ図面の読み出し中は、前の図面を出し直さず、読み込み中のまま', cur.includes('restore-later') && !cur.includes('restore') && !cur.includes('restore-ok') && mid.loading && !mid.scene,
    { loading: mid.loading, scene: mid.scene, st: st1.slice(-10) });
  await page.evaluate(() => window.__releaseFile());
  const ok = await settled(nameB);
  await page.waitForTimeout(1500);
  const s7 = await state();
  check('7a 読み出しが終わると選んだ図面が開き、前の図面に戻らない', ok && s7.title === nameB && !s7.released && !/前の図面に戻しました/.test(s7.hint), s7);

  await page.setInputFiles('#file', fileA);
  await settled(nameA);
  await holdFile(nameB);
  await page.setInputFiles('#file', broken);
  await page.waitForTimeout(300);
  await page.setInputFiles('#file', fileB);
  await page.waitForFunction(() => typeof window.__failFile === 'function', null, { timeout: 10000 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => window.__failFile());
  const ok2 = await settled(nameA);
  await page.waitForTimeout(800);
  const s8 = await state();
  check('7b 選んだ図面も読み出せなければ、そのとき前の図面を出し直す', ok2 && s8.title === nameA && s8.scene && !s8.released, s8);
  await unholdFile();
}
await page.evaluate(() => localStorage.removeItem('jww-viewer:dev-stage5'));

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `${failures} 件の NG` : 'すべて OK');
await browser.close();
await srv.close?.();
process.exit(failures ? 1 : 0);
