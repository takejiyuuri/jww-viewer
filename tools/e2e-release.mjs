// 端末に保存できていない大きな図面を、確かめてから先に閉じる試作（I-006・D-218、既定は切）を、アプリの画面で確かめる。
//   node tools/e2e-release.mjs [画面の写しを置くフォルダ]
// 図面はその場で組み立てる。保存できない状態は、図面の中身の置き場への書き込みを失敗させて作る。大きさの条件は開発用の記録で 0 にする
//   1. 切・保存できている・小さい図面：聞かない（今までどおり）
//   2. 「やめる」：前の図面・計測の途中・記録・見ている所がそのまま
//   3. 「開く」：前の図面を手放してから次を開く
//   4. 「開く」のあと開けなかった：最初の画面に戻って知らせる。前の図面を開き直すと、計測の途中・記録・累進の起点が元どおり
//   5. 聞いている途中・開いている途中に別の図面が来た：新しいほうを優先し、窓も読み込み中も残らない
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const shots = process.argv[2] ? path.resolve(process.argv[2]) : null;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-release-'));
const put = (name, bytes) => { const f = path.join(dir, name); fs.writeFileSync(f, bytes); return f; };
const drawing = (k) => ({ scale: 50, entities: [
  ...Array.from({ length: 200 }, (_, i) => ({ line: [(i % 20) * 20, Math.floor(i / 20) * 20, (i % 20) * 20 + 12 + k, Math.floor(i / 20) * 20 + 9] })),
  ...[0, 1, 2, 3].map((i) => ({ dim: [i * 40, -20, i * 40 + 40, -20], value: '2000' })),
] });
const A = put('a.jww', makeJww(drawing(0)));
const B = put('b.jww', makeJww(drawing(1)));
const C = put('c.jww', makeJww(drawing(2)));
const broken = put('broken.jww', makeJww(drawing(3)).slice(0, -3000));
const srv = await startServer({ port: 5359, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};

async function start({ on = true, stored = false, min = 0 } = {}) {
  const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  await context.addInitScript(({ on, stored, min }) => {
    localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ askRelease: on, releaseMinBytes: 0, ...(min === null ? {} : { askReleaseMinBytes: min }) }));
    if (stored) return;
    const add = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (v, k) {
      if (this.name === 'recent-data' && v instanceof ArrayBuffer) throw new DOMException('空きが足りない（検査）', 'QuotaExceededError');
      return add.call(this, v, k);
    };
  }, { on, stored, min });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/GL Driver|GPU stall/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(srv.url);
  await page.waitForFunction(() => window.__jww);
  const asking = () => page.evaluate(() => !document.getElementById('confirm-dialog').classList.contains('hidden'));
  /** 読み込みが終わるか、聞く窓が出るまで待つ */
  const rest = async () => {
    await page.waitForTimeout(250);
    await page.waitForFunction(() => !document.getElementById('confirm-dialog').classList.contains('hidden')
      || (!window.__jww.active && !window.__jww.earlyReading && document.getElementById('loading').classList.contains('hidden')));
    // 開き終えた印（描き終えて 0.4 秒後）が付くまで
    await page.waitForTimeout(700);
  };
  const pick = async (f) => { await page.setInputFiles('#file', f); await rest(); };
  // 出た直後の押し間違いよけを越えてから押す
  const answer = async (yes) => { await page.waitForTimeout(600); await page.click(yes ? '#btn-confirm-ok' : '#btn-confirm-cancel'); await rest(); };
  const state = () => page.evaluate(() => {
    const a = window.__jww;
    return {
      title: document.getElementById('title').textContent, scene: !!a.scene, shapes: a.scene?.entities.count ?? 0,
      records: a.records.map((r) => `${r.no} ${r.value}`), points: a.points.map((p) => [p.x, p.y, p.scale]), value: document.getElementById('readout-value').textContent,
      view: a.view && [a.view.cx, a.view.cy, a.view.zoom], origins: a.originMems.filter((m) => m.origin).map((m) => [m.origin.x, m.origin.y]), ruishin: a.ruishinOn,
      loading: !document.getElementById('loading').classList.contains('hidden'), asking: !document.getElementById('confirm-dialog').classList.contains('hidden'),
      welcome: !document.getElementById('welcome').classList.contains('hidden'), note: document.querySelector('#welcome .welcome-body p')?.textContent ?? '',
      hint: document.getElementById('hint').textContent, opening: localStorage.getItem('jww-viewer:opening'),
    };
  });
  /** 1 件記録し、もう 1 つ測りかけ、累進の起点を動かしておく */
  const work = async () => page.evaluate(() => {
    const a = window.__jww;
    a.ortho = false;
    const hit = (x, y) => a.snapIndex.query(x, y, 0.5);
    a.addPoint(hit(0, 0)); a.addPoint(hit(12, 9)); a.recordMeasure();
    a.addPoint(hit(20, 0)); a.addPoint(hit(32, 9));
    a.setRuishinOn(true);
    a.setOrigin(a.chains[0].id, { x: 80, y: -20 });
    a.view = { cx: 50, cy: 40, zoom: 3 };
    a.requestDraw(true);
  });
  const shot = async (n) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${n}.png`) }); } };
  return { context, page, errors, asking, rest, pick, answer, state, work, shot };
}
const same = (a, b, keys = ['title', 'shapes', 'records', 'points', 'value', 'view', 'origins', 'ruishin']) => keys.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
const calm = (s) => !s.loading && !s.asking && s.opening === null;

// 1. 聞かないとき
for (const [name, opt] of [['切', { on: false }], ['保存できている図面', { stored: true }], ['小さい図面（和が 100MB 未満）', { min: null }]]) {
  const p = await start(opt);
  await p.pick(A);
  await p.pick(B);
  const s = await p.state();
  check(`${name}：聞かずに開く（今までどおり）`, s.title === 'b.jww' && calm(s), s);
  await p.pick(broken);
  const t = await p.state();
  check(`${name}：次が開けなければ、前の図面のまま`, t.title === 'b.jww' && t.scene && calm(t), t);
  check(`${name}：エラーが出ていない`, p.errors.length === 0, p.errors);
  await p.context.close();
}

{
  const p = await start();
  await p.pick(A);
  await p.work();
  // 記録は端末に残るので、ふだんは消えない（e2e-recstore.mjs）。ここでは残す先がないときの、これまでの確かめ方を見る
  await p.page.evaluate(() => window.__jww.recStore?.leave());
  const before = await p.state();
  check('用意：記録 1 件・測りかけ 1 つ・累進の起点を動かしてある', before.records.length === 1 && before.points.length === 2 && before.ruishin && before.origins.length === 1, before);
  // 2. やめる
  // 記録があるので「消えます」を先に聞くのは、ファイルを選ぶ前（ここでは直に選ぶので出ない）
  await p.pick(B);
  const text = await p.page.evaluate(() => document.getElementById('confirm-dialog').textContent);
  check('端末に保存できていない大きな図面では、閉じてよいかを聞く', await p.asking() && text.includes('端末の空きが少ないため、前の図面（a.jww）を先に閉じます') && text.includes('計測の記録（1 件）は、開けると消え、'), text);
  await p.shot('1_聞く窓');
  const during = await p.state();
  check('聞いているあいだは、前の図面を持ったまま', during.scene && same(before, during), during);
  await p.answer(false);
  let s = await p.state();
  check('「やめる」：前の図面・計測の途中・記録・累進・見ている所がそのまま', same(before, s) && calm(s) && s.hint.includes('前の図面のままです'), s);
  await p.pick(B);
  await p.page.waitForTimeout(600);
  await p.page.keyboard.press('Escape');
  await p.rest();
  s = await p.state();
  check('窓の外を押す・Esc でも「やめる」と同じ', same(before, s) && calm(s), s);

  // 4. 開くを選んだが、開けなかった
  await p.pick(broken);
  await p.answer(true);
  s = await p.state();
  check('「開く」のあと開けなければ、最初の画面に戻り、前の図面は戻せないことと、記録が残っていることを知らせる',
    !s.scene && s.welcome && calm(s) && s.note.includes('a.jww') && s.note.includes('保存していないので') && s.note.includes('計測の記録（1 件）は消していません'), s);
  await p.shot('2_開けなかったとき');
  await p.pick(A);
  s = await p.state();
  check('前の図面を開き直すと、計測の途中・記録・累進の起点・見ている所が元どおり', same(before, s) && calm(s), { before, s });

  // 5. 聞いている途中に、別の図面が渡された
  await p.pick(B);
  const mid = await p.asking();
  await p.page.evaluate(async (bytes) => { void window.__jww.load(Uint8Array.from(bytes).buffer, 'c.jww'); }, [...fs.readFileSync(C)]);
  await p.page.waitForTimeout(300);
  s = await p.state();
  check('聞いている途中に別の図面が来たら、新しいほうについて聞き直す（前の窓は「やめる」になる）', mid && s.asking && same(before, s) && await p.page.evaluate(() => document.getElementById('confirm-text').textContent.includes('c.jww')), s);
  await p.answer(true);
  s = await p.state();
  check('そこで「開く」と、新しいほうが開く（前の窓の図面は開かない）', s.title === 'c.jww' && s.records.length === 0 && calm(s), s);

  // 3. 手放してから開く
  await p.page.evaluate(() => { const a = window.__jww; const f = a.parse.bind(a); a.parse = (...x) => { window.__sceneAtParse = !!a.scene; return f(...x); }; });
  await p.pick(B);
  await p.answer(true);
  s = await p.state();
  check('「開く」：前の図面のデータを手放してから解析し、次の図面が開く', s.title === 'b.jww' && calm(s) && await p.page.evaluate(() => window.__sceneAtParse) === false, s);

  // 手放したあとの解析の途中に、別の図面（それも開けない）が来た
  await p.work();
  const b2 = await p.state();
  await p.pick(C);
  await p.page.waitForTimeout(600);
  await p.page.evaluate(async (bytes) => {
    const a = window.__jww;
    document.getElementById('btn-confirm-ok').click();
    // 手放し終えるまで待ってから、もう 1 枚を渡す
    while (a.scene) await new Promise((r) => setTimeout(r, 0));
    void a.load(Uint8Array.from(bytes).buffer, 'broken.jww');
  }, [...fs.readFileSync(broken)]);
  await p.rest();
  s = await p.state();
  check('手放したあとに別の図面が来て、それも開けなければ、最初の画面に戻り記録は控えてある', !s.scene && s.welcome && calm(s) && s.note.includes('計測の記録（1 件）は消していません'), s);
  await p.pick(B);
  s = await p.state();
  check('そのあと前の図面を開き直しても、計測の途中・記録が元どおり', same(b2, s) && calm(s), { b2, s });
  check('エラーが出ていない', p.errors.length === 0, p.errors);
  await p.context.close();
}
await browser.close();
await srv.close();
console.log(failures ? `${failures} 件 NG` : 'すべて OK');
process.exit(failures ? 1 : 0);
