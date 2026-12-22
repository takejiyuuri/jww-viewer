// D-151：図面を選んだ直後に読み込み中（「ミテハカール」の表示）が出ることを確かめる。
// 最近開いた図面を押したとき・ファイルの選択が決まったときに、ファイルを読み出す前から出ているか、
// 読み込み中が描かれてから読み出しへ進むか、成功・失敗のあとで正しく消えるか、
// 続けて押しても二重に読み込まないか、古い処理が新しい読み込みの表示を消さないかを見る。
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { startServer } from './serve.mjs';
import { samplesDir } from './samples.mjs';

const srv = await startServer({ port: 5331, host: false, quiet: true });
const samples = fs.readdirSync(samplesDir).filter((f) => f.endsWith('.jww')).sort();
if (samples.length < 2) throw new Error('samples/ に .jww が 2 つ以上必要です');
const [fileA, fileB] = samples.slice(0, 2).map((f) => path.join(samplesDir, f));
const nameA = path.basename(fileA);
const nameB = path.basename(fileB);

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
const results = [];
const check = (name, ok, info) => results.push({ name, ok, ...(info ?? {}) });

const opened = (name) => page.waitForFunction((n) => document.getElementById('title')?.textContent === n, name, { timeout: 60000 });
const loadingHidden = () => page.waitForFunction(() => document.getElementById('loading').classList.contains('hidden'), null, { timeout: 60000 });
const recentHas = (n) => page.waitForFunction((k) => window.__jww.recent.length === k, n, { timeout: 10000 });
const keyOf = (name) => page.evaluate((n) => window.__jww.recent.find((r) => r.name === n)?.key, name);
const openList = async () => {
  await page.evaluate(() => document.getElementById('btn-open').click());
  await page.waitForFunction(() => !document.getElementById('files-panel').classList.contains('hidden'));
};
/** 一覧の行を押し、押した直後（同じ処理の中）の様子を返す。times 回続けて押す */
const clickRow = (key, times = 1) => page.evaluate(([k, n]) => {
  const btn = document.querySelector(`#recent-list [data-open="${k.replace(/["\\]/g, '\\$&')}"]`);
  if (!btn) return { missing: true };
  for (let i = 0; i < n; i++) btn.click();
  return {
    loading: !document.getElementById('loading').classList.contains('hidden'),
    panelClosed: document.getElementById('files-panel').classList.contains('hidden'),
    text: document.getElementById('loading-text').textContent,
  };
}, [key, times]);
/** app.load を数える（続けて押しても 1 回だけか） */
const countLoads = () => page.evaluate(() => {
  const app = window.__jww;
  if (!app.__origLoad) app.__origLoad = app.load.bind(app);
  window.__loads = [];
  app.load = (buf, name, ...rest) => { window.__loads.push(name); return app.__origLoad(buf, name, ...rest); };
});
/** IndexedDB の get を差し替える（mode: 'paint' 呼ばれた時点で 1 こま描かれたか記録 / 'throw' 失敗させる / 'hold' 返事を止める） */
const patchGet = (mode) => page.evaluate((m) => {
  const proto = IDBObjectStore.prototype;
  if (!window.__origGet) window.__origGet = proto.get;
  const orig = window.__origGet;
  window.__getCalls = [];
  proto.get = function (key) {
    if (this.name !== 'recent-data') return orig.call(this, key);
    window.__getCalls.push({ painted: window.__painted === true });
    if (m === 'throw') { proto.get = orig; throw new Error('test: 読み出し失敗'); }
    if (m === 'missing') { proto.get = orig; return orig.call(this, '__none__'); }
    if (m === 'hold') {
      proto.get = orig;
      const real = orig.call(this, key);
      const fake = { result: undefined, error: null, onsuccess: null, onerror: null };
      real.onsuccess = () => { window.__release = () => { fake.result = real.result; fake.onsuccess?.(); }; };
      return fake;
    }
    proto.get = orig;
    return orig.call(this, key);
  };
}, mode);

await page.goto(srv.url, { waitUntil: 'networkidle' });
await page.evaluate(async () => {
  localStorage.clear();
  await new Promise((r) => { const q = indexedDB.deleteDatabase('jww-viewer'); q.onsuccess = q.onerror = q.onblocked = () => r(); });
});
await page.reload({ waitUntil: 'networkidle' });

// 0. 図面を開いていないとき（最初の画面）に開けない形式を選ぶ：読み込み中が出て、消えたら最初の画面に戻る
{
  const r = await page.evaluate(() => {
    const input = document.getElementById('file');
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], 'photo.png'));
    input.files = dt.files;
    input.dispatchEvent(new Event('change'));
    return { loading: !document.getElementById('loading').classList.contains('hidden') };
  });
  check('0 図面なしで開けない形式：決まった直後は読み込み中', r.loading, r);
  await loadingHidden();
  const s = await page.evaluate(() => ({ welcome: !document.getElementById('welcome').classList.contains('hidden'), scene: !!window.__jww.scene }));
  check('0 図面なしで開けない形式：最初の画面に戻る', s.welcome && !s.scene, s);
}

// 準備：A と B を開いて最近の一覧に入れる
await page.setInputFiles('#file', fileA);
await opened(nameA);
await recentHas(1);
await page.setInputFiles('#file', fileB);
await opened(nameB);
await recentHas(2);
const keyA = await keyOf(nameA);
const keyB = await keyOf(nameB);

// 1. 最近開いた図面：押した直後に読み込み中が出て一覧が閉じる。読み出しは 1 こま描かれてから。開けたら消える
{
  await openList();
  await countLoads();
  await patchGet('paint');
  await page.evaluate(() => { window.__painted = false; });
  const r = await page.evaluate(([k]) => {
    const btn = document.querySelector(`#recent-list [data-open="${k.replace(/["\\]/g, '\\$&')}"]`);
    btn.click();
    // 押したあとに頼んだこまが描かれたら印を付ける（アプリの読み出しはその後でないといけない）
    requestAnimationFrame(() => { window.__painted = true; });
    return {
      loading: !document.getElementById('loading').classList.contains('hidden'),
      panelClosed: document.getElementById('files-panel').classList.contains('hidden'),
      text: document.getElementById('loading-text').textContent,
      getsBefore: window.__getCalls.length,
    };
  }, [keyA]);
  check('1 最近の図面：押した直後に読み込み中が出る', r.loading && r.text.includes('読み込み中'), r);
  check('1 最近の図面：押した直後に一覧が閉じる', r.panelClosed, r);
  check('1 最近の図面：押した時点ではまだ読み出していない', r.getsBefore === 0, r);
  await opened(nameA);
  await loadingHidden();
  const calls = await page.evaluate(() => window.__getCalls);
  check('1 最近の図面：読み込み中が描かれてから読み出す', calls.length === 1 && calls[0].painted, { calls });
  const loads = await page.evaluate(() => window.__loads);
  check('1 最近の図面：開けて読み込み中が消える（1 回だけ読み込む）', loads.length === 1 && loads[0] === nameA, { loads });
}

// 2. 続けて押しても二重に読み込まない
{
  await openList();
  await countLoads();
  const r = await clickRow(keyB, 3);
  check('2 続けて 3 回押す：読み込み中が出る', r.loading, r);
  await opened(nameB);
  await loadingHidden();
  await page.waitForTimeout(500);
  const loads = await page.evaluate(() => window.__loads);
  check('2 続けて 3 回押す：読み込みは 1 回だけ', loads.length === 1 && loads[0] === nameB, { loads });
}

// 3. 読み出しに失敗：読み込み中が消え、表示中の図面はそのまま、知らせが出る、一覧から外さない
{
  await openList();
  await countLoads();
  await patchGet('throw');
  const r = await clickRow(keyA);
  check('3 読み出し失敗：押した直後は読み込み中', r.loading, r);
  await loadingHidden();
  const s = await page.evaluate(() => ({
    title: document.getElementById('title')?.textContent,
    hint: document.getElementById('hint').textContent,
    welcome: !document.getElementById('welcome').classList.contains('hidden'),
    loads: window.__loads.length,
    recent: window.__jww.recent.length,
    listOpen: !document.getElementById('files-panel').classList.contains('hidden'),
  }));
  check('3 読み出し失敗：読み込み中が消えて表示中の図面のまま', s.title === nameB && !s.welcome && s.loads === 0, s);
  check('3 読み出し失敗：知らせが出て一覧から外さず、一覧を出したまま（選び直せる）', s.hint.includes('読み出せませんでした') && s.recent === 2 && s.listOpen, s);
  await page.evaluate(() => document.getElementById('btn-files-close').click());
}

// 4. 古い処理が新しい読み込みの表示を消さない：A の読み出しを止めているあいだに B を開き始め、そのあと A の読み出しが届く
{
  await openList();
  await countLoads();
  await patchGet('hold');
  const r = await clickRow(keyA);
  check('4 先に A を押す：読み込み中', r.loading, r);
  await page.waitForFunction(() => typeof window.__release === 'function', null, { timeout: 10000 });
  // 別の口（渡された図面と同じ load）から B を開き始める
  const bytes = fs.readFileSync(fileB);
  await page.evaluate(([b64, n]) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    void window.__jww.load(u.buffer, n);
  }, [bytes.toString('base64'), nameB]);
  // A の読み出しの返事をここで届ける（B を読み込んでいる途中）
  const mid = await page.evaluate(async () => {
    window.__release();
    await new Promise((r) => setTimeout(r, 0));
    return {
      loading: !document.getElementById('loading').classList.contains('hidden'),
      title: document.getElementById('title')?.textContent,
    };
  });
  check('4 A の返事が届いても B の読み込み中を消さない（B が開き終えるまで出ている）', mid.loading || mid.title === nameB, mid);
  await opened(nameB);
  await loadingHidden();
  await page.waitForTimeout(500);
  const s = await page.evaluate(() => ({ title: document.getElementById('title')?.textContent, loads: window.__loads }));
  check('4 遅れて届いた A は開かない（B が開いたまま）', s.title === nameB && s.loads.length === 1 && s.loads[0] === nameB, s);
}

// 5. ファイルの選択：選択が決まった直後（ファイルを読む前）に読み込み中が出る。開けたら消える
{
  await countLoads();
  const bytes = fs.readFileSync(fileA);
  const r = await page.evaluate(([b64, n]) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const input = document.getElementById('file');
    const dt = new DataTransfer();
    dt.items.add(new File([u], n));
    input.files = dt.files;
    input.dispatchEvent(new Event('change'));
    return {
      loading: !document.getElementById('loading').classList.contains('hidden'),
      text: document.getElementById('loading-text').textContent,
    };
  }, [bytes.toString('base64'), nameA]);
  check('5 ファイルの選択：決まった直後に読み込み中が出る', r.loading && r.text.includes('読み込み中'), r);
  await opened(nameA);
  await loadingHidden();
  const loads = await page.evaluate(() => window.__loads);
  check('5 ファイルの選択：開けて読み込み中が消える', loads.length === 1 && loads[0] === nameA, { loads });
}

// 6. ファイルの選択で開けない形式：読み込み中が消えて知らせが出る（表示中の図面のまま）
{
  await countLoads();
  const r = await page.evaluate(() => {
    const input = document.getElementById('file');
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], 'photo.png'));
    input.files = dt.files;
    input.dispatchEvent(new Event('change'));
    return { loading: !document.getElementById('loading').classList.contains('hidden') };
  });
  check('6 開けない形式：決まった直後は読み込み中', r.loading, r);
  await loadingHidden();
  const s = await page.evaluate(() => ({
    title: document.getElementById('title')?.textContent,
    hint: document.getElementById('hint').textContent,
    loads: window.__loads.length,
  }));
  check('6 開けない形式：読み込み中が消え、知らせが出て表示中の図面のまま', s.title === nameA && s.hint.includes('読み込めませんでした') && s.loads === 0, s);
}

// 7. 一覧の図面の中身が見つからない：読み込み中が消え、知らせが出て一覧から外す（表示中の図面のまま）
{
  await openList();
  await countLoads();
  await patchGet('missing');
  const k = await keyOf(nameB);
  const r = await clickRow(k);
  check('7 中身が見つからない：押した直後は読み込み中', r.loading, r);
  await loadingHidden();
  await recentHas(1);
  const s = await page.evaluate(() => ({
    title: document.getElementById('title')?.textContent,
    hint: document.getElementById('hint').textContent,
    loads: window.__loads.length,
    listOpen: !document.getElementById('files-panel').classList.contains('hidden'),
  }));
  check('7 中身が見つからない：一覧を出したまま', s.listOpen, s);
  check('7 中身が見つからない：知らせが出て一覧から外し、表示中の図面のまま', s.title === nameA && s.hint.includes('見つからなかった') && s.loads === 0, s);
}

check('画面のエラーがない', errors.length === 0, { errors });

await browser.close();
await srv.close();
let ng = 0;
for (const r of results) {
  if (!r.ok) ng++;
  const { name, ok, ...info } = r;
  console.log(`${ok ? 'OK ' : 'NG '} ${name}${ok ? '' : ` ${JSON.stringify(info)}`}`);
}
console.log(`${results.length - ng}/${results.length} 合格`);
process.exit(ng ? 1 : 0);
