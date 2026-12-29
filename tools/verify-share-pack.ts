// 共有のファイル（src/share/pack.ts）：作って読む、ふつうの ZIP はそのまま、悪いファイル・悪い記録を断る（設計 5-3）
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { drawingsInZip } from '../src/jww/zip.ts';
import { drawingId } from '../src/records/identity.ts';
import { LIMIT, PackError, cleanShared, makePack, openPack, packName, safeName, type Pack, type SharedRecord } from '../src/share/pack.ts';
import { Cancelled, crc32, makeZip } from '../src/share/zipwrite.ts';

let checks = 0;
const ok = (c: unknown, m: string): void => { checks++; assert.ok(c, m); };
let seed = Number(process.argv[2] ?? 7);
const ri = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
const ab = (b: Uint8Array): ArrayBuffer => new Uint8Array(b).buffer as ArrayBuffer;
const refuse = async (f: () => Promise<unknown>, re: RegExp, m: string): Promise<void> => {
  checks++;
  const e = await f().then(() => null, (x: unknown) => x);
  assert.ok(e instanceof PackError && re.test(e.reason), `${m}：${e instanceof PackError ? e.reason : String(e)}`);
};

const D = randomBytes(5000);
const id = (await drawingId(ab(D)))!;
const P = (x: number, y: number, o = {}): SharedRecord['points'][number] => ({ x, y, glayer: 0, kind: 'endpoint', scale: 100, ...o });
const rec = (o: Record<string, unknown> = {}): SharedRecord => ({
  uid: 'abcdefghij0123456789a', mode: 'length', name: '廊下', by: '佐藤', byNo: 3, byId: '0123456789ab', value: '5.000 m', detail: '端点 → 端点', raw: 5000,
  points: [P(0, 0), P(30, 40)], scale: 100, fixedScale: false, scaleText: '1/100', color: 'green', height: 0, time: 1.76e12, ...o,
} as SharedRecord);
const from = { name: '佐藤', id: '0123456789ab' };
const input = { id, name: '1階平面図.jww', size: D.length, drawing: ab(D), records: [rec()], from };

// ---- 作って読む ----
for (const asBlob of [true, false]) {
  const z = await makePack(input);
  const g = await openPack(asBlob ? z : await z.arrayBuffer()) as Pack;
  ok(g.kind === 'ok' && g.id === id && g.name === '1階平面図.jww' && g.from.name === '佐藤' && g.bad === 0 && g.placeable, '目録');
  ok(Buffer.from(await g.drawing!()).equals(D), '図面は 1 バイトも変わらない');
  assert.deepEqual(g.records, [rec()]);
  checks++;
  // 1.6.1 の開き方でも図面は開ける
  const old = await drawingsInZip(asBlob ? z : await z.arrayBuffer(), LIMIT.drawing);
  ok(old.length === 1 && old[0].name === '1階平面図.jww' && Buffer.from(await old[0].extract()).equals(D), '1.6.1 までの開き方で図面が見られる');
}
{
  const only = await openPack(await makePack({ ...input, drawing: null })) as Pack;
  ok(only.drawing === null && only.records.length === 1 && only.size === D.length, '記録だけ');
  const plain = await makePack({ ...input, records: [] });
  ok(await openPack(plain) === null && (await drawingsInZip(plain, LIMIT.drawing)).length === 1, '図面だけは、ふつうの ZIP');
  ok(packName({ ...input }) === '1階平面図_図面と記録1件.zip' && packName({ ...input, drawing: null }) === '1階平面図_計測の記録1件.zip' && packName({ ...input, records: [] }) === '1階平面図.zip', 'ファイルの名前');
  ok(safeName('../a/b:c\u202e.jww') === '_a_b_c.jww' && safeName('..jww') === '図面.jww' && safeName(`${'長'.repeat(200)}.JWW`).length === 84, '使えない文字は入れない');
}
// 小さな図面・空に近い図面・圧縮で大きくなる図面・大きめの図面（圧縮のくり返し）。CRC は node の zlib と比べる
for (const n of [1, 3, 4, 65535, 3_000_001]) {
  const b = n < 1e6 ? randomBytes(n) : Buffer.alloc(n, 'line 100.0 200.0 ');
  ok(crc32(b) === (zlib.crc32(b) >>> 0) && crc32(b.subarray(1), crc32(b.subarray(0, 1))) === (zlib.crc32(b) >>> 0), `CRC ${n}`);
  const g = await openPack(await makePack({ ...input, id: (await drawingId(ab(b)))!, size: n, drawing: ab(b) })) as Pack;
  ok(Buffer.from(await g.drawing!()).equals(b), `図面 ${n} バイト`);
}
{
  let n = 0;
  const big = new Uint8Array(20 << 20);
  const e = await makeZip([{ name: 'a.jww', data: big }], () => { n++; }, () => n >= 3).then(() => null, (x: unknown) => x);
  ok(e instanceof Cancelled && n < 8, '途中でやめられる');
}

// ---- 悪い ZIP（node で 1 つずつ作る） ----
interface E { name: string; data: Buffer; rawName?: Buffer; localName?: string; method?: number; flags?: number; size?: number; crc?: number; at?: number }
const zip = (es: E[], o: { n?: number; start?: number; comment?: Buffer } = {}): ArrayBuffer => {
  const L: Buffer[] = [], C: Buffer[] = [];
  let at = 0;
  for (const e of es) {
    const nm = e.rawName ?? Buffer.from(e.name), ln = Buffer.from(e.localName ?? '') ;
    const l = e.localName ? ln : nm;
    const m = e.method ?? 8, z = m === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const crc = e.crc ?? (zlib.crc32(e.data) >>> 0), u = e.size ?? e.data.length;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(m, 8); h.writeUInt32LE(crc, 14); h.writeUInt32LE(z.length, 18); h.writeUInt32LE(u, 22); h.writeUInt16LE(l.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(e.flags ?? 0x800, 8); c.writeUInt16LE(m, 10); c.writeUInt32LE(crc, 16); c.writeUInt32LE(z.length, 20); c.writeUInt32LE(u, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(e.at ?? at, 42);
    L.push(h, l, z); C.push(c, nm);
    at += 30 + l.length + z.length;
  }
  const dir = Buffer.concat(C), end = Buffer.alloc(22), n = o.n ?? es.length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(o.start ?? at, 16); end.writeUInt16LE(o.comment?.length ?? 0, 20);
  return ab(Buffer.concat([...L, dir, end, o.comment ?? Buffer.alloc(0)]));
};
const J = (x: unknown): Buffer => Buffer.from(JSON.stringify(x));
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const manOf = (rf: Buffer | null, o: Record<string, unknown> = {}): E => ({ name: 'mitehakaru.json', data: J({ app: 'mitehakaru', v: 1, from, drawing: { name: '1階平面図.jww', size: D.length, id }, records: { count: 1, sum: rf ? sha(rf) : '' }, ...o }) });
const dr: E = { name: '1階平面図.jww', data: D };
const recs = (list: unknown[], o: Record<string, unknown> = {}): E => ({ name: '記録.json', data: J({ v: 1, coord: 1, id, records: list, ...o }) });
const R = recs([rec()]);
const man = manOf(R.data);
const open = async (es: E[], o = {}): Promise<Pack> => await openPack(zip(es, o)) as Pack;
for (const method of [0, 8]) ok((await open([man, dr, R].map((e) => ({ ...e, method })))).records.length === 1, `正しいファイル（${method}）`);
ok((await open([man, dr, R], { comment: Buffer.alloc(60000, 1) })).records.length === 1, '後ろにコメントがあっても読める');
ok(await openPack(zip([dr])) === null && await openPack(zip([{ ...dr, name: 'フォルダ/1.jww' }, { ...dr, name: 'フォルダ/2.jww' }])) === null, 'ふつうの ZIP は今までどおり');
ok(await openPack(ab(Buffer.from('PK\x03\x04zzzz'))) === null, 'ZIP として読めないものは、今までの知らせに任せる');
ok((await openPack(zip([manOf(R.data, { v: 2 }), dr, R])))!.kind === 'newer', '新しい版');
ok((await open([manOf(recs([rec()], { coord: 2 }).data), recs([rec()], { coord: 2 })])).placeable === false, '知らない座標の決まり');
const zeros = Buffer.alloc(30 << 20);
const bad: Array<[string, E[], RegExp]> = [
  ['大きさを偽った記録', [manOf(zeros), dr, { name: '記録.json', data: zeros, size: 5000 }], /展開/],
  ['大きさどおりの大きな記録', [man, dr, { name: '記録.json', data: zeros }], /大きすぎる/],
  ['大きな目録', [{ name: 'mitehakaru.json', data: Buffer.alloc(100000, 32) }, dr], /大きすぎる/],
  ['上の階層', [man, { ...dr, name: '../1.jww' }], /名前/], ['絶対の場所', [man, { ...dr, name: '/etc/1.jww' }], /名前/], ['逆向きの線', [man, { ...dr, name: '..\\1.jww' }], /名前/],
  ['ドライブ', [man, { ...dr, name: 'C:1.jww' }], /名前/], ['見えない文字', [man, { ...dr, name: '1\u202ewwj.jww' }], /名前/], ['改行', [man, { ...dr, name: '1\n.jww' }], /名前/], ['点だけ', [man, dr, { name: '..', data: D }], /名前/],
  ['読めない名前', [man, { ...dr, rawName: Buffer.from([0x82, 0xff, 0x2e, 0x6a]) }], /名前の文字/],
  ['同じ名前', [man, dr, dr], /同じ名前/], ['大文字だけ違う', [man, { ...dr, name: 'A.jww' }, { ...dr, name: 'a.JWW' }], /同じ名前/], ['全角だけ違う', [man, { ...dr, name: 'Ａ.jww' }, { ...dr, name: 'a.jww' }], /同じ名前/],
  ['目録が 2 つ', [man, dr, { ...man, name: 'Mitehakaru.json' }], /同じ名前/],
  ['図面が 2 枚', [man, dr, { ...dr, name: '2.dxf' }], /図面が 2 つ/], ['17 個', [man, dr, ...Array.from({ length: 15 }, (_, i) => ({ name: `${i}.txt`, data: D }))], /数/],
  ['暗号', [man, { ...dr, flags: 0x801 }], /暗号/], ['知らない圧縮', [man, { ...dr, method: 12 }], /圧縮/], ['圧縮なしで大きさが違う', [man, { ...dr, method: 0, size: 4000 }], /大きさ/],
  ['本体の名前が違う', [man, { ...dr, localName: '9階平面図.jww' }], /食い違い/], ['場所が範囲の外', [man, { ...dr, at: 1e6 }], /位置/], ['場所が重なる', [man, dr, { ...dr, name: 'x.txt', localName: '1階平面図.jww', at: undefined }], /./],
  ['図面の大きさが違う', [man, { ...dr, data: D.subarray(1) }], /図面の大きさ/],
  ['記録の確かめの数', [man, dr, recs([rec({ name: '別' })])], /確かめ/], ['記録の図面が違う', [manOf(recs([rec()], { id: 'b'.repeat(64) }).data), dr, recs([rec()], { id: 'b'.repeat(64) })], /記録の形/],
  ['501 件', [manOf(recs(Array(501).fill(rec())).data), recs(Array(501).fill(rec()))], /記録の形/], ['目録が別のアプリ', [manOf(null, { app: 'x' }), dr], /目録/], ['目録の図面がない', [manOf(null, { drawing: null }), dr], /目録/],
  ['目録の名前に改行', [manOf(null, { drawing: { name: 'a\nb', size: 1, id } })], /目録/], ['目録が文字でない', [{ name: 'mitehakaru.json', data: Buffer.from([0xff, 0xfe, 0]) }], /文字/], ['中身がない', [man], /中身/],
];
for (const [n, es, re] of bad) await refuse(() => openPack(zip(es)), re, n);
{
  // 目次の 2 つが同じ場所を指す
  const z = Buffer.from(zip([man, { ...dr, method: 0 }, { ...dr, method: 0, name: '1階平面図2jww' }]));
  ok(z.length > 0, '');
  const at = 30 + Buffer.from(man.name).length + zlib.deflateRawSync(man.data).length;
  await refuse(() => openPack(zip([man, { ...dr, method: 0 }, { name: 'z.txt', data: D, method: 0, at: at + 10 }])), /位置/, '本体でない所を指す');
  // 図面の中身の入れ替え：CRC と大きさが合っていても、指紋で分かる
  const g = await open([man, { ...dr, data: randomBytes(D.length) }, R]);
  await refuse(() => g.drawing!(), /確かめの数/, '図面の入れ替え');
  const h = await open([man, { ...dr, crc: 1 }, R]);
  await refuse(() => h.drawing!(), /展開/, '図面の CRC');
  const bomb = await open([man, { ...dr, data: zeros, size: D.length }]);
  await refuse(() => bomb.drawing!(), /展開/, '大きさを偽った図面');
}

// ---- 悪い記録は、その 1 件だけを外す ----
const p0 = rec().points;
const badRecords: Array<Record<string, unknown>> = [
  { raw: 5001 }, { raw: null }, { raw: '5000' }, { points: [] }, { points: [p0[0]] }, { points: [P(1e10, 0), p0[1]], raw: 1e12 }, { points: [{ ...p0[0], x: null }, p0[1]] },
  { points: [P(0, 0, { kind: 'constructor' }), p0[1]] }, { points: Array(1001).fill(p0[0]), raw: 0 }, { points: [P(0, 0, { scale: 0 }), p0[1]] }, { points: [P(0, 0, { glayer: 1.5 }), p0[1]] }, { points: { length: 2 } },
  { uid: '../../../../etc/pass' }, { uid: 'short' }, { uid: 5 }, { mode: '__proto__' }, { mode: 'toString' }, { name: 'あ'.repeat(21) }, { name: 'a\nb' }, { name: 5 }, { by: '\u202e佐藤' }, { byId: 'x' }, { byId: undefined }, { byNo: 0 }, { byNo: 1.5 },
  { time: Date.now() + 3 * 864e5 }, { time: 0 }, { scale: 0 }, { scale: -1 }, { fixedScale: 1 }, { height: -1 }, { detail: 'x'.repeat(90000) }, { scaleText: 'x'.repeat(200) }, { color: 7 }, { unit: 'a\u0000' },
  { mode: 'area' }, { mode: 'area', points: [P(0, 0), P(10, 0), P(0, 10)], raw: 1 }, { mode: 'angle', points: [P(0, 0), P(0, 0), P(0, 0)], raw: 0 },
];
for (const o of badRecords) {
  const f = recs([rec(o), rec({ uid: 'zzzzzzzzzz0123456789z' })]);
  const g = await open([manOf(f.data), dr, f]);
  ok(g.bad === 1 && g.records.length === 1 && g.drawing, `不正な記録だけ外す ${JSON.stringify(o).slice(0, 60)}`);
}
{
  ok(cleanShared(rec({ value: '9.999 m' }))!.value === '5.000 m', '出す値は計算し直した値');
  const r = cleanShared({ ...rec(), onclick: 'x', partial: 'yes', no: 9, got: true, unsure: true, outside: true })!;
  ok(!('onclick' in r) && !('partial' in r) && !('no' in r) && !('got' in r) && !('unsure' in r) && !('outside' in r), '決めた欄だけを写す');
  ok(cleanShared(rec({ color: 'url(x)' }))!.color === 'green', '知らない色はふだんの色');
  ok(cleanShared(rec({ by: '' }))!.by === undefined && cleanShared(rec({ by: '' }))!.byNo === 3, '名前なし');
  ok(cleanShared(rec({ partial: true }))!.partial === true && cleanShared(rec({ unit: 'mm・1/50' }))!.unit === 'mm・1/50', '部分表示と単位の印は残る');
  const f = recs([rec(), rec()]);
  ok((await open([manOf(f.data), f])).bad === 1, '同じ記録が 2 つ');
  // 4 種類とも、計算し直した値で通る
  const tri = [P(0, 0), P(10, 0), P(0, 10)];
  ok(cleanShared(rec({ mode: 'area', points: tri, raw: 500000 }))?.value === '0.500 m²' && cleanShared(rec({ mode: 'volume', points: tri, raw: 500000 * 1000, height: 1000 }))?.value === '0.500 m³'
    && cleanShared(rec({ mode: 'angle', points: [P(10, 0), P(0, 0), P(0, 10)], raw: 90 }))?.value === '90°', '面積・体積・角度');
}

// ---- でたらめにこわす：断るか、確かめた中身だけが出る ----
{
  const good = Buffer.from(await (await makePack(input)).arrayBuffer());
  let refused = 0, passed = 0, plain = 0;
  for (let i = 0; i < 6000; i++) {
    const x = Buffer.from(good);
    if (i % 3 === 0) x.copyWithin(ri(x.length), ri(x.length));
    for (let k = 1 + ri(4); k > 0; k--) x[ri(x.length)] = ri(256);
    const cut = i % 5 === 0 ? x.subarray(0, ri(x.length)) : x;
    try {
      const g = await openPack(ab(cut));
      if (g === null || g.kind === 'newer') { plain++; continue; }
      ok(g.records.every((r) => r.raw >= 0 && r.value === rec().value), '出てくる記録は正しい');
      if (g.drawing) ok(Buffer.from(await g.drawing()).equals(D), '出てくる図面は同じ');
      passed++;
    } catch (e) {
      ok(e instanceof PackError, `断り方：${String(e)}`);
      refused++;
    }
  }
  console.log('ok: でたらめにこわしたファイル', { 断った: refused, 中身は正しい: passed, ふつうのZIPとして扱う: plain });
}
console.log(`全部 OK（${checks} 項目）`);
