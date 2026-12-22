// 画面向きを変えたときの拡大鏡の置き場所と、描画コンテキストが失われたあとの復帰を確かめる。
// あわせて、読み込めないファイル・表示の準備で止まる図面・部品の爆弾・開いている途中で落ちたあとの起動を確かめる。
import { chromium } from 'playwright';
import path from 'node:path';
import { startServer, projectRoot as root } from './serve.mjs';
import { defaultSample } from './samples.mjs';
import { makeJww, nestedBomb } from './jww-synth.mjs';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

const sample = process.argv[2] ?? defaultSample();
const outDir = process.argv[3] ?? '.';

const srv = await startServer({ port: 5303, host: false, quiet: true });
const url = srv.url;

const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

const results = [];
const check = (name, ok, info) => results.push({ name, ok, ...(info ?? {}) });
const errors = [];

// ---------- 拡大鏡の置き場所 ----------
const SCREENS = [
  { name: 'iPhone 縦 (393x852)', w: 393, h: 852 },
  { name: 'iPhone 横 (852x393)', w: 852, h: 393 },
  { name: '小さい端末 縦 (375x667)', w: 375, h: 667 },
  { name: '小さい端末 横 (667x375)', w: 667, h: 375 },
  { name: '極端に低い (740x320)', w: 740, h: 320 },
];

for (const s of SCREENS) {
  const ctx = await browser.newContext({
    viewport: { width: s.w, height: s.h },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${s.name}: ${e.message}`));
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.setInputFiles('#file', sample);
  await page.waitForFunction(() => document.getElementById('title')?.textContent?.endsWith('.jww'), null, { timeout: 60000 });
  await page.waitForTimeout(400);

  const report = await page.evaluate(([w, h]) => {
    const app = window.__jww;
    const bad = [];
    let count = 0;
    for (let x = 20; x < w; x += 37) {
      for (let y = 60; y < h - 60; y += 31) {
        const m = app.placeMagnifier(x, y);
        count++;
        const overlaps = x >= m.x && x <= m.x + m.size && y >= m.y && y <= m.y + m.size;
        const outside = m.x < 0 || m.y < 0 || m.x + m.size > w || m.y + m.size > h;
        if (overlaps || outside) {
          bad.push({ x, y, m, overlaps, outside });
        }
      }
    }
    return { count, bad: bad.slice(0, 4), badCount: bad.length };
  }, [s.w, s.h]);

  check(`${s.name} で拡大鏡が指と重ならない`, report.badCount === 0, {
    試行: report.count,
    重なり: report.badCount,
    例: report.bad,
  });

  if (s.name.startsWith('iPhone 横')) {
    // 実際に長押しして絵を残す
    await page.evaluate(() => {
      const stage = document.getElementById('stage');
      const o = { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 400, clientY: 200, bubbles: true };
      stage.dispatchEvent(new PointerEvent('pointerdown', o));
    });
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(outDir, 'e2e-magnifier-landscape.png') });
    await page.evaluate(() => {
      const stage = document.getElementById('stage');
      stage.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 400, clientY: 200, bubbles: true,
      }));
    });
  }

  await ctx.close();
}

// ---------- コンテキスト消失からの復帰 ----------
{
  const ctx = await browser.newContext({
    viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true,
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`lost: ${e.message}`));
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.setInputFiles('#file', sample);
  await page.waitForFunction(() => document.getElementById('title')?.textContent?.endsWith('.jww'), null, { timeout: 60000 });
  await page.waitForTimeout(600);

  const colorsOf = () => page.evaluate(() => {
    const c = document.getElementById('gl');
    const g = c.getContext('webgl2', { preserveDrawingBuffer: true });
    if (!g || g.isContextLost()) return -1;
    const px = new Uint8Array(4 * 96 * 96);
    g.readPixels(Math.floor(c.width / 2) - 48, Math.floor(c.height / 2) - 48, 96, 96, g.RGBA, g.UNSIGNED_BYTE, px);
    const set = new Set();
    for (let i = 0; i < px.length; i += 4) set.add(`${px[i]},${px[i + 1]},${px[i + 2]}`);
    return set.size;
  });

  const before = await colorsOf();

  const lostState = await page.evaluate(async () => {
    const c = document.getElementById('gl');
    const g = c.getContext('webgl2');
    const ext = g.getExtension('WEBGL_lose_context');
    if (!ext) return { supported: false };
    ext.loseContext();
    await new Promise((r) => setTimeout(r, 300));
    const lost = g.isContextLost();
    ext.restoreContext();
    await new Promise((r) => setTimeout(r, 800));
    return { supported: true, lost, restored: !g.isContextLost() };
  });

  await page.waitForTimeout(600);
  const after = await colorsOf();
  // ブラウザの状態だけでなく、アプリの描画側が組み直して描ける状態に戻ったかを見る
  const appBack = await page.evaluate(() => window.__jww.renderer?.isLost === false);

  check('コンテキスト消失を扱える', !lostState.supported || (lostState.lost === true && lostState.restored === true && appBack), { ...lostState, appBack });
  check('復帰後に描画が戻る', !lostState.supported || after >= Math.max(2, before - 4), {
    前: before, 後: after,
  });
  await page.screenshot({ path: path.join(outDir, 'e2e-restored.png') });
  await ctx.close();
}

// ---------- 読み込めないとき・落ちたあとの起動 ----------
{
  const ctx = await browser.newContext({
    viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true,
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`load: ${e.message}`));
  await page.goto(url, { waitUntil: 'networkidle' });

  const small = { name: 'small.jww', mimeType: 'application/octet-stream', buffer: Buffer.from(makeJww({ entities: [{ line: [0, 0, 200, 100] }, { line: [0, 100, 200, 0] }] })) };
  const notJww = { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('これは図面ではありません') };
  const brokenJww = { name: 'broken.jww', mimeType: 'application/octet-stream', buffer: Buffer.concat([Buffer.from('JwwData.'), Buffer.alloc(200, 0xff)]) };
  const state = () => page.evaluate(() => ({
    welcome: !document.getElementById('welcome').classList.contains('hidden'),
    welcomeText: document.querySelector('#welcome .welcome-body p')?.textContent ?? '',
    loading: !document.getElementById('loading').classList.contains('hidden'),
    uiHidden: document.body.classList.contains('ui-hidden'),
    title: document.getElementById('title').textContent,
    hint: document.getElementById('hint').classList.contains('hidden') ? '' : document.getElementById('hint').textContent,
    scene: !!window.__jww.scene,
    recent: window.__jww.recent.map((r) => r.name),
    opening: localStorage.getItem('jww-viewer:opening'),
  }));
  const hintHas = (text) => page.waitForFunction((t) => {
    const h = document.getElementById('hint');
    return !h.classList.contains('hidden') && h.textContent.includes(t);
  }, text, { timeout: 30000 });
  const titled = (name) => page.waitForFunction((n) => document.getElementById('title').textContent === n, name, { timeout: 60000 });
  const lastName = () => page.evaluate(async () => (await (await import('/src/storage.ts')).loadLast())?.name ?? null);

  // 図面がないまま、ボタンを隠して読めないファイルを選ぶ：最初の画面に理由が出て、ボタンも戻る
  await page.waitForFunction(() => !document.getElementById('welcome').classList.contains('hidden'), null, { timeout: 10000 });
  await page.evaluate(() => window.__jww.setUiHidden(true));
  await page.setInputFiles('#file', notJww);
  await page.waitForFunction(() => /JWW・DXF・SXF ファイルではありません/.test(document.querySelector('#welcome .welcome-body p')?.textContent ?? ''), null, { timeout: 10000 });
  {
    const s = await state();
    check('図面がないときに読めないファイルを選ぶと、最初の画面に理由を出し、隠したボタンも戻す',
      s.welcome && !s.loading && !s.uiHidden && !s.scene, s);
  }

  // 図面を開いたあとに読めないファイル・壊れた .jww を開いても、最初の画面で覆わず、前の図面をそのまま使える
  await page.setInputFiles('#file', small);
  await titled('small.jww');
  await page.waitForFunction(() => window.__jww.recent.some((r) => r.name === 'small.jww'), null, { timeout: 10000 });
  await page.waitForFunction(() => localStorage.getItem('jww-viewer:opening') === null, null, { timeout: 10000 });
  await page.evaluate(() => { window.__prevScene = window.__jww.scene; });
  for (const [label, file, why] of [['JWW でないファイル', notJww, 'JWW・DXF・SXF ファイルではありません'], ['壊れた .jww', brokenJww, '途中で終わっています']]) {
    await page.setInputFiles('#file', file);
    await hintHas(why);
    await page.waitForFunction(() => document.getElementById('loading').classList.contains('hidden'), null, { timeout: 30000 });
    const s = await state();
    const same = await page.evaluate(() => window.__jww.scene === window.__prevScene);
    check(`図面を開いたまま${label}を開くと、知らせだけ出して前の図面を残す（最初の画面で覆わない）`,
      !s.welcome && !s.loading && s.title === 'small.jww' && same && /読み込めませんでした/.test(s.hint) && s.opening === null, { ...s, same });
  }

  // 表示の準備で止まった図面：前の図面を残して知らせ、最近の一覧にも前回の図面にも入れない
  {
    await page.evaluate(() => { window.__jww.onLoaded = () => { throw new Error('テスト用の失敗'); }; });
    const bad = { name: 'throws.jww', mimeType: 'application/octet-stream', buffer: Buffer.from(makeJww({ entities: [{ line: [0, 0, 1, 1] }] })) };
    await page.setInputFiles('#file', bad);
    await hintHas('表示できません');
    await page.evaluate(() => { delete window.__jww.onLoaded; });
    await page.waitForTimeout(800);
    const s = await state();
    const same = await page.evaluate(() => window.__jww.scene === window.__prevScene);
    const last = await lastName();
    check('表示の準備で止まった図面は、前の図面を残して知らせ、最近の一覧にも前回の図面にも入れない',
      same && s.title === 'small.jww' && !s.welcome && !s.recent.includes('throws.jww') && last === 'small.jww' && s.opening === null,
      { ...s, same, last });
  }

  // 一部未表示の印：上限に当たって実際に図形が欠けた図面だけ、図面名の下に「⚠ 一部未表示」を出し続ける
  const missingUi = () => page.evaluate(() => ({
    line: !document.getElementById('btn-missing').classList.contains('hidden'),
    full: !document.getElementById('btn-missing-full').classList.contains('hidden'),
    hint: document.getElementById('hint').textContent,
  }));
  {
    const ui = await missingUi();
    check('欠けていない図面では「⚠ 一部未表示」を出さない', !ui.line && !ui.full, ui);
  }

  // 同じ部品を何度も配置する入れ子（数 KB）：打ち切って表示し、一部を表示していないと知らせる
  {
    const bomb = { name: 'bomb.jww', mimeType: 'application/octet-stream', buffer: Buffer.from(nestedBomb(9, 10)) };
    const t0 = Date.now();
    await page.setInputFiles('#file', bomb);
    await titled('bomb.jww');
    const ms = Date.now() - t0;
    const ui = await missingUi();
    check('入れ子の部品の爆弾は、打ち切って表示し、一部を表示していないと知らせて「⚠ 一部未表示」を出す',
      /一部の図形を表示していません/.test(ui.hint) && ui.line && ms < 60000, { ms, ...ui, bytes: bomb.buffer.length });
  }

  // 線分の上限：大きな円（1 つ 720 本、7,000 個で約 504 万本＝上限 500 万本を超える）・寸法・部品の図面。内訳は数えた数のとおり、全画面でも印が残り、累進のパネルにも注意を出す
  {
    const entities = [];
    for (let i = 0; i < 7000; i++) entities.push({ arc: [i * 100, 0, 5000, 0, Math.PI * 2, true] });
    for (let i = 0; i < 10; i++) entities.push({ dim: [0, 100 + i * 10, 100, 100 + i * 10], value: '100' });
    for (let i = 0; i < 3; i++) entities.push({ ref: 2, at: [0, 500 + i * 10] });
    const file = { name: 'circles.jww', mimeType: 'application/octet-stream', buffer: Buffer.from(makeJww({ entities, defs: [{ no: 2, entities: [{ line: [0, 0, 5, 0] }] }] })) };
    // 段階 A-3：M（K の予定で量の予算で止める）が入っている版では、この図面は予算の中なので全部表示する。
    // それを確かめてから、線分の上限で止まる形（M を切る＝K を使えない端末と同じ読み方）でこの先を確かめる
    const mOn = await page.evaluate(async () => { const s = (await import('/src/stage5.ts')).stage5(); return s.mDraw && s.kDraw; });
    if (mOn) {
      await page.setInputFiles('#file', { ...file, name: 'circles-m.jww' });
      await titled('circles-m.jww');
      const m = await page.evaluate(() => ({ kPlan: !!window.__jww.scene.kPlan, missing: window.__jww.scene.missing ?? null, method: window.__jww.renderer.lineMethod.method }));
      const uiM = await missingUi();
      check('M が入っていれば、線分 500 万本を超える円の図面も K の予定で全部表示し「⚠ 一部未表示」を出さない', m.kPlan && m.missing === null && m.method === 'k' && !uiM.line, { ...m, line: uiM.line });
      await page.evaluate(() => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ mDraw: false })));
    }
    await page.setInputFiles('#file', file);
    await titled('circles.jww');
    const ui = await missingUi();
    const missing = await page.evaluate(() => window.__jww.scene.missing);
    check('線分の上限で欠けた図面は「⚠ 一部未表示」を出す', ui.line && /一部の図形を表示していません/.test(ui.hint), ui);
    await page.click('#btn-missing');
    await page.waitForTimeout(200);
    const detail = await page.evaluate(() => ({
      open: !document.getElementById('missing-panel').classList.contains('hidden'),
      text: document.getElementById('missing-body').textContent,
    }));
    const want = [`${missing.none.arc.toLocaleString()} 個`, '寸法：線が欠けている（数字は表示）10 個', '部品（ブロック）の配置：まったく表示していない3 個', '線分の数が上限'];
    check('押すと内訳（種類・数・原因）を出す', detail.open && want.every((w) => detail.text.includes(w)), { missing, text: detail.text });
    await page.click('#btn-missing-close');
    await page.click('#btn-ui-hide');
    await page.waitForTimeout(200);
    const full = await page.evaluate(() => {
      const b = document.getElementById('btn-missing-full');
      return { shown: getComputedStyle(b).display !== 'none', topbar: getComputedStyle(document.getElementById('topbar')).display };
    });
    check('ボタンを隠しても、一部未表示の印は残る', full.shown && full.topbar === 'none', full);
    await page.click('#btn-missing-full');
    await page.waitForTimeout(200);
    const back = await page.evaluate(() => ({
      hidden: document.body.classList.contains('ui-hidden'),
      open: !document.getElementById('missing-panel').classList.contains('hidden'),
    }));
    check('隠しているあいだの印を押すと、ボタンを戻して内訳を出す', !back.hidden && back.open, back);
    await page.click('#btn-missing-close');
    await page.click('#btn-tool-ruishin');
    await page.waitForTimeout(200);
    const rs = await page.evaluate(() => ({
      note: document.querySelector('#ruishin-body .missing-ruishin')?.textContent ?? '',
      hint: document.getElementById('hint').textContent,
    }));
    check('累進のパネルに「寸法が欠けている可能性」を出し、初めて開いたときはお知らせにも出す',
      /寸法が欠けている可能性/.test(rs.note) && /寸法が欠けている可能性/.test(rs.hint), rs);
    await page.click('#btn-tool-measure');
    await page.waitForTimeout(200);
    const flag = await page.evaluate(() => {
      const b = document.getElementById('readout-missing');
      const r = b.getBoundingClientRect();
      const p = document.getElementById('readout').getBoundingClientRect();
      return { shown: !b.classList.contains('hidden') && r.width > 0, onEdge: r.top < p.top && r.bottom > p.top };
    });
    check('計測のあいだも、計測のパネルの縁に「⚠ 一部未表示」を出す（パネルの高さは変えない）', flag.shown && flag.onEdge, flag);
    const marks = await page.evaluate(() => window.__jww.scene.texts.filter((t) => t.lost).length);
    check('寸法線の出ない寸法の数字（10 個）に印を付ける', marks === 10, { marks });
    await page.setInputFiles('#file', small);
    await titled('small.jww');
    const after = await missingUi();
    const flagAfter = await page.evaluate(() => document.getElementById('readout-missing').classList.contains('hidden'));
    check('欠けていない図面を開き直すと「⚠ 一部未表示」を消す', !after.line && !after.full && flagAfter, after);
  }

  // 寸法の列の途中で上限に当たった図面：累進の列を「一部欠け」として見分ける
  {
    const per = 720, cap = 5_000_000, keep = 5;
    const before = cap - keep * 3;
    const circles = Math.floor(before / per);
    const entities = [];
    for (let i = 0; i < before - circles * per; i++) entities.push({ line: [-1000, -1000 - i, -990, -1000 - i] });
    for (let i = 0; i < circles; i++) entities.push({ arc: [100000 + i * 100, 0, 5000, 0, Math.PI * 2, true] });
    for (let k = 0; k < 10; k++) entities.push({ dim: [k * 1000, 500, (k + 1) * 1000, 500], value: '1000' });
    const file = { name: 'chain.jww', mimeType: 'application/octet-stream', buffer: Buffer.from(makeJww({ entities })) };
    await page.setInputFiles('#file', file);
    await titled('chain.jww');
    await page.click('#btn-tool-ruishin');
    await page.click('#btn-ruishin-on');
    await page.waitForTimeout(200);
    const list = await page.evaluate(() => ({
      body: document.getElementById('ruishin-body').textContent,
      broken: window.__jww.chains.map((c) => c.broken ?? null),
    }));
    check('一部欠けの列があることを累進のパネルに書く', /一部欠けの列が 1 列/.test(list.body) && JSON.stringify(list.broken) === '[[5000]]', list);
    const picked = await page.evaluate(() => {
      const a = window.__jww;
      a.activeChain = a.chains[0].id;
      a.updateRuishinPanel();
      return {
        tag: !document.getElementById('ruishin-broken').classList.contains('hidden'),
        body: document.getElementById('ruishin-body').textContent,
      };
    });
    check('一部欠けの列を選ぶと「⚠ 一部欠け」の札と、累計が列の全体ではないことを出す',
      picked.tag && /累計は列の全体ではありません/.test(picked.body), picked);
    await page.evaluate(() => { const a = window.__jww; a.activeChain = -1; a.setRuishinOn(false); });
    await page.click('#btn-tool-measure');
    // 線分の上限の確かめのために切った M を戻す（M が入っている版だけ切っていた）
    await page.evaluate(() => { if (localStorage.getItem('jww-viewer:dev-stage5') === '{"mDraw":false}') localStorage.removeItem('jww-viewer:dev-stage5'); });
  }

  // 端末に保存した図面（次に起動したとき開くものと、最近の一覧の中身）が、元のファイルと 1 バイトも違わないか（SHA-256）
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const savedSha = (name) => page.evaluate(async (n) => {
    const st = await import('/src/storage.ts');
    for (let i = 0; i < 200; i++) {
      const last = await st.loadLast();
      if (last?.name === n) {
        const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
        const recent = (await st.listRecent()).find((r) => r.name === n);
        const data = recent ? await st.loadRecent(recent.key) : null;
        return { last: await hex(last.buffer), recent: data ? await hex(data) : null, bytes: last.buffer.byteLength };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }, name);
  {
    await page.setInputFiles('#file', small);
    await titled('small.jww');
    const got = await savedSha('small.jww');
    const want = sha(small.buffer);
    check('保存した図面は元のファイルと SHA-256 まで同じ（次に起動したとき開くもの・最近の一覧の中身）',
      got?.last === want && got?.recent === want, { got, want });
  }

  // 大きい検証図面（あれば）：ボルトの 50MB の ZIP（線 1,020,056 本だけ）。何も欠けておらず、「一部未表示」を出さない
  {
    const zip = path.join(root, 'samples', 'large', 'JWW_test_50MB.zip');
    if (fs.existsSync(zip)) {
      const t0 = Date.now();
      await page.setInputFiles('#file', zip);
      await titled('JWW_test_50MB.jww');
      const ui = await missingUi();
      const segs = await page.evaluate(() => window.__jww.scene.linePos.length / 4);
      check('50MB の検証図面（ZIP）は全部の線を出し、「⚠ 一部未表示」も警告も出さない',
        !ui.line && !ui.full && segs === 1_020_056 && !/一部の図形/.test(ui.hint), { ...ui, segs, ms: Date.now() - t0 });
      // ZIP の中の図面を Node で展開したものと、保存した中身を比べる
      const z = fs.readFileSync(zip);
      const local = z.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      const method = z.readUInt16LE(local + 8);
      const csize = z.readUInt32LE(local + 18);
      const start = local + 30 + z.readUInt16LE(local + 26) + z.readUInt16LE(local + 28);
      const raw = z.subarray(start, start + csize);
      const want = sha(method === 0 ? raw : zlib.inflateRawSync(raw));
      const got = await savedSha('JWW_test_50MB.jww');
      check('50MB の ZIP から開いた図面も、保存した中身が展開したものと SHA-256 まで同じ', got?.last === want && got?.recent === want, { got, want });
    } else {
      console.log('SKIP: samples/large/JWW_test_50MB.zip が無いので 50MB の検証図面は確かめていません');
    }
  }

  // 開いている途中で落ちた図面は、次に起動したとき自動では開かない。別の図面を開き直せば元に戻る
  {
    // small.jww はもう開いている（図面名では、開き直しが始まったかを見分けられない）ので、読み込みが始まって終わるのを待つ
    const seq = await page.evaluate(() => window.__jww.loadSeq);
    await page.setInputFiles('#file', small);
    await page.waitForFunction((n) => window.__jww.loadSeq > n && !window.__jww.active && !window.__jww.earlyReading, seq, { timeout: 60000 });
    await titled('small.jww');
    await page.waitForFunction(() => localStorage.getItem('jww-viewer:opening') === null, null, { timeout: 10000 });
    await page.waitForFunction(async () => (await (await import('/src/storage.ts')).loadLast())?.name === 'small.jww', null, { timeout: 10000 });
    const cleared = await state();
    check('描き終えたら、開いている途中の印を消す', cleared.opening === null, cleared);

    // 開いた直後に読み込み直しても（落ちたのではないので）、次も前回の図面を開く
    await page.setInputFiles('#file', small);
    await titled('small.jww');
    await page.reload({ waitUntil: 'networkidle' });
    let quick = true;
    await titled('small.jww').catch(() => { quick = false; });
    check('開いた直後に読み込み直しても、前回の図面を開く', quick, await state());
    await page.waitForFunction(() => localStorage.getItem('jww-viewer:opening') === null, null, { timeout: 10000 });

    // 描いている途中で落ちたのと同じ状態を作って起動し直す（落ちたときは、ページを閉じるときの後片付けが届かない）
    await page.evaluate(() => window.addEventListener('pagehide', () => localStorage.setItem('jww-viewer:opening', 'small.jww')));
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => !document.getElementById('welcome').classList.contains('hidden'), null, { timeout: 10000 });
    await page.waitForTimeout(500);
    const skipped = await state();
    check('前回その図面を開いている途中で終わっていたら、自動では開かず、最初の画面で知らせる',
      skipped.welcome && !skipped.scene && !skipped.loading && /自動では開いていません/.test(skipped.welcomeText), skipped);

    check('知らせは原因を決めつけず、考えられることと、できることを書く',
      /とても大きい場合などに起こることがあります/.test(skipped.welcomeText) && /「図面を開く」から開き直してください/.test(skipped.welcomeText)
        && !/メモリ/.test(skipped.welcomeText), skipped);
    check('「ファイル」などから選んだ図面のときは「もう一度開く」を出さない',
      await page.evaluate(() => document.getElementById('btn-retry-open').classList.contains('hidden')), skipped);

    // 一覧から開き直して描き終えれば、次からはまた自動で開く
    await page.click('#btn-open-2');
    await page.click('#recent-list .recent-open');
    await titled('small.jww');
    await page.waitForFunction(() => localStorage.getItem('jww-viewer:opening') === null, null, { timeout: 10000 });
    await page.reload({ waitUntil: 'networkidle' });
    let restored = true;
    await titled('small.jww').catch(() => { restored = false; });
    check('開き直して描き終えれば、次に起動したときはまた前回の図面を開く', restored, await state());
  }

  // 前回の図面とは別の図面を開いている途中で落ちたときも、自動では何も開かない（前回の図面は一覧から開ける）。
  // 1.4 までは前回の図面を黙って開き直していたので、落ちたことが分からなかった
  {
    await page.evaluate(() => window.addEventListener('pagehide', () => localStorage.setItem('jww-viewer:opening', 'とても大きい図面.jww')));
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => !document.getElementById('welcome').classList.contains('hidden'), null, { timeout: 10000 });
    await page.waitForTimeout(500);
    const s = await state();
    const last = await lastName();
    check('前回の図面とは別の図面を開いている途中で落ちても、自動では開かず、その図面の名前で知らせる（前回の図面は残る）',
      s.welcome && !s.scene && !s.loading && /「とても大きい図面\.jww」を開いている途中/.test(s.welcomeText) && last === 'small.jww' && s.recent.includes('small.jww'),
      { ...s, last });
    // 一覧から前回の図面を開けば、印は消えて元に戻る
    await page.click('#btn-open-2');
    await page.click('#recent-list .recent-open');
    await titled('small.jww');
    await page.waitForFunction(() => localStorage.getItem('jww-viewer:opening') === null, null, { timeout: 10000 });
    check('一覧から開けば、開いている途中の印は消える', (await state()).opening === null);
  }

  // 渡された図面（iOS アプリ）を止めたとき：最初の画面に「もう一度開く」を出し、押したときだけ開く。
  // ほかの図面を開けたら、止めた写しを片付ける（ここでは受け取りの口の代わりに、止めた図面を直接置いて確かめる）
  {
    const r = await page.evaluate(async () => {
      const app = window.__jww;
      const log = { retry: 0, discard: 0 };
      window.__heldLog = log;
      app.heldIncoming = { name: '渡された図面.jww', retry: async () => { log.retry++; return true; }, discard: async () => { log.discard++; } };
      app.showInterrupted('渡された図面.jww');
      const btn = document.getElementById('btn-retry-open');
      const shown = !btn.classList.contains('hidden');
      const text = document.querySelector('#welcome .welcome-body p')?.textContent ?? '';
      btn.click();
      await new Promise((res) => setTimeout(res, 50));
      const afterClick = { retry: log.retry, hidden: btn.classList.contains('hidden'), held: !!app.heldIncoming };
      // 止めたまま別の図面を開けた → 写しを片付ける
      app.heldIncoming = { name: '渡された図面.jww', retry: async () => { log.retry++; return true; }, discard: async () => { log.discard++; } };
      app.showInterrupted('渡された図面.jww');
      return { shown, text, afterClick, log };
    });
    check('止めた渡された図面は、最初の画面に「もう一度開く」を出し、文は再試行を促す',
      r.shown && /「渡された図面\.jww」を開いている途中/.test(r.text) && /もう一度お試しください/.test(r.text), r);
    check('「もう一度開く」を押すと 1 回だけ開き直し、ボタンを隠す', r.afterClick.retry === 1 && r.afterClick.hidden && !r.afterClick.held, r);
    await page.click('#btn-open-2');
    await page.click('#recent-list .recent-open');
    await titled('small.jww');
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => ({ held: !!window.__jww.heldIncoming, hidden: document.getElementById('btn-retry-open').classList.contains('hidden') }));
    const discarded = await page.evaluate(() => window.__heldLog.discard === 1 && window.__heldLog.retry === 1);
    check('止めたまま別の図面を開けたら、止めた写しを片付け、「もう一度開く」を消す', !after.held && after.hidden && discarded, after);
  }

  await ctx.close();
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ results, 失敗: failed.length, errors: errors.slice(0, 5) }, null, 2));
await browser.close();
await srv.close();
process.exit(failed.length ? 1 : 0);
