/**
 * iPhone シミュレータの中で、記録の保存を確かめる手順（VITE_RECSIM=on のビルドだけに入る。tools/recstore-sim.sh が動かす）。
 * 外側（シェル）が Documents/recsim-mode.txt に何をするかを書いて起動し、アプリは結果を Documents/recsim-<名前>.json に書く。
 */
import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { formatLength, measureLengths } from '../measure/measure.ts';
import { Inbox } from '../share/inbox.ts';
import { makePack, openPack, packName, type SharedRecord } from '../share/pack.ts';
import { clearShared, nativeShare, shareFiles, type Sent } from '../share/send.ts';
import { emptyDoc, newUid, type RecordDoc, type SavedRecord } from './doc.ts';
import { FileRecordStore, HEAD_MAX, decodeFile, encodeFile, nativeFiles } from './filestore.ts';
import { CHUNK, drawingId, sha256 } from './identity.ts';
import { RecordKeeper } from './keeper.ts';
import type { RecordsSession } from './session.ts';
import { newChange } from './store.ts';

/** 画面の側（検査だけなので、要る所だけを写す） */
export interface SimApp {
  records: Array<{ no: number; value: string; uid?: string; name?: string; outside?: boolean }>;
  points: Array<{ x: number; y: number; glayer: number; kind: 'free'; scale: null }>;
  scene: unknown;
  updateReadout(): void;
  recordMeasure(): void;
  openSample(): void;
  view: unknown;
}

const docs = { directory: Directory.Documents, encoding: Encoding.UTF8 } as const;
const put = (name: string, v: unknown): Promise<unknown> => Filesystem.writeFile({ ...docs, path: `recsim-${name}.json`, data: JSON.stringify(v) });
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const KILL_ID = 'e5'.repeat(32);

const rec = (no: number): SavedRecord => ({
  uid: newUid(), no, mode: 'area', name: '外壁 南面 2階', value: '24.000 m²', detail: '外周 20.000 m ／ 4 点', raw: 24e6, scale: 50, fixedScale: false, scaleText: '1/50',
  points: [0, 1, 2, 3].map((i) => ({ x: 12.345678901 + i, y: -98.7654321 - no, glayer: 0, kind: 'endpoint' as const, scale: 50 })), color: 'orange', height: 1000, time: Date.now(),
});
const docOf = (id: string, n: number): RecordDoc => ({ ...emptyDoc(id, '1階平面図.jww', 21608, null), records: Array.from({ length: n }, (_, i) => rec(i + 1)), nextNo: n + 1, savedAt: Date.now() });
const med = (t: number[]): number => +t.slice().sort((a, b) => a - b)[t.length >> 1].toFixed(1);
const max = (t: number[]): number => +Math.max(...t).toFixed(1);

/** 端末の仕組みとファイルの部品の実際の動き・速さ */
async function env(): Promise<unknown> {
  const out: Record<string, unknown> = { ua: navigator.userAgent, origin: location.origin, secure: isSecureContext, subtle: !!globalThis.crypto?.subtle };
  const big = new ArrayBuffer(100 * 1048576);
  const v = new Uint32Array(big);
  for (let i = 0; i < v.length; i += 512) v[i] = i * 2654435761;
  let t = performance.now();
  await drawingId(big);
  out['指紋100MB_ms'] = Math.round(performance.now() - t);
  const small = big.slice(0, CHUNK + 100);
  const own = async (d: Uint8Array): Promise<Uint8Array> => sha256(d);
  t = performance.now();
  const idOwn = await drawingId(small, () => false, own);
  out['自前4MB_ms'] = Math.round(performance.now() - t);
  out['端末と自前で同じ'] = idOwn === await drawingId(small);

  const ops = await nativeFiles();
  const store = new FileRecordStore(ops);
  for (const n of [50, 200, 1000]) {
    const id = n.toString(16).padStart(64, '0');
    const d = docOf(id, n);
    await store.load(id);
    const times: number[] = [];
    for (let i = 0; i < 30; i++) {
      const s = performance.now();
      await store.save({ ...d, savedAt: Date.now() }, newChange());
      times.push(performance.now() - s);
    }
    const s = performance.now();
    const back = await new FileRecordStore(ops).load(id);
    out[`${n}件`] = { KB: Math.round(encodeFile(d, 1).length / 1024), '保存ms': med(times), '保存の最大ms': max(times), '読み戻しms': +(performance.now() - s).toFixed(1),
      '同じ中身': back.kind === 'ok' && JSON.stringify(back.doc.records) === JSON.stringify(d.records) };
  }
  let s = performance.now();
  out['一覧'] = (await store.list()).map((x) => [x.name, x.count]);
  out['一覧ms'] = +(performance.now() - s).toFixed(1);
  // 値・名前・点が残っているファイルの数。記録の見分けは英数字のでたらめな並びで、「jww」などがたまたま入ることがあるので、見分けには出ない形の言葉で探す
  const texts = async (): Promise<string[]> => Promise.all((await ops.list()).filter((f) => /^0+[0-9a-f]+\./.test(f.name)).map((f) => ops.read(f.name)));
  const plain = (t: string): string => t.replace(/\\u([0-9a-f]{4})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  const withValues = (list: string[]): number => list.filter((t) => ['.jww', '平面図', '外壁', '外周', '"points"', '"value"', '24.000'].some((w) => plain(t).includes(w))).length;
  out['消す前に値があるファイル'] = withValues(await texts());
  for (const n of [50, 200, 1000]) await store.remove(n.toString(16).padStart(64, '0'));
  // 図面ごと消したあとに残るのは、消した印（見分けと計測した時刻）だけ
  out['消したあとの一覧'] = (await store.list()).length;
  const left = await texts();
  out['消したあとに残った値'] = withValues(left);
  out['消した印'] = left.map((t) => (JSON.parse(t.slice(t.indexOf('\n') + 1)) as RecordDoc).gone.length).sort((a, b) => a - b);

  // 部品の動き：見出しだけの部分読み、名前の変更で行き先がどうなるか
  await ops.write('t1', `${'x'.repeat(HEAD_MAX - 5)}ABCDEFGH`);
  out['部分読み'] = (await ops.read('t1', HEAD_MAX)).endsWith('ABCDE');
  await ops.write('t2', 'old');
  out['行き先がある名前の変更'] = await Filesystem.rename({ from: 'MeasureRecords/t1', to: 'MeasureRecords/t2', directory: Directory.Library, toDirectory: Directory.Library })
    .then(async () => `できる（${(await ops.read('t2')).length} 文字）`, (e: unknown) => `失敗：${String(e)}`);
  for (const f of await ops.list()) if (/^t\d/.test(f.name)) await ops.remove(f.name);
  s = performance.now();
  return out;
}

/** 書き続ける。書き終えた回数は別のファイルに書き足していく（外から強制終了される） */
async function kill(): Promise<void> {
  const store = new FileRecordStore(await nativeFiles());
  const r = await store.load(KILL_ID);
  const acks = await Filesystem.readFile({ ...docs, path: 'recsim-acks.txt' }).then((x) => String(x.data).trim().split('\n').map(Number), () => [0]);
  // 書き足しの途中で止まった最後の 1 行は数字が短くなるだけなので、大きいほうで見る
  const acked = Math.max(...acks.filter((n) => Number.isFinite(n)));
  const seq = r.kind === 'ok' ? r.doc.nextNo : 0;
  await Filesystem.appendFile({ ...docs, path: 'recsim-launches.txt', data: `${JSON.stringify({ kind: r.kind, recovered: r.kind === 'ok' && r.recovered, count: r.kind === 'ok' ? r.doc.records.length : 0, dropped: r.kind === 'ok' ? r.dropped : 0, seq, acked })}\n` });
  const d = r.kind === 'ok' ? r.doc : docOf(KILL_ID, 200);
  for (let n = Math.max(seq, 1000) + 1; ; n++) {
    await store.save({ ...d, nextNo: n, savedAt: Date.now() }, newChange());
    await Filesystem.appendFile({ ...docs, path: 'recsim-acks.txt', data: `${n}\n` });
  }
}

const DEL_ID = 'f6'.repeat(32);
/**
 * 200 件の図面で、いちばん古い 1 件を消して新しい 1 件を足すことを続ける。n 回目のあとは番号 n+1〜n+200。
 * 書き終えた回数より前の番号が起動し直したときにあれば、消した記録が戻ったことになる（外から強制終了される）
 */
async function killDelete(): Promise<void> {
  const store = new FileRecordStore(await nativeFiles());
  const r = await store.load(DEL_ID);
  const acks = await Filesystem.readFile({ ...docs, path: 'recsim-delacks.txt' }).then((x) => String(x.data).trim().split('\n').map(Number), () => [0]);
  const acked = Math.max(...acks.filter((n) => Number.isFinite(n)));
  const nos = (d: RecordDoc): [number, number, number] => [d.records.length, d.records[0].no, d.records.at(-1)!.no];
  // 起動してそろえたあと、2 つのファイルのどちらにも、消した記録（いまの先頭より前の番号）が残っていないか
  let stale = 0;
  if (r.kind === 'ok') {
    const ops = await nativeFiles();
    for (const s of ['a', 'b']) {
      const t = await ops.read(`${DEL_ID}.${s}.json`).catch(() => '');
      const f = decodeFile(t, DEL_ID);
      if (f.kind === 'ok' && f.doc.records.some((x) => x.no < r.doc.records[0].no)) stale++;
    }
  }
  await Filesystem.appendFile({ ...docs, path: 'recsim-dellaunches.txt', data: `${JSON.stringify({ kind: r.kind, recovered: r.kind === 'ok' && r.recovered, nos: r.kind === 'ok' ? nos(r.doc) : null, acked, stale })}\n` });
  let d = r.kind === 'ok' ? r.doc : docOf(DEL_ID, 200);
  if (r.kind !== 'ok') await store.save(d, newChange());
  for (;;) {
    const gone = d.records[0];
    const x = rec(d.records.at(-1)!.no + 1);
    d = { ...d, records: [...d.records.slice(1), x], nextNo: x.no + 1, savedAt: Date.now() };
    await store.save(d, { ...newChange(), put: new Set([x.uid]), del: new Map([[gone.uid, gone.time]]) });
    await Filesystem.appendFile({ ...docs, path: 'recsim-delacks.txt', data: `${gone.no}\n` });
  }
}

/** フォルダに書けないようにされた状態での保存（外側が書けないようにしてから起動する） */
async function denied(): Promise<unknown> {
  const states: string[] = [];
  const store = new FileRecordStore(await nativeFiles());
  const keeper = new RecordKeeper(store, (_, st) => states.push(st));
  const r = await keeper.load(KILL_ID);
  if (r.kind !== 'ok') return { kind: r.kind };
  const x = rec(500);
  keeper.save({ ...r.doc, records: [...r.doc.records, x], nextNo: r.doc.nextNo + 1 }, { put: [x.uid] });
  await keeper.flush();
  const state = keeper.state(KILL_ID);
  const again = await new FileRecordStore(await nativeFiles()).load(KILL_ID);
  await put('denied-wait', { state, '前の記録': again.kind === 'ok' ? again.doc.records.length : again.kind });
  // 外側が書けるように戻すのを待って、書き直す
  for (let i = 0; i < 60 && keeper.state(KILL_ID) !== 'saved'; i++) { await wait(500); await keeper.flush(); }
  const last = await new FileRecordStore(await nativeFiles()).load(KILL_ID);
  // ここの 201 件は「保存の仕組み」だけの確認。画面で新しく記録できるのは 50 件まで（RECORDS_MAX は画面の側で見る）
  return { '書けないとき': state, '前の記録': again.kind === 'ok' ? again.doc.records.length : again.kind, '戻したあと': keeper.state(KILL_ID), '件数': last.kind === 'ok' ? last.doc.records.length : last.kind, states };
}

const view = (app: SimApp): unknown => app.records.map((r) => [r.no, r.value, r.name, !!r.outside]);

/** 本物の画面で：見本の図面を開いて記録する／起動し直して、同じ図面で戻るか */
async function ui(app: SimApp, store: RecordsSession, first: boolean): Promise<unknown> {
  app.openSample();
  for (let i = 0; i < 100 && !app.scene; i++) await wait(100);
  await wait(2500);
  if (first) {
    for (const [i, name] of ['廊下 南側', '', '外壁'].entries()) {
      app.points = [{ x: 0, y: i * 10, glayer: 0, kind: 'free', scale: null }, { x: 80 + i, y: i * 10, glayer: 0, kind: 'free', scale: null }];
      app.updateReadout();
      app.recordMeasure();
      if (name) store.rename(app.records[i].uid!, name);
    }
    app.points = [];
    await store.idle();
  }
  document.getElementById('btn-records')!.click();
  await wait(500);
  return { records: view(app), hint: document.getElementById('hint')!.textContent, rows: document.querySelectorAll('#records-panel .record-row').length };
}

/** 記録を 1 件ずつ見る帯・「前の範囲」・一覧を、本物の安全領域（切り欠きなど）のある画面で見る */
async function look(app: SimApp, store: RecordsSession): Promise<unknown> {
  app.openSample();
  for (let i = 0; i < 100 && !app.scene; i++) await wait(100);
  await wait(2500); // 前の記録を戻し終えるまで
  await ui(app, store, app.records.length === 0);
  const box = (e: Element): number[] => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map((v) => Math.round(v)); };
  const shown = (id: string): number[] | null => { const e = document.getElementById(id)!; return e.getBoundingClientRect().height > 0 && getComputedStyle(e).visibility !== 'hidden' ? box(e) : null; };
  const list = { list: shown('records-panel'), summary: document.getElementById('records-summary')!.textContent, screen: [innerWidth, innerHeight] };
  // 白い背景の濃いふちも、本物の画面で見る
  document.querySelector<HTMLElement>('#seg-bg [data-value="light"]')!.click();
  const from = JSON.stringify(app.view);
  document.querySelector<HTMLElement>('#records-list [data-focus]')!.click();
  const nos: string[] = [];
  const bars: unknown[] = [];
  for (let i = 0; i < 3; i++) {
    await wait(300);
    const bar = document.querySelector('.rec-view')!;
    nos.push(bar.querySelector('.rec-view-no')!.textContent!);
    const value = bar.querySelector('.rec-view-value')!;
    bars.push({ bar: box(bar), toolbar: box(document.getElementById('toolbar')!), btns: [...bar.querySelectorAll('.rec-view-btn')].map(box), cut: value.scrollWidth > value.clientWidth + 1 });
    if (i < 2) bar.querySelector<HTMLElement>('[data-by="1"]')!.click();
  }
  // 見ている 3 件目をゴミ箱で消し、「元に戻す」で戻す
  const bin = document.querySelector('.rec-view')!;
  const row = (): number[][] => [bin, ...bin.querySelectorAll('.rec-view-btn')].slice(0, 3).map(box);
  const [recs, at] = [view(app), row()];
  bin.querySelector<HTMLElement>('[data-del]')!.click();
  await wait(300);
  const undo = bin.querySelector<HTMLElement>('[data-undo]')!;
  const gone = { left: app.records.map((r) => r.no), text: bin.querySelector('.rec-view-value')!.textContent, undo: box(undo), prev: box(bin.querySelector('[data-by="-1"]')!), same: JSON.stringify(row()) === JSON.stringify(at) };
  await put('look-gone', gone);
  undo.click();
  await wait(300);
  const undone = JSON.stringify(view(app)) === JSON.stringify(recs) && bin.querySelector('.rec-view-no')!.textContent === '3';
  const fit = document.querySelector('#btn-fit span')!.textContent;
  await put('look-view', { nos });
  await wait(5000); // 外側が画面を写すあいだ待つ
  document.getElementById('btn-fit')!.click();
  await wait(300);
  const back = JSON.stringify(app.view) === from;
  document.getElementById('btn-scale')!.click();
  await wait(400);
  const hits = [...document.querySelectorAll('#info-panel .group-row.pick, #info-panel summary, #seg-bg button')].map((e) => Math.round(e.getBoundingClientRect().height));
  await put('look-info', { hits });
  await wait(5000);
  document.querySelector<HTMLElement>('#seg-bg [data-value="dark"]')!.click();
  document.getElementById('btn-records')!.click();
  await wait(300);
  // 人が押していないので写せないことがある。写せたときだけボタンが変わるかを見る
  const copy = document.getElementById('btn-records-copy')!;
  const size = JSON.stringify(box(copy));
  copy.click();
  await wait(500);
  const copied = { told: document.getElementById('hint')!.textContent, done: copy.classList.contains('done'), same: JSON.stringify(box(copy)) === size };
  return { list, nos, bars, gone, undone, copied, fit, back, hits, after: document.querySelector('#btn-fit span')!.textContent };
}

/** 共有：iPhone の中のファイルに書き、読み戻して比べる。受け取った記録の置き場。最後に iOS の共有の画面を出す */
async function share(): Promise<unknown> {
  const out: Record<string, unknown> = {};
  const real = await shareFiles();
  const id = 'a1'.repeat(32);
  const from = { name: '佐藤', id: '0123456789ab' };
  // 読む側は値を点から計算し直すので、点と合う値にする
  const records = [1, 2, 3].map((n) => {
    const { no, ...r } = rec(n);
    const points = [0, 1].map((i) => ({ x: 12.345678901 + i * 80.0085 * n, y: -98.7654321, glayer: 0, kind: 'endpoint' as const, scale: 50 }));
    const raw = measureLengths(points, 50, false).total;
    return { ...r, mode: 'length', points, raw, value: formatLength(raw), detail: '端点 → 端点', by: '佐藤', byNo: no, byId: from.id } as SharedRecord;
  });
  for (const mb of [1, 100]) {
    const drawing = new ArrayBuffer(mb * 1048576 + 1);
    const v = new Uint32Array(drawing, 0, mb * 262144);
    for (let i = 0; i < v.length; i++) v[i] = i % 7 ? i >> 6 : Math.imul(i, 2654435761);
    const input = { id: (await drawingId(drawing))!, name: '1階平面図 改.jww', size: drawing.byteLength, drawing, records, from };
    let t = performance.now();
    const pack = await makePack(input);
    const made = Math.round(performance.now() - t);
    let uri = '';
    t = performance.now();
    const sent = await nativeShare(pack, packName(input), () => {}, () => false, { ...real, share: async (u) => { uri = u; } });
    const wrote = Math.round(performance.now() - t);
    const back = await (await fetch(Capacitor.convertFileSrc(uri))).blob();
    t = performance.now();
    const got = await openPack(back);
    const d = got?.kind === 'ok' && got.drawing ? await got.drawing() : null;
    out[`${mb}MB`] = { sent, 'ZIPのMB': +(pack.size / 1048576).toFixed(1), 名前: decodeURIComponent(uri).split('/').pop(), '作るms': made, '書くms': wrote, '読むms': Math.round(performance.now() - t),
      '大きさが同じ': back.size === pack.size, '図面が同じ': d !== null && d.byteLength === drawing.byteLength && await drawingId(d) === input.id, 記録: got?.kind === 'ok' ? got.records.length : got, '記録が同じ': got?.kind === 'ok' && JSON.stringify(got.records.map((r) => [r.uid, r.value, r.name, r.points])) === JSON.stringify(records.map((r) => [r.uid, r.value, r.name, r.points])) };
  }
  await clearShared();
  out['片付け'] = await Filesystem.readdir({ path: 'Share', directory: Directory.Cache }).then((r) => r.files.length, () => 0);
  const box = async (): Promise<Inbox> => new Inbox(Promise.resolve(new FileRecordStore(await nativeFiles('ReceivedRecords'))));
  const d = { id, name: '1階平面図.jww', size: 21608 };
  const n1 = await (await box()).receive(d, records, from);
  const n2 = await (await box()).receive(d, records, from);
  const kept = await (await box()).get(id);
  out['受け取った記録'] = { 入れた: n1, 二度目: n2, 件数: kept.length, 名前: kept.map((r) => r.by), '計測の記録に混ざらない': (await new FileRecordStore(await nativeFiles()).load(id)).kind };
  // 本物の共有の画面。閉じる人がいないので、しばらく失敗が返らないことだけを見る（外側が画面を写す）
  const small = await makePack({ ...d, drawing: null, records, from });
  let end: Sent | string = '出たまま';
  void nativeShare(small, packName({ name: d.name, drawing: null, records }), () => {}, () => false).then((r) => { end = r; }, (e: unknown) => { end = `失敗：${String(e)}`; });
  await wait(6000);
  out['共有の画面'] = end;
  return out;
}

export async function runSimCheck(app: SimApp, records: RecordsSession): Promise<void> {
  const mode = await Filesystem.readFile({ ...docs, path: 'recsim-mode.txt' }).then((r) => String(r.data).trim(), () => '');
  if (!mode) return;
  try {
    if (mode === 'kill') await kill();
    else if (mode === 'killdel') await killDelete();
    else await put(mode, mode === 'env' ? await env() : mode === 'share' ? await share() : mode === 'denied' ? await denied() : mode === 'look' ? await look(app, records) : await ui(app, records, mode === 'ui1'));
  } catch (e) {
    await put(mode, { error: String(e), stack: e instanceof Error ? e.stack : null });
  }
}
