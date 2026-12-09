// 確かめ用ビルドの「ふだんの開き方で比べる」（D-131）と、描き方の比べの追加（切り替えの目安・全体表示のまま動かす）の検査。
// - いまの図面をふだんの道筋で 4 回開き直し（今の形 → 本命 → 本命 → 今の形）、時間・数えた量・画素・吸着・計測・累進・属性・レイヤを比べる
// - 本命の切り替えはその開き直しの間だけ。終わり・中止・裏へ回る・途中で終わる、のどれでも今の形に戻り、端末には何も残さない
// - 続けて開く比べ（前の図面 → この図面）と、まとめて比べる（吸着・描き方・ふだんの開き方を続けて、コピーは 1 回）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import { startServer, projectRoot as root } from './serve.mjs';

const srv = await startServer({ port: 5331, host: false, quiet: true });
const fileA = path.join(root, 'samples', 'a-ruishin.jww');
const fileB = path.join(root, 'samples', 'b-synth.jww');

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
const say = () => page.evaluate(() => document.querySelector('#check-result')?.textContent ?? '');
const doneSay = (btn) => page.waitForFunction((b) => {
  const t = document.querySelector('#check-result')?.textContent ?? '';
  const el = document.querySelector(`#${b}`);
  return el && !el.disabled && /比べ終わりました|止めました|調べられません/.test(t);
}, btn, { timeout: 900000 });
const copy = async (id) => {
  const n0 = await page.evaluate(() => window.__copied.length);
  await page.click(`#${id}`);
  await page.waitForFunction((m) => window.__copied.length > m, n0, { timeout: 10000 }).catch(() => {});
  return page.evaluate(() => window.__copied[window.__copied.length - 1] ?? '');
};
/** 表示中の図面と索引・切り替えが今の形か、端末に何か残っていないか */
const nowState = () => page.evaluate(() => {
  const a = window.__jww;
  const sc = a.scene;
  return {
    title: document.getElementById('title').textContent,
    sceneNow: !!sc && sc.linePos.length / 4 === sc.lineColor.length,
    indexNow: !!a.snapIndex && !a.snapIndex.levelMode && !a.snapIndex.curveCount,
    dev: localStorage.getItem('jww-viewer:dev-stage5'),
    keys: Object.keys(localStorage).filter((k) => /stage5|override|lcheck/i.test(k)),
    busy: !!a.lcCtl || !!a.k2Ctl || a.allRunning,
  };
});
const openInfo = async () => {
  if (!(await page.isVisible('#btn-check-load').catch(() => false))) await page.click('#btn-info');
  await page.waitForSelector('#btn-check-load', { state: 'visible' });
};
const stageTail = (n = 80) => page.evaluate((k) => JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').slice(-k).map((e) => ({ s: e.s, a: e.a, b: e.b, l: e.l })), n);

await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
await page.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase('jww-viewer'); q.onsuccess = q.onerror = q.onblocked = () => r(); }));
await page.evaluate(() => localStorage.clear());
await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
await page.evaluate(() => { window.__copied = []; navigator.clipboard.writeText = async (t) => { window.__copied.push(t); }; });

// ---------- L1. ふだんの開き方で比べる：4 回開き直して、どれも同じ。終わったら今の形 ----------
{
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await page.waitForFunction(() => window.__jww.recent.length >= 1, null, { timeout: 10000 });
  await openInfo();
  await page.click('#btn-check-load');
  await page.waitForFunction(() => document.querySelector('#btn-check-load')?.disabled === true || /開き直して/.test(document.querySelector('#check-result')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => {});
  await doneSay('btn-check-load');
  const s = await say();
  const text = await copy('btn-check-load-copy');
  const st = await nowState();
  const runs = text.split('\n').filter((l) => /^- \d 回目 /.test(l));
  const L = text.split('\n');
  const on = runs.filter((l) => /^- \d 回目 本命 /.test(l));
  const lazy = on.map((l) => Number((L[L.indexOf(l) + 1].match(/持たない円 (\d+)/) ?? [])[1] ?? -1));
  const diffs = text.split('\n').filter((l) => /^- \d 回目（.+）と 1 回目（今の形）/.test(l));
  check('L1 ふだんの開き方で比べる：今の形→本命→本命→今の形の 4 回、どれも開けて、今の形と違った所 0、切り替えは今の形に戻る',
    /比べ終わりました（今の形と違った所 0）（切り替え 今の形に戻っています）/.test(s) && runs.length === 4 && diffs.length === 3, { s, runs: runs.length, diffs: diffs.length });
  check('L1 本命の回は円の線分を持たない（持たない円 > 0）・何段かの升目の索引、今の形の回はどちらもなし',
    on.length === 2 && lazy.every((x) => x > 0) && /今の形 [\d.]+ MB.*\n.*持たない円 0・索引 今の 1 段の升目/.test(text) && /何段かの升目/.test(text), { lazy });
  check('L1 結果に段階ごとの時間（端末から読む・解析・吸着の索引・GPU・最初の描画）と数えた量・吸着の時間・まとめ・同じかの比べが入り、図面の名前は入らない',
    /端末から読む \d+・開き始め〜表示完了 \d+（前の図面を手放す \d+・仮保存 \d+・解析 \d+・吸着の索引 \d+・GPU へ送る \d+・最初の描画まで \d+）/.test(text)
    && /持っている量：図面のデータ [\d.]+・吸着の索引 [\d.]+/.test(text) && /まとめ（比べる図面の中央値 今の形 → 本命）/.test(text) && /吸着 1 回（中央／95%／最大 ms）/.test(text)
    && /吸着の答え 違い 0／\d+/.test(text) && /計測 違い 0／\d+/.test(text) && /累進 違い 0/.test(text) && /属性 違い 0／\d+/.test(text) && /画素（32×32 画素のます目で違った数）：全体表示 0・4 倍 0・16 倍 0・64 倍 0/.test(text)
    && !/b-synth|\.jww/.test(text) && /版: /.test(text), { head: text.slice(0, 1600) });
  check('L1 終わったあと：その場かぎりの切り替えなし・開発用の記録は空・表示中の図面と索引は今の形・端末に切り替えを残さない',
    /終わったあと：その場かぎりの切り替え 残っていない・切り替え 今の形・開発用の記録 前と同じ・表示中の図面 今の形・吸着の索引 今の形/.test(text)
    && st.sceneNow && st.indexNow && st.dev === null && st.keys.length === 0 && !st.busy && st.title === 'b-synth.jww', { st, tail: text.split('\n').slice(-3).join(' / ') });
  const seq = (await stageTail(120)).map((e) => e.s);
  const from = seq.lastIndexOf('lc');
  const part = seq.slice(from);
  check('L1 段階の記録：比べの始め・4 回の開き直し（それぞれ ふだんの「開く」〜「開き終わり」）・終わり・後片付けが入る',
    from >= 0 && part.filter((x) => x === 'lc-step').length === 4 && part.filter((x) => x === 'open').length === 4 && part.filter((x) => x === 'shown').length === 4
    && part.includes('lc-ok') && part[part.length - 1] === 'lc-free' || part.slice(-3).includes('lc-free'), { part: part.join(' ') });
}

// ---------- L2. 本命で開き直している途中で中止：止まり、今の形で開き直して戻る ----------
{
  await openInfo();
  await page.click('#btn-check-load');
  // 2 回目（本命）の開き直しが始まったら中止
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').some((e, i, a) => e.s === 'lc-step' && e.b === 1 && a.slice(0, i).some((x) => x.s === 'lc') && i > a.map((x) => x.s).lastIndexOf('lc')), null, { timeout: 120000 });
  await page.click('#btn-check-k2-stop');
  await doneSay('btn-check-load');
  const s = await say();
  const st = await nowState();
  const text = await copy('btn-check-load-copy');
  check('L2 本命で開き直している途中で中止：止まり、後片付けで今の形に開き直し、切り替えは残らない',
    /止めました：中止を押した（切り替え 今の形に戻っています）/.test(s) && /後片付けで今の形に開き直した/.test(text) && st.sceneNow && st.indexNow && st.dev === null && !st.busy,
    { s, st, tail: text.split('\n').slice(-2).join(' / ') });
  const seq = (await stageTail(60)).map((e) => e.s);
  const part = seq.slice(seq.lastIndexOf('lc'));
  check('L2 段階の記録：中断と後片付け（今の形に戻った a=1）が入る', part.includes('lc-stop') && part.includes('lc-free'), { part: part.join(' ') });
  const free = (await stageTail(10)).filter((e) => e.s === 'lc-free').pop();
  check('L2 後片付けの記録は「今の形に戻っている」（a=1）', free?.a === 1, { free });
}

// ---------- L3. 裏へ回ったら止まり、今の形に戻る ----------
{
  await openInfo();
  await page.click('#btn-check-load');
  await page.waitForFunction(() => {
    const a = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]');
    const k = a.map((x) => x.s).lastIndexOf('lc');
    return a.slice(k).some((e) => e.s === 'lc-step' && e.b === 1);
  }, null, { timeout: 120000 });
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await doneSay('btn-check-load');
  const s = await say();
  const st = await nowState();
  check('L3 裏へ回ったら止まり、今の形に戻る（切り替えは残らない）', /止めました：アプリが裏へ回った（切り替え 今の形に戻っています）/.test(s) && st.sceneNow && st.indexNow && st.dev === null, { s, st });
}

// ---------- L4. 続けて開く比べ（前の図面 → この図面 を 本命・今の形で）----------
{
  await page.click('#btn-info-close').catch(() => {});
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await openInfo();
  await page.click('#btn-check-chain');
  await doneSay('btn-check-chain');
  const s = await say();
  const text = await copy('btn-check-load-copy');
  const st = await nowState();
  const runs = text.split('\n').filter((l) => /^- \d 回目 /.test(l));
  check('L4 続けて開く比べ：前の図面（本命）→この図面（本命）→前の図面（今の形）→この図面（今の形）、この図面どうしは同じ、最後はこの図面を今の形で表示',
    /比べ終わりました（今の形と違った所 0）/.test(s) && runs.length === 4 && /続けて開いて比べる/.test(text)
    && /^- 1 回目 本命（前に開く図面）/.test(runs[0]) && /^- 2 回目 本命 /.test(runs[1]) && /^- 3 回目 今の形（前に開く図面）/.test(runs[2]) && /^- 4 回目 今の形 /.test(runs[3])
    && /^- 2 回目（本命）と 4 回目（今の形）/m.test(text) && st.title === 'b-synth.jww' && st.sceneNow && st.indexNow && st.dev === null,
    { s, runs, st });
  check('L4 続けて開いたときは、前の図面を手放したか・持ったままかが分かる', /前の図面 (手放した [\d.]+ MB|持ったまま [\d.]+ MB)/.test(runs.join('\n') + text), {});
}

// ---------- L5. まとめて比べる：吸着の索引 → 描き方 → ふだんの開き方、コピーは 1 回 ----------
{
  await openInfo();
  await page.click('#btn-check-all');
  await page.waitForFunction(() => {
    const t = document.querySelector('#check-result')?.textContent ?? '';
    const b = document.querySelector('#btn-check-all');
    return b && !b.disabled && /まとめて比べ終わりました|止めました|調べられません/.test(t);
  }, null, { timeout: 1800000 });
  const s = await say();
  const text = await copy('btn-check-all-copy');
  const st = await nowState();
  check('L5 まとめて比べる：3 つを続けて行い、1 回のコピーに 3 つの結果（吸着の索引・描き方・ふだんの開き方）と版が入る。違い 0、今の形に戻る',
    /まとめて比べ終わりました。比べ終わりました（今の形と違った所 0）/.test(s) && /■ まとめて比べる/.test(text) && /■ 吸着の索引の比べ/.test(text)
    && /■ 描き方の使い分けと全体表示の作り置き/.test(text) && /■ ふだんの開き方で比べる/.test(text) && /版: /.test(text) && !/b-synth|\.jww/.test(text)
    && st.sceneNow && st.indexNow && st.dev === null && !st.busy, { s, head: text.slice(0, 300) });
  check('D3 描き方の比べに、切り替えの目安（0.5% は暫定）と、全体表示の作り置きの「同じ表示に戻ったとき」「全体表示のまま動かしたとき」が分けて入る',
    /ひと続きが写す本数の 0\.5% を超えたら直接詰める（暫定の目安。正式な決まりではない）/.test(text) && /切り替えの目安の比べ/.test(text)
    && /全体表示の作り置き（同じ表示に戻ったとき）/.test(text) && /全体表示の作り置き（全体表示のまま動かしたとき）：作り置きを使えた 0／8 こま/.test(text)
    && /作り直しの間の最大 [\d.]+ MB/.test(text) && /直接 \d+/.test(text), { lines: text.split('\n').filter((l) => /切り替え|作り置き|作り直しの間/.test(l)).join(' / ') });
}

// ---------- L6. 計測の記録があるときは、消してよいか聞く（いいえなら比べない）----------
{
  await page.click('#btn-info-close').catch(() => {});
  const has = await page.evaluate(() => {
    const a = window.__jww;
    const p = (x) => ({ x, y: 0, glayer: 0, kind: 'end', scale: 1 });
    a.records.push({ no: 99, mode: 'length', value: '1', detail: '', points: [p(0), p(1)], scale: 1, fixedScale: false, scaleText: '1/1', color: 'blue', height: 2500, time: Date.now() });
    return a.records.length;
  });
  await openInfo();
  await page.click('#btn-check-load');
  await page.waitForTimeout(500);
  const asked = await page.evaluate(() => ({ shown: !document.getElementById('confirm-dialog').classList.contains('hidden'), title: document.getElementById('confirm-title').textContent }));
  const started = await page.evaluate(() => !!window.__jww.lcCtl);
  check('L6 計測の記録があるときは、開き直す前に消してよいか聞き、答えるまで始めない', has > 0 && asked.shown && /計測の記録（1 件）が消えます/.test(asked.title) && !started, { asked, started });
  await page.click('#btn-confirm-cancel');
  await page.waitForTimeout(300);
  check('L6 「やめる」なら比べず、記録も残る', await page.evaluate(() => !window.__jww.lcCtl && window.__jww.records.length === 1), {});
  await page.evaluate(() => { window.__jww.records.length = 0; });
}

// ---------- L7. 開き直している途中で終わった（強制終了の代わりに読み込み直す）：次の起動で「検査中に終わった」と分かり、切り替えは残らない ----------
{
  await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
  await page.evaluate(() => { window.__copied = []; navigator.clipboard.writeText = async (t) => { window.__copied.push(t); }; });
  await page.waitForFunction(() => !!window.__jww.scene, null, { timeout: 30000 }).catch(() => {});
  if (!(await page.evaluate(() => !!window.__jww.scene))) { await page.setInputFiles('#file', fileB); await opened('b-synth.jww'); }
  await openInfo();
  await page.click('#btn-check-load');
  await page.waitForFunction(() => {
    const a = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]');
    const k = a.map((x) => x.s).lastIndexOf('lc');
    return k >= 0 && a.slice(k).some((e) => e.s === 'lc-step' && e.b === 1);
  }, null, { timeout: 120000 });
  await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2000);
  const crash = await page.evaluate(() => {
    const list = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]');
    const lastLaunch = list.filter((e) => e.s === 'launch').pop();
    return { k2: list.some((e) => e.s === 'launch-k2' && e.l === lastLaunch.l), dev: localStorage.getItem('jww-viewer:dev-stage5') };
  });
  const st = await nowState();
  check('L7 開き直しの途中で終わると、次の起動で「検査中に終わった」と記録し、次の起動は今の形（切り替えは端末に残っていない）',
    crash.k2 && crash.dev === null && (!st.title || st.sceneNow) && st.indexNow, { crash, st });
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ results, errors: errors.filter((e) => !/読み込めませんでした|Failed to load resource/.test(e)), 失敗: failed.length }, null, 2));
await browser.close();
await srv.close();
process.exit(failed.length ? 1 : 0);
