// 近くのミテハカールへ直接送る（src/share/near.ts）の決まり：運ぶ品の覚え書き、受け取る前に見せる中身、
// 届いた品を段階 B の「開いた包み」にそろえる所。届いたものは信用せず、段階 B と同じ確かめ（openPack・図面の指紋）を通す（D-255 の 4）
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { drawingId } from '../src/records/identity.ts';
import { drawingNote, keepText, leftText, offerKinds, readArrival, readOffer, recordsNote, whyText, type NearFiles, type NearItem } from '../src/share/near.ts';
import { LIMIT, PackError, makePack, packName, type SharedRecord } from '../src/share/pack.ts';

let checks = 0;
const ok = (c: unknown, m: string): void => { checks++; assert.ok(c, m); };
const ab = (b: Uint8Array): ArrayBuffer => new Uint8Array(b).buffer as ArrayBuffer;
const refuse = async (f: () => Promise<unknown>, re: RegExp, m: string): Promise<void> => {
  checks++;
  const e = await f().then(() => null, (x: unknown) => x);
  assert.ok(e instanceof PackError && re.test(e.reason), `${m}：${e instanceof PackError ? e.reason : String(e)}`);
};

const D = randomBytes(5000);
const id = (await drawingId(ab(D)))!;
const P = (x: number, y: number): SharedRecord['points'][number] => ({ x, y, glayer: 0, kind: 'endpoint', scale: 100 });
let n = 0;
const rec = (o: Record<string, unknown> = {}): SharedRecord => ({
  uid: `abcdefghij01234567${String(++n).padStart(3, '0')}`, mode: 'length', name: '廊下', by: '佐藤', byNo: n, byId: '0123456789ab', value: '5.000 m', detail: '端点 → 端点', raw: 5000,
  points: [P(0, 0), P(30, 40)], scale: 100, fixedScale: false, scaleText: '1/100', color: 'green', height: 0, time: 1.76e12, ...o,
} as SharedRecord);
const area = (): SharedRecord => rec({ mode: 'area', value: '0.060 m²', raw: 6e6, points: [P(0, 0), P(30, 0), P(30, 20), P(0, 20)] });
const from = { name: '佐藤', id: '0123456789ab' };
const NAME = '1階平面図.jww';
const d = { id, name: NAME, size: D.length };
const records = [rec(), rec(), area()];
const zip = async (list = records, o: Record<string, unknown> = {}): Promise<Uint8Array> => new Uint8Array(await (await makePack({ ...d, drawing: null, records: list, from, ...o })).arrayBuffer());
const Z = await zip();

// ---------- 覚え書きと、受け取る前に見せる中身 ----------
const dItem = (o: Partial<NearItem> = {}): NearItem => ({ kind: 'drawing', name: NAME, note: drawingNote(id), size: D.length, ...o });
const rItem = (o: Partial<NearItem> = {}): NearItem => ({ kind: 'records', name: packName({ name: NAME, drawing: null, records }), note: recordsNote(d, records), size: Z.length, ...o });
{
  const o = readOffer([dItem(), rItem()])!;
  ok(o.drawing?.index === 0 && o.drawing.name === NAME && o.drawing.size === 5000 && o.drawing.id === id, '図面と記録：図面の名前・大きさ・指紋');
  ok(o.records?.index === 1 && o.records.count === 3 && o.records.id === id && offerKinds(o.records) === '距離 2・面積 1', '図面と記録：記録の件数と種類');
  ok(readOffer([rItem(), dItem()])?.drawing?.index === 1, '順番が逆でも読める');
  ok(readOffer([dItem()])?.records === null && readOffer([rItem()])?.drawing === null, '図面だけ・記録だけ');
  const bad: [string, NearItem[]][] = [
    ['品が無い', []],
    ['品が 3 つ', [dItem(), rItem(), rItem()]],
    ['図面が 2 つ', [dItem(), dItem()]],
    ['知らない種類', [dItem({ kind: 'movie' })]],
    ['覚え書きが無い', [dItem({ note: '' })]],
    ['覚え書きの版が違う', [dItem({ note: JSON.stringify({ v: 2, id }) })]],
    ['指紋の形が違う', [dItem({ note: JSON.stringify({ v: 1, id: 'abc' }) })]],
    ['図面でない名前', [dItem({ name: 'a.exe' })]],
    ['名前に道の字', [dItem({ name: '../a.jww' })]],
    ['名前に見えない字', [dItem({ name: 'a\u202e.jww' })]],
    ['図面が大きすぎる', [dItem({ size: LIMIT.drawing + 1 })]],
    ['図面の大きさが 0', [dItem({ size: 0 })]],
    ['記録の包みが大きすぎる', [rItem({ size: LIMIT.records + LIMIT.manifest + 65537 })]],
    ['記録が 0 件', [rItem({ note: recordsNote(d, []) })]],
    ['記録が多すぎる', [rItem({ note: JSON.stringify({ v: 1, id, name: NAME, size: 5000, count: LIMIT.count + 1, modes: { length: LIMIT.count + 1 } }) })]],
    ['種類ごとの数と件数が合わない', [rItem({ note: JSON.stringify({ v: 1, id, name: NAME, size: 5000, count: 3, modes: { length: 2 } }) })]],
    ['図面と記録で指紋が違う', [dItem({ note: drawingNote('b'.repeat(64)) }), rItem()]],
    ['図面と記録で大きさが違う', [dItem({ size: 4999 }), rItem()]],
  ];
  for (const [m, items] of bad) ok(readOffer(items) === null, `受け取らない：${m}`);
  ok(recordsNote({ id, name: `${'長'.repeat(200)}.jww`, size: 1 }, records).length < 1024, '覚え書きは 1024 字に収まる（長い名前は切る）');
}

// ---------- 届いた品 ----------
interface Row { kind: string; name: string; note: string; file: string; peer: string; skipped?: string }
const store = (rows: Row[], data: Record<string, Uint8Array>): NearFiles => {
  const m = new Map<string, Uint8Array>(Object.entries(data).map(([k, v]) => [`mem://done/t/${k}`, v]));
  m.set('mem://done/t/items.json', new TextEncoder().encode(JSON.stringify(rows)));
  const get = (uri: string): Uint8Array => m.get(uri) ?? (() => { throw new Error(`no ${uri}`); })();
  return { clear: async () => {}, write: async () => null, read: async (uri) => ab(get(uri)), size: async (uri) => get(uri).length };
};
const dRow = (o: Partial<Row> = {}): Row => ({ kind: 'drawing', name: NAME, note: drawingNote(id), file: '0', peer: '佐藤', ...o });
const rRow = (o: Partial<Row> = {}): Row => ({ kind: 'records', name: 'r.zip', note: recordsNote(d, records), file: '1', peer: '佐藤', ...o });
const DIR = 'mem://done/t/';
{
  const shown = readOffer([dItem(), rItem()]);
  const a = await readArrival(store([dRow(), rRow()], { 0: D, 1: Z }), DIR, shown);
  ok(a.pack.kind === 'ok' && a.pack.id === id && a.pack.name === NAME && a.pack.size === 5000 && a.pack.records.length === 3 && a.pack.bad === 0 && a.pack.from.name === '佐藤', '図面と記録：段階 B の「開いた包み」と同じ形');
  ok(Buffer.from(await a.pack.drawing!()).equals(D), '図面は、指紋が合えば取り出せる');
  ok(a.same && a.peer === '佐藤', '見せた中身と同じ → 確かめの画面をもう一度は出さない');
  ok((await readArrival(store([dRow(), rRow()], { 0: D, 1: Z }), 'mem://done/t', shown)).same, '置き場の名前の終わりに / が無くても読める');
  ok(!(await readArrival(store([dRow(), rRow()], { 0: D, 1: Z }), DIR, null)).same, 'アプリを開き直したあと（見せた中身が無い）→ 確かめの画面を出す');

  // 図面の中身が違う（同じ名前・同じ大きさ）
  const D2 = new Uint8Array(D);
  D2[100] ^= 1;
  const t = await readArrival(store([dRow(), rRow()], { 0: D2, 1: Z }), DIR, shown);
  await refuse(() => t.pack.drawing!(), /図面の確かめの数/, '図面が 1 バイト違う → 取り出さない（名前と大きさが同じでも）');
  await refuse(async () => (await readArrival(store([dRow(), rRow()], { 0: D.subarray(0, 4999), 1: Z }), DIR, shown)).pack.drawing!(), /品の形|図面/, '図面の大きさが覚え書きと違う');
  // 覚え書きの指紋だけを、別の図面のものに書き換えた
  await refuse(() => readArrival(store([dRow({ note: drawingNote('c'.repeat(64)) }), rRow()], { 0: D, 1: Z }), DIR, shown), /品の形/, '図面の覚え書きと記録の覚え書きで指紋が違う');
  await refuse(() => readArrival(store([dRow({ note: drawingNote('c'.repeat(64)) }), rRow({ note: recordsNote({ ...d, id: 'c'.repeat(64) }, records) })], { 0: D, 1: Z }), DIR, null), /記録の包みの図面/, '覚え書きを両方書き換えても、記録の包みの目録と違えば受け取らない');

  // 見せた件数と、届いた件数が違う
  const two = await zip(records.slice(0, 2));
  const a2 = await readArrival(store([dRow(), rRow()], { 0: D, 1: two }), DIR, shown);
  ok(!a2.same && a2.pack.records.length === 2, '件数が見せたものと違う → 確かめの画面を出す');
  // 読めない記録が混じっている
  const broken = await zip([...records.slice(0, 2), { ...rec(), raw: 1 } as SharedRecord]);
  const a3 = await readArrival(store([dRow(), rRow()], { 0: D, 1: broken }), DIR, shown);
  ok(!a3.same && a3.pack.bad === 1 && a3.pack.records.length === 2, '読めない記録がある → 外して、確かめの画面を出す');

  // 記録の包みに図面が入っている（決まりと違う）
  const withDrawing = new Uint8Array(await (await makePack({ ...d, drawing: ab(D), records, from })).arrayBuffer());
  await refuse(() => readArrival(store([rRow({ file: '0' })], { 0: withDrawing }), DIR, null), /記録の包みの図面|品の形/, '記録の包みに図面が入っている');
  await refuse(() => readArrival(store([rRow({ file: '0' })], { 0: randomBytes(300) }), DIR, null), /記録の包み/, '記録の包みが ZIP でない');
  await refuse(() => readArrival(store([dRow(), rRow({ skipped: '1' })], { 0: D }), DIR, null), /記録が無い|品の形/, '記録の包みが届いていない');
  await refuse(() => readArrival(store([{ ...dRow(), file: '../x' }], { 0: D }), DIR, null), /品の一覧/, '置き場の外を指す名前');
  await refuse(() => readArrival({ ...store([], {}), read: async () => ab(new TextEncoder().encode('{')) }, DIR, null), /品の一覧/, '品の一覧がこわれている');

  // 図面だけ
  const only = await readArrival(store([dRow()], { 0: D }), DIR, readOffer([dItem()]));
  ok(only.same && only.pack.records.length === 0 && only.pack.name === NAME && only.pack.from.id === '' && Buffer.from(await only.pack.drawing!()).equals(D), '図面だけ');
  // 記録だけ
  const ro = await readArrival(store([rRow({ file: '0' })], { 0: Z }), DIR, readOffer([rItem()]));
  ok(ro.same && ro.pack.drawing === null && ro.pack.records.length === 3, '記録だけ');
  // 相手が同じ図面を持っていたので、図面は送ってもらわなかった
  const sk = await readArrival(store([dRow({ skipped: '1' }), rRow()], { 1: Z }), DIR, shown);
  ok(sk.pack.drawing === null && sk.pack.records.length === 3 && sk.same, '図面を送ってもらわなかったとき：図面なしの包みになる（図面は端末のものを指紋で探す）');
}

// ---------- 画面の言葉 ----------
ok(leftText(3) === 'あと約 5 秒' && leftText(22) === 'あと約 25 秒' && leftText(200) === 'あと約 3 分' && leftText(NaN) === '', '残りの時間');
ok(keepText(86000, '送れます') === 'あと約 24 時間は続きから送れます' && keepText(1500, '受け取れます') === 'あと約 25 分は続きから受け取れます', '期限までの残り');
for (const w of ['断られた：数字が合わない', '受け取らない', '空きが足りない', '受け取れない', 'やめた', '答えがなかった', '見つからない', 'つながらない', '期限切れ', '目録ちがい', 'io error -65554']) {
  for (const side of ['send', 'recv'] as const) ok(/^[ぁ-んァ-ヶ一-龠、。]+$/.test(whyText(w, side)), `止まった理由に専門の言葉を出さない：${w}`);
}

console.log(`verify-near: OK（${checks} 項目）`);
