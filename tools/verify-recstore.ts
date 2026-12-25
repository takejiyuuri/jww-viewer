// 計測の記録を端末に残す試作（src/records/、既定は切）を、画面なしで確かめる。
// 1) 図面の指紋・読み出しの確かめ・合計・座標の寄せの往復
// 2) iPhone 版の置き場（ファイル 2 つを交互に書く）：書き込みのあらゆる位置での強制終了・空き不足・黙って短く書かれる場合に、前の記録が残るか
// 3) 残す順番（keeper）：読み終える前の記録・読めなかった図面・失敗したあとの書き直し
import { createHash, randomBytes } from 'node:crypto';
import {
  DOC_VERSION, NAME_MAX, RECORDS_MAX, cleanName, emptyDoc, mergeRecords, newOrigins, parseDoc, shiftOrigins, shiftPoints, sumRecords, type RecordDoc, type SavedRecord,
} from '../src/records/doc.ts';
import { CHUNK, drawingId, sha256 } from '../src/records/identity.ts';
import { FileRecordStore, HEAD_MAX, decodeFile, encodeFile, type FileOps } from '../src/records/filestore.ts';
import { RecordKeeper } from '../src/records/keeper.ts';
import type { RecordStore } from '../src/records/store.ts';
import { formatArea, formatLength, formatVolume, measureArea, measureLengths } from '../src/measure/measure.ts';

let failures = 0;
let checks = 0;
const ok = (cond: boolean, name: string, info?: unknown): void => {
  checks++;
  if (cond) return;
  failures++;
  if (failures <= 20) console.log(`NG: ${name}`, info ?? '');
};
const done = (name: string): void => console.log(`ok: ${name}`);
const json = (v: unknown): string => JSON.stringify(v);

const ID = 'a1'.repeat(32);
let uidNo = 0;
const rec = (no: number, over: Partial<SavedRecord> = {}): SavedRecord => ({
  uid: `u${++uidNo}`, no, mode: 'length', name: '', value: '1,234 mm', detail: '', raw: 1234.4, scale: 50, fixedScale: false, scaleText: '1/50',
  points: [{ x: 1.25, y: -2.5, glayer: 0, kind: 'endpoint', scale: 50 }, { x: 25.938, y: -2.5, glayer: 0, kind: 'online', scale: null }],
  color: 'orange', height: 1, time: 1766600000000 + uidNo, ...over,
});
const docOf = (records: SavedRecord[], over: Partial<RecordDoc> = {}): RecordDoc => ({
  ...emptyDoc(ID, '１階平面図😀.jww', 21608, 'k1'), savedAt: 1766600000000, nextNo: records.reduce((n, r) => Math.max(n, r.no), 0) + 1, records, ...over,
});

// ---------- 1. 指紋 ----------
{
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 70001]) {
    const b = randomBytes(n);
    ok(Buffer.from(sha256(b)).toString('hex') === createHash('sha256').update(b).digest('hex'), `自前の SHA-256 が合う（${n} バイト）`);
  }
  const own = async (d: Uint8Array): Promise<Uint8Array> => sha256(d);
  const buf = new Uint8Array(CHUNK + 12345);
  for (let i = 0; i < buf.length; i++) buf[i] = (i * 2654435761) >>> 24;
  const base = await drawingId(buf.buffer);
  ok(base === await drawingId(buf.buffer, () => false, own), '端末の仕組みと自前の計算で、同じ指紋になる');
  for (const at of [0, 1, CHUNK - 1, CHUNK, buf.length - 1]) {
    buf[at] ^= 1;
    ok(await drawingId(buf.buffer) !== base, `1 ビット変えると違う指紋になる（位置 ${at}）`);
    buf[at] ^= 1;
  }
  ok(await drawingId(buf.buffer.slice(0, -1)) !== base, '1 バイト短いと違う指紋になる');
  const zero = new Uint8Array(buf.length + 1);
  zero.set(buf);
  ok(await drawingId(zero.buffer) !== base, '後ろに 0 が 1 つ付いただけでも違う指紋になる');
  let n = 0;
  ok(await drawingId(buf.buffer, () => ++n >= 1) === null, '途中でやめられる');
  done('図面の指紋');
}

// ---------- 1. 中身の確かめ・合計・寄せ ----------
{
  const d = docOf([rec(1), rec(2, { mode: 'area', raw: 12.3456, points: [...rec(0).points, { x: 0, y: 9, glayer: 0, kind: 'free', scale: null }] })]);
  const back = parseDoc(JSON.parse(json(d)), ID);
  ok(back.kind === 'ok' && json(back.doc) === json(d) && back.dropped === 0, '書いて読むと同じ中身', back);
  ok(parseDoc({ ...d, v: DOC_VERSION + 1 }, ID).kind === 'newer', '新しい版の書き方は newer');
  ok(parseDoc({ ...d, id: 'b2'.repeat(32) }, ID).kind === 'broken', '別の図面の中身は broken');
  for (const bad of [null, 3, 'x', [], {}, { ...d, records: 5 }]) ok(parseDoc(bad, ID).kind === 'broken', '形の違うものは broken', bad);
  const part = parseDoc({ ...d, records: [d.records[0], { ...d.records[1], points: [{ x: null, y: 0 }] }, 7] }, ID);
  ok(part.kind === 'ok' && part.doc.records.length === 1 && part.dropped === 2, 'おかしい 1 件だけを外し、ほかは残す', part);
  const twice = parseDoc({ ...d, records: [rec(1, { time: 5 }), rec(1, { time: 3 })] }, ID);
  ok(twice.kind === 'ok' && json(twice.doc.records.map((r) => [r.no, r.time])) === '[[1,3],[2,5]]' && twice.doc.nextNo === 3, '番号が重なったら、あとから記録したほうを続きの番号にする', twice);

  const m = mergeRecords([rec(1), rec(3)], [rec(1), rec(2)], 4);
  ok(json(m.records.map((r) => r.no)) === '[1,3,4,2]' || json(m.records.map((r) => r.no).sort()) === '[1,2,3,4]', '合わせても番号は重ならない', m.records.map((r) => r.no));

  // 合計は丸める前の値を足す：333.4 ×3 = 1000.2 → 1,000（丸めた 333 ×3 = 999 にはしない）
  // D-225 の 6：画面案の 33.351 ＋ 33.784 ＝ 67.134。丸め前は 33.350625 ＋ 33.78375 ＝ 67.134375
  const seen = sumRecords([5775 * 5775, 5850 * 5775].map((raw) => ({ mode: 'area' as const, raw })));
  ok(formatArea(5775 * 5775) === '33.351 m²' && formatArea(5850 * 5775) === '33.784 m²' && seen.sums[0].text === '67.134 m²' && seen.sums[0].rounded, '画面案の合計は、丸め前の値の合計として正しい', seen);
  ok(!sumRecords([{ mode: 'area', raw: 24e6 }, { mode: 'area', raw: 36e6 }]).sums[0].rounded, '表示の値を足した数と同じなら、断り書きは出さない');

  const s = sumRecords([333.4, 333.4, 333.4].map((raw) => ({ mode: 'length' as const, raw })).concat([]));
  ok(s.sums.length === 1 && s.sums[0].text === formatLength(1000.2), '合計は丸める前の値から', s);
  const mix = sumRecords([{ mode: 'length', raw: 10 }, { mode: 'area', raw: 2e6 }, { mode: 'volume', raw: 3e9 }, { mode: 'angle', raw: 45 }, { mode: 'angle', raw: 90 }]);
  ok(json(mix.sums.map((x) => [x.mode, x.count])) === '[["length",1],["area",1],["volume",1]]' && mix.angles === 2, '種類ごとに分け、角度は合計しない', mix);

  ok(cleanName('  外壁\n 南面  ') === '外壁 南面', '名前の改行・続いた空きを整える');
  ok(Array.from(cleanName('😀'.repeat(30))).length === NAME_MAX, '名前は絵文字も 1 文字と数えて 20 文字まで');

  // 寄せた座標 → 元の座標 → 別の寄せ方の座標、で同じ所に戻る（1.6.1 の遠い図面の改善で寄せ方が変わっても当たるか）
  const a: [number, number] = [1e6, -2e6], b: [number, number] = [999000, -2000500];
  const pts = [{ x: 12.5, y: -3.25 }];
  const via = shiftPoints(shiftPoints(pts, a, 1), b, -1);
  ok(Math.abs(via[0].x - (12.5 + 1000)) < 1e-9 && Math.abs(via[0].y - (-3.25 + 500)) < 1e-9, '寄せ方が変わっても同じ所', via);
  const ang = 0.3;
  const o = { ux: Math.cos(ang), uy: Math.sin(ang), offset: 0, group: 0, spans: [{ a: 0, b: 5, tag: 't' }], origin: { x: 3, y: 4 }, seq: 1 };
  o.offset = -o.uy * 3 + o.ux * 4;
  o.spans[0].a = o.ux * 3 + o.uy * 4;
  const [q] = shiftOrigins(shiftOrigins([o], a, 1), b, -1);
  ok(Math.abs(q.offset - (-q.uy * q.origin!.x + q.ux * q.origin!.y)) < 1e-8 && Math.abs(q.spans[0].a - (q.ux * q.origin!.x + q.uy * q.origin!.y)) < 1e-8, '起点の覚えも、線の位置・端・起点がそろって動く', q);
  ok(newOrigins([{ ...o, seq: -3 }], [o]).length === 0 && newOrigins([{ ...o, offset: 1 }], [o]).length === 1, '順番だけ違う起点の覚えは同じとみなす');
  done('中身の確かめ・合計・座標');
}

// ---------- 1. 合計の独立計算 ----------
{
  // 点を 1/1024 mm の格子に置くと、面積も体積も整数だけで誤差なく出せる。アプリの計算（measure.ts → sumRecords）とは別に、
  // 大きな整数（BigInt）で面積を求めて足し、最後に四捨五入した文と比べる。
  // 距離は平方根が入るので、3:4:5 の形（長さが割り切れる）だけを使う
  const G = 1024;
  const rnd = (n: number): number => Math.floor(Math.random() * n);
  /**
   * num / den を小数 digits 桁へ四捨五入した文。ちょうど真ん中（…5）は切り上げ。
   * 真ん中のすぐ下（最後の桁の 1 万分の 1 未満）は、アプリが計算誤差とみなして切り上げうるので null（比べない。ふつうは 0 組）
   */
  const round = (num: bigint, den: bigint, digits: number): string | null => {
    const m = num * 10n ** BigInt(digits);
    const [q, r] = [m / den, m % den];
    if (r * 2n < den && (den - r * 2n) * 5000n < den) return null;
    if (r * 2n === den) ties++;
    const t = String(r * 2n >= den ? q + 1n : q).padStart(digits + 1, '0');
    return `${t.slice(0, -digits)}.${t.slice(-digits)}`;
  };
  let ties = 0, near = 0, notes = 0;
  const shownSum = (list: string[]): bigint => list.reduce((s, t) => s + BigInt(t.split(' ')[0].replace('.', '')), 0n);
  const N = 3000;
  for (let i = 0; i < N; i++) {
    const n = 2 + rnd(12);
    const scale = [1, 20, 50, 100, 200][rnd(5)];
    const area: Array<{ mode: 'area'; raw: number }> = [], vol: Array<{ mode: 'volume'; raw: number }> = [], len: Array<{ mode: 'length'; raw: number }> = [];
    let exactArea = 0n, exactVol = 0n, exactLen = 0n;
    for (let k = 0; k < n; k++) {
      // 原点のまわりを角度の順に回る形（辺が交わらない）
      const c = 3 + rnd(6);
      const pts = Array.from({ length: c }, (_, j) => {
        const a = (2 * Math.PI * (j + Math.random() * 0.8)) / c, r = G * (30 + rnd(120)) + rnd(G);
        return [Math.round(r * Math.cos(a)), Math.round(r * Math.sin(a))];
      });
      let twice = 0n;
      pts.forEach(([x, y], j) => { const [p, q] = pts[(j + 1) % c]; twice += BigInt(x) * BigInt(q) - BigInt(p) * BigInt(y); });
      if (twice < 0n) twice = -twice;
      const sq = twice * BigInt(scale) ** 2n; // 2 × 1024² 倍の mm²
      const pt = ([x, y]: number[]) => ({ x: x / G, y: y / G, glayer: 0, kind: 'free' as const, scale });
      const a = measureArea(pts.map(pt), scale, true).area;
      const h = 100 * (1 + rnd(40));
      area.push({ mode: 'area', raw: a });
      vol.push({ mode: 'volume', raw: a * h });
      exactArea += sq;
      exactVol += sq * BigInt(h);
      const u = 1000 + rnd(40 * G);
      len.push({ mode: 'length', raw: measureLengths([pt([0, 0]), pt([3 * u, 4 * u])], scale, true).total });
      exactLen += BigInt(5 * u * scale);
    }
    const g2 = 2n * BigInt(G) ** 2n;
    for (const [list, want, unit, fmt] of [
      [area, round(exactArea, g2 * 10n ** 6n, 3), 'm²', formatArea], [vol, round(exactVol, g2 * 10n ** 9n, 3), 'm³', formatVolume],
      [len, exactLen >= BigInt(G) * 1000n ? round(exactLen, BigInt(G) * 1000n, 3) : undefined, 'm', formatLength],
    ] as const) {
      if (want === undefined) continue;
      if (want === null) { near++; continue; }
      const { sums: [got] } = sumRecords(list);
      if (!got.text.endsWith(` ${unit}`)) continue; // 小さくて mm・cm³ で出るもの
      ok(got.text === `${want} ${unit}`, `独立計算と合計が同じ（${unit}）`, { got: got.text, want });
      const each = list.map((r) => fmt(r.raw));
      if (each.every((t) => t.endsWith(` ${unit}`))) {
        const differs = shownSum(each) !== BigInt(want.replace('.', ''));
        ok(got.rounded === differs, '断り書きは、表示の値を足した数と最後の桁が違うときだけ出る', { each, got });
        if (differs) notes++;
      }
    }
  }
  done(`合計の独立計算：${N} 組 × 距離・面積・体積（ちょうど真ん中 ${ties}、真ん中のすぐ下で比べなかったもの ${near}、断り書きが出たもの ${notes}）`);

  // D-225 の審査の 5：合計がちょうど中間（…5）になる組と、その 1 つ下・1 つ上。中間は必ず切り上げ、足す順番にもよらない。
  // 寸法は実寸で決め（整数か、小さい単位の表示の 1/2）、縮尺で割った用紙の座標から測る（割り算・掛け算の計算誤差も入る）。
  // 正しい答えは整数だけの計算（BigInt）で出す
  const cut = (units: bigint, half: bigint, digits: number): string => { // units ÷ (2 × half) を四捨五入（中間は切り上げ）
    const t = String((units + half) / (2n * half)).padStart(digits + 1, '0');
    return `${t.slice(0, -digits)}.${t.slice(-digits)}`;
  };
  const p = (x: number, y: number, scale: number) => ({ x: x / scale, y: y / scale, glayer: 0, kind: 'free' as const, scale });
  const len1 = (mm: number, scale: number): number => measureLengths([p(0, 0, scale), p(mm, 0, scale)], scale, true).total;
  const area1 = (w: number, h: number, scale: number): number => measureArea([p(0, 0, scale), p(w, 0, scale), p(w, h, scale), p(0, h, scale)], scale, true).area;
  let mids = 0, plain = 0;
  const M = 4000;
  for (let i = 0; i < M; i++) {
    const n = 2 + rnd(i % 10 === 0 ? 199 : 12);
    for (const off of [0, -1, 1]) {
      const sc = () => [1, 2, 20, 30, 50, 100, 200, 300][rnd(8)];
      // [種類, 記録の値, 正しい合計の文]
      const sets: Array<['length' | 'area' | 'volume', number[], string]> = [];
      { // 距離（m）：1/2 mm 単位で数え、合計が ○.5 mm（off は 1/2 mm ずつ前後 → ちょうどの整数 mm）
        const v = Array.from({ length: n - 1 }, () => 2000 + rnd(40000));
        const last = 2000 + rnd(40000);
        const all = [...v, last + ((v.reduce((a, b) => a + b, last) & 1) ^ 1) + off];
        sets.push(['length', all.map((u) => len1(u / 2, sc())), `${cut(BigInt(all.reduce((a, b) => a + b, 0)), 1n, 3)} m`]);
      }
      { // 距離（mm）：1/20 mm 単位で数え、合計が ○.○5 mm
        const v = Array.from({ length: Math.min(n, 8) - 1 }, () => 200 + rnd(2000));
        const last = 200 + rnd(2000);
        const all = [...v, last + ((v.reduce((a, b) => a + b, last) & 1) ^ 1) + off];
        sets.push(['length', all.map((u) => len1(u / 20, sc())), `${cut(BigInt(all.reduce((a, b) => a + b, 0)), 1n, 1)} mm`]);
      }
      { // 面積（m²）：合計の mm² が ○500 ± 1。体積（m³）は同じ形に高さ 1,000 mm を掛ける（○500,000 ± 1,000 mm³）
        const v = Array.from({ length: n - 1 }, () => [500 + rnd(9000), 500 + rnd(9000)]);
        const sum = v.reduce((a, [w, h]) => a + w * h, 0);
        const w = 10000 + ((500 + off - sum % 1000) % 1000 + 1000) % 1000;
        const all = [...v, [w, 1]]; // 細長い 1 件で端数を合わせる（10,000 × 1 は端数に効かない）
        const total = BigInt(all.reduce((a, [x, y]) => a + x * y, 0));
        const raw = all.map(([x, y]) => area1(x, y, sc()));
        sets.push(['area', raw, `${cut(total, 500n, 3)} m²`]);
        sets.push(['volume', raw.map((a) => a * 1000), `${cut(total, 500n, 3)} m³`]);
      }
      for (const [mode, raw, want] of sets) {
        const total = (list: number[]) => sumRecords(list.map((r) => ({ mode, raw: r }))).sums[0];
        const got = total(raw);
        ok(got.text === want, `${off === 0 ? 'ちょうど中間は切り上げ' : '中間の 1 つ前後はふつうの四捨五入'}（${want.split(' ')[1]}）`, { got: got.text, want, n });
        ok(total(raw.slice().reverse()).text === got.text && total(raw.slice().sort((a, b) => a - b)).text === got.text, '足す順番を変えても合計は同じ', { got, n });
        if (off !== 0) continue;
        mids++;
        // 今までの丸め方（toFixed）だったら、切り捨てになっていたもの
        if ({ length: formatLength, area: formatArea, volume: formatVolume }[mode](got.raw) !== want) plain++;
      }
    }
  }
  ok(plain > mids / 10, 'toFixed のままでは切り捨てになる組を、十分に見ている', { plain, mids });
  // 小さい単位と大きい単位の境目
  const two = (mode: 'length' | 'area' | 'volume', a: number, b: number): string => sumRecords([{ mode, raw: a }, { mode, raw: b }]).sums[0].text;
  ok(two('length', 500, 499.95) === '1.000 m' && two('length', 500, 499.9) === '999.9 mm' && two('length', 1000, 0.5) === '1.001 m', '距離の単位の境目', [two('length', 500, 499.95), two('length', 500, 499.9), two('length', 1000, 0.5)]);
  ok(two('area', 5000, 4999.95) === '0.010 m²' && two('area', 5000, 4999.9) === '9999.9 mm²' && two('area', 10000, 500) === '0.011 m²', '面積の単位の境目');
  ok(two('volume', 5e6, 4999950) === '0.010 m³' && two('volume', 5e6, 4999900) === '9999.9 cm³' && two('volume', 1e7, 5e5) === '0.011 m³', '体積の単位の境目');
  const one = sumRecords([{ mode: 'length', raw: 1234.5 }]).sums[0];
  ok(one.text === formatLength(1234.5) && !one.rounded, '1 件だけの合計は、記録に出ている値のまま', one);
  done(`ちょうど中間の合計は必ず切り上げ：${M} 組 × 中間・その前後（中間 ${mids} 通りのうち、toFixed のままなら切り捨てになっていたもの ${plain}）`);
}

// ---------- 2. iPhone 版の置き場 ----------
class Killed extends Error {}

/** iPhone のファイルの部品と同じ振る舞いの、作り物のファイル。書き込みはその場で書き換え（途中で終わると途中まで残る） */
class Disk implements FileOps {
  files = new Map<string, string>();
  /** 何文字書いたら（操作は 1 と数えて）止めるか */
  budget = Infinity;
  mode: 'kill' | 'full' | 'short' = 'kill';
  used = 0;
  private spend(n: number): number {
    const left = Math.max(0, this.budget - this.used);
    this.used += n;
    return Math.min(n, left);
  }
  async list() { return Array.from(this.files, ([name, t]) => ({ name, size: t.length })); }
  async read(name: string, length?: number) {
    if (this.dead) throw new Killed();
    const t = this.files.get(name);
    if (t === undefined) throw new Error('ありません');
    return length ? t.slice(0, length) : t;
  }
  dead = false;
  private op(fn: () => void): void {
    if (this.dead) throw new Killed();
    if (this.mode === 'kill' && this.spend(1) < 1) { this.dead = true; throw new Killed(); }
    fn();
  }
  async write(name: string, text: string) {
    this.op(() => {});
    const n = this.spend(text.length);
    this.files.set(name, text.slice(0, n));
    if (n === text.length) return;
    if (this.mode === 'kill') { this.dead = true; throw new Killed(); }
    if (this.mode === 'full') throw new Error('空きがありません');
  }
  async rename(from: string, to: string) {
    if (this.files.has(to)) throw new Error('行き先があります（この部品では行き先が先に消えるので、使ってはいけない）');
    this.op(() => { this.files.set(to, this.files.get(from)!); this.files.delete(from); });
  }
  async remove(name: string) { this.op(() => this.files.delete(name)); }
  /** 端末に残ったものだけを持って、起動し直す */
  reboot(): Disk {
    const d = new Disk();
    d.files = new Map(this.files);
    return d;
  }
}

const shape = (d: RecordDoc): string => json(d.records.map((r) => [r.uid, r.no, r.name]));
const none = { put: new Set<string>(), del: new Set<string>() };
const delOf = (...u: string[]) => ({ put: new Set<string>(), del: new Set(u) });

async function reload(disk: Disk): Promise<{ kind: string; shape: string }> {
  const r = await new FileRecordStore(disk).load(ID);
  return { kind: r.kind, shape: r.kind === 'ok' ? shape(r.doc) : '[]' };
}

{
  // すでに 3 件残っているところから：足す・名前を付ける・消す・全部消す・図面ごと消す
  const three = [rec(1), rec(2, { name: '外壁 南面' }), rec(3)];
  const start = docOf(three);
  const acts: Array<[string, RecordDoc | null, { put: Set<string>; del: Set<string> }]> = [
    ['1 件足す', docOf([...three, rec(4)]), none],
    ['名前を付ける', docOf([{ ...three[0], name: '廊下' }, three[1], three[2]]), none],
    ['1 件消す', docOf([three[0], three[2]]), delOf(three[1].uid)],
    ['すべて消す', docOf([], { nextNo: 1 }), delOf(...three.map((r) => r.uid))],
    ['一覧から図面ごと消す', null, none],
  ];
  let kills = 0;
  for (const [name, next, change] of acts) {
    for (const rounds of [1, 2]) { // 最初の側が a のときと b のとき
      const base = new Disk();
      const s0 = new FileRecordStore(base);
      await s0.load(ID);
      for (let i = 0; i < rounds; i++) await s0.save(start, none);
      const after = next ? shape(next) : '[]';
      const act = async (disk: Disk): Promise<void> => {
        const s = new FileRecordStore(disk);
        await s.load(ID);
        disk.used = 0;
        if (next) await s.save(next, change);
        else await s.remove(ID);
      };
      const full = base.reboot();
      await act(full);
      const total = full.used;
      ok((await reload(full)).shape === after, `${name}：ふつうに終われば新しい中身`, await reload(full));
      for (let b = 0; b <= total; b++) {
        kills++;
        const disk = base.reboot();
        disk.budget = b;
        let killed = false;
        await act(disk).catch((e) => { killed = e instanceof Killed; if (!killed) throw e; });
        const r = await reload(disk.reboot());
        const good = r.shape === shape(start) || r.shape === after;
        ok(good && r.kind !== 'broken', `${name}：${b}/${total} で強制終了しても、前か後の中身が必ず残る`, r);
        if (!killed) ok(r.shape === after, `${name}：終わったと返したら新しい中身`, r);
        // そのまま次の記録ができる
        const s = new FileRecordStore(disk.reboot());
        const l = await s.load(ID);
        await s.save(docOf([...(l.kind === 'ok' ? l.doc.records : []), rec(9)]), none);
      }
      // 空きがない・黙って短く書かれる
      for (const mode of ['full', 'short'] as const) {
        for (let b = 0; b < total - (next ? 0 : 3); b += 7) {
          const disk = base.reboot();
          disk.mode = mode;
          disk.budget = b;
          const s = new FileRecordStore(disk);
          await s.load(ID);
          disk.used = 0;
          let threw = false;
          try { if (next) await s.save(next, change); else await s.remove(ID); } catch { threw = true; }
          const r = await reload(disk.reboot());
          const text = `${name}：空き不足（${mode}、${b}/${total}）`;
          ok(r.shape === shape(start) || r.shape === after, `${text}でも、前か後の中身が残る`, r);
          if (!threw) ok(r.shape === after, `${text}：失敗と言わなければ、新しい中身が入っている`, r);
          // 空きができたら、そのまま書き直せる
          disk.budget = Infinity;
          if (next) {
            await s.save(next, change);
            ok((await reload(disk.reboot())).shape === after, `${text}：空きができて書き直すと入る`);
          }
        }
      }
    }
  }
  done(`iPhone 版：${acts.length} 通りの操作 × 書き込みの全部の位置で強制終了（${kills} 回）、空き不足も`);

  // D-225 の 1：消す途中で強制終了 → 起動 → 新しい側がこわれる、の順でも、消した記録が古い側から戻らないか。
  // 起動し直したときに古い側をそろえる書き込みの途中でもう一度強制終了する場合も見る
  let cases = 0, gone = 0;
  for (const [name, next, change] of acts.slice(2)) {
    const after = next ? shape(next) : '[]';
    for (const rounds of [1, 2]) {
      const base = new Disk();
      const s0 = new FileRecordStore(base);
      await s0.load(ID);
      for (let i = 0; i < rounds; i++) await s0.save(start, none);
      const run = async (disk: Disk): Promise<void> => {
        const s = new FileRecordStore(disk);
        await s.load(ID);
        disk.used = 0;
        if (next) await s.save(next, change); else await s.remove(ID);
      };
      const full = base.reboot();
      await run(full);
      for (let b = 0; b <= full.used; b += b < 40 || full.used - b < 40 ? 1 : 3) {
        const disk = base.reboot();
        disk.budget = b;
        await run(disk).catch((e) => { if (!(e instanceof Killed)) throw e; });
        const left = disk.reboot();
        const probe = left.reboot();
        const first = await reload(probe);
        if (first.shape !== after) continue; // 消す前の中身に戻った（消したことになっていない）
        gone++;
        // 起動してそろえたあとは、どちらの側がこわれても、消した記録は出てこない
        for (const slot of ['a', 'b']) {
          const c = probe.reboot();
          if (!c.files.has(`${ID}.${slot}.json`)) continue;
          c.files.set(`${ID}.${slot}.json`, 'MHREC1 {"se');
          const r = await reload(c);
          ok(r.shape === after || r.kind === 'broken', `${name}：${b} で強制終了 → 起動 → ${slot} がこわれても、消した記録は戻らない`, r);
          cases++;
        }
        // そろえる書き込みの途中でもう一度強制終了しても、次の起動で戻らない
        const heal = probe.used;
        for (let k = 0; k <= heal; k += 1 + Math.floor(heal / 12)) {
          const c = left.reboot();
          c.budget = k;
          await new FileRecordStore(c).load(ID).catch((e) => { if (!(e instanceof Killed)) throw e; });
          const r = await reload(c.reboot());
          ok(r.shape === after, `${name}：${b} で強制終了 → 起動の途中 ${k} でまた強制終了しても、消した記録は戻らない`, r);
          cases++;
        }
      }
    }
  }
  ok(gone > 100, '消したあとの状態で止まった場合を十分に見ている', gone);
  done(`iPhone 版：消す途中の強制終了のあと、消した記録が古いファイルから戻らない（${cases} 通り）`);

  // D-225 の審査の 2：片方だけ書いて止まり、次に開いて直す前に、新しい側がこわれた（無くなった）場合。直しようがない限界の範囲を確かめる。
  // 守られること：①そのとき「残せた」とは返していない ②前か後の中身か、読めないと分かるかのどれか ③前の中身に戻ったら recovered で知らせられる
  const limit = { cases: 0, back: 0, after: 0, broken: 0 };
  for (const [name, next, change] of acts.slice(2)) {
    const after = next ? shape(next) : '[]';
    for (const rounds of [1, 2]) {
      const base = new Disk();
      const s0 = new FileRecordStore(base);
      await s0.load(ID);
      for (let i = 0; i < rounds; i++) await s0.save(start, none);
      const run = async (disk: Disk): Promise<boolean> => {
        const s = new FileRecordStore(disk);
        await s.load(ID);
        disk.used = 0;
        try { if (next) await s.save(next, change); else await s.remove(ID); } catch (e) { if (!(e instanceof Killed)) throw e; return false; }
        return true;
      };
      const full = base.reboot();
      await run(full);
      for (let b = 0; b <= full.used + 1; b++) {
        const disk = base.reboot();
        disk.budget = b;
        const saved = await run(disk);
        // 今の側（読める中で回数が大きいほう）をこわす。消し終えたあとなら、どちらの側でも
        const seqs = ['a', 'b'].map((slot) => ({ slot, f: decodeFile(disk.files.get(`${ID}.${slot}.json`) ?? '', ID) }))
          .flatMap(({ slot, f }) => (f.kind === 'ok' ? [{ slot, seq: f.seq, doc: f.doc }] : [])).sort((x, y) => y.seq - x.seq);
        if (!saved && (seqs.length === 0 || shape(seqs[0].doc) !== after)) continue; // 1 つ目がまだ入っていない（消す前のまま）
        for (const { slot } of saved ? seqs : seqs.slice(0, 1)) {
          const file = `${ID}.${slot}.json`;
          for (const how of ['文字化け', '途中まで', '空', '無い']) {
            const c = disk.reboot();
            const t = c.files.get(file)!;
            if (how === '無い') c.files.delete(file);
            else c.files.set(file, how === '空' ? '' : how === '途中まで' ? t.slice(0, t.length >> 1) : `${t.slice(0, -9)}#${t.slice(-8)}`);
            const r = await new FileRecordStore(c).load(ID);
            const got = r.kind === 'ok' ? shape(r.doc) : '[]';
            limit.cases++;
            const at = `${name}：${b}/${full.used} で停止 → 直す前に ${slot} が${how}`;
            if (saved) { ok(r.kind === 'ok' ? got === after : after === '[]', `${at}：2 つとも書き終えていれば、消した記録は戻らない`, { r }); continue; }
            if (r.kind === 'ok' && got !== after) {
              limit.back++;
              // 古い側が最初の 1 回目の保存のときだけ、新しい側がまるごと無くなると「まだ 1 回しか書いていない」と見分けられない
              ok(got === shape(start) && (r.recovered || (how === '無い' && rounds === 1)), `${at}：戻るのは消す直前の中身だけで、戻したことを知らせられる`, r);
              // 戻ったあとの 2 つのファイルは同じ中身。もう一度消せば、今度は残らない
              const s = new FileRecordStore(c);
              const l = await s.load(ID);
              ok(l.kind === 'ok' && !l.recovered, `${at}：知らせるのは 1 回だけ`);
              if (next) await s.save(next, change); else await s.remove(ID);
              ok((await reload(c)).shape === after, `${at}：もう一度消せば消える`);
            } else if (r.kind === 'broken') limit.broken++;
            else limit.after++;
          }
        }
      }
    }
  }
  ok(limit.back > 20 && limit.broken > 100, '限界の場合を十分に見ている', limit);
  done(`iPhone 版：消す途中で止まり、直す前に新しい側もこわれた場合（${limit.cases} 通り。消す直前に戻った ${limit.back}、両方読めない ${limit.broken}、消したまま ${limit.after}）。どれも「残せた」とは返していない`);

  // 消した記録は、新しい側があとでこわれても戻ってこない
  const d = new Disk();
  const s = new FileRecordStore(d);
  await s.load(ID);
  await s.save(start, none);
  await s.save(docOf([three[0]]), delOf(three[1].uid, three[2].uid));
  for (const slot of ['a', 'b']) {
    const c = d.reboot();
    c.files.set(`${ID}.${slot}.json`, 'xx');
    const r = await reload(c);
    ok(r.shape === shape(docOf([three[0]])), `消したあと ${slot} がこわれても、消した記録は戻らない`, r);
  }
  // 両方こわれたら、別の名前で取っておき、新しい記録は残せる
  const c = d.reboot();
  for (const slot of ['a', 'b']) c.files.set(`${ID}.${slot}.json`, 'MHREC1 {"seq":1');
  const s2 = new FileRecordStore(c);
  ok((await s2.load(ID)).kind === 'broken' && Array.from(c.files.keys()).filter((k) => k.startsWith('broken-')).length === 2, '両方こわれたら broken、こわれたものは取っておく', Array.from(c.files.keys()));
  await s2.save(docOf([rec(1)]), none);
  ok((await reload(c)).kind === 'ok', 'そのあと新しい記録は残せる');
  // こわれて取っておいたものも、図面ごと消せば残らない
  await s2.remove(ID);
  ok(c.files.size === 0, '図面ごと消すと、こわれて取っておいたファイルも残らない', Array.from(c.files.keys()));
  // 新しい版の中身には触らない
  const n = d.reboot();
  n.files.set(`${ID}.a.json`, 'MHREC2 {}');
  const keep = json(Array.from(n.files));
  const s3 = new FileRecordStore(n);
  ok((await s3.load(ID)).kind === 'newer', '新しい版の書き方は newer');
  ok(await s3.save(docOf([rec(1)]), none).then(() => false, (e) => e.message === 'newer') && json(Array.from(n.files)) === keep, '新しい版の中身は上書きしない');
  // まだ読んでいない図面に前の記録があれば書かない
  const s4 = new FileRecordStore(d.reboot());
  ok(await s4.save(docOf([rec(1)]), none).then(() => false, () => true), '読む前に書こうとしたら断る');
  // 一覧
  const l = d.reboot();
  const other = 'c3'.repeat(32);
  l.files.set(`${other}.a.json`, encodeFile({ ...docOf([rec(1), rec(2)]), id: other, name: '長い名前'.repeat(80), savedAt: 1766700000000 }, 1));
  l.files.set(`${other}.b.json`, encodeFile({ ...docOf([rec(1)]), id: other }, 2).slice(0, -5));
  const list = await new FileRecordStore(l).list();
  ok(list.length === 2 && list[0].id === other && list[0].count === 2 && list[1].name === '１階平面図😀.jww' && list[1].count === 1 && list[0].lastAt > 0 && list[0].label === '距離 1,234 mm ほか', '一覧は新しい順。途中で切れた側は数えない', list);
  ok(encodeFile({ ...docOf([]), name: '長'.repeat(300), recent: '鍵'.repeat(400), records: ['名', '前'].map((x, i) => rec(i + 1, { name: '😀'.repeat(19) + x })) }, 1).indexOf('\n') < HEAD_MAX, '見出しは決めた長さに収まる');
  done('iPhone 版：こわれたファイル・新しい版・一覧');
}

// ---------- 3. 残す順番 ----------
{
  const wait = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
  class Slow implements RecordStore {
    inner: FileRecordStore;
    failLoad = 0;
    failSave = 0;
    delay = 0;
    readonly disk: Disk;
    constructor(disk: Disk) { this.disk = disk; this.inner = new FileRecordStore(disk); }
    async load(id: string) { await wait(this.delay); if (this.failLoad-- > 0) throw new Error('読めません'); return this.inner.load(id); }
    async save(d: RecordDoc, c: { put: Set<string>; del: Set<string> }) { await wait(this.delay); if (this.failSave-- > 0) throw new Error('空きがありません'); return this.inner.save(d, c); }
    list() { return this.inner.list(); }
    remove(id: string) { return this.inner.remove(id); }
  }
  const old = [rec(1), rec(2)];
  const seeded = async (): Promise<Slow> => {
    const s = new Slow(new Disk());
    await s.load(ID);
    await s.save(docOf(old), none);
    return new Slow(s.disk.reboot());
  };
  // 読み終える前に記録した
  let s = await seeded();
  s.delay = 5;
  let k = new RecordKeeper(s, () => {});
  const p = k.load(ID);
  const fresh = rec(1);
  k.save(docOf([fresh]), [fresh.uid]);
  const r = await p;
  ok(r.kind === 'ok' && r.doc.records.length === 3 && r.doc.records[2].no === 3, '読み終える前の記録は、前の記録の後ろに続きの番号で付く', r);
  await k.flush();
  ok((await reload(s.disk.reboot())).shape === shape(docOf([...old, { ...fresh, no: 3 }])) && k.state(ID) === 'saved', '端末にも 3 件そろって入る', await reload(s.disk));
  // 読めなかった図面には書かない。読めたら合わせて入る
  s = await seeded();
  s.failLoad = 1;
  k = new RecordKeeper(s, () => {});
  await k.load(ID).catch(() => {});
  ok(k.state(ID) === 'unread', '読めなければ unread');
  const f2 = rec(1);
  k.save(docOf([f2]), [f2.uid]);
  await wait(5);
  ok((await reload(s.disk.reboot())).shape === shape(docOf(old)), '読めないあいだは、前の記録に触らない');
  await k.flush();
  ok((await reload(s.disk.reboot())).shape === shape(docOf([...old, { ...f2, no: 3 }])), '読めたら合わせて入る', await reload(s.disk));
  // 残せなかった分は持ち続け、次に書けたときにまとめて入る。別の図面へ移っても残る
  s = await seeded();
  const states: string[] = [];
  k = new RecordKeeper(s, (_, st) => states.push(st));
  await k.load(ID);
  s.failSave = 1;
  const a3 = rec(3);
  k.save(docOf([...old, a3]), [a3.uid]);
  await wait(5);
  ok(k.state(ID) === 'failed' && k.dirty(ID), '残せなければ failed で持ち続ける', states);
  const ID2 = 'd4'.repeat(32);
  await k.load(ID2);
  await k.flush();
  ok(k.state(ID) === 'saved' && (await reload(s.disk.reboot())).shape === shape(docOf([...old, a3])), '別の図面へ移ったあとでも、書けるようになれば入る', states);
  // 残せないまま閉じずに同じ図面を開き直しても、残せていない分が消えない・消した分が戻らない
  s = await seeded();
  k = new RecordKeeper(s, () => {});
  await k.load(ID);
  s.failSave = 1;
  k.save(docOf([old[1], a3]), [a3.uid], [old[0].uid]);
  await wait(5);
  const again = await k.load(ID);
  ok(again.kind === 'ok' && shape(again.doc) === shape(docOf([old[1], a3])), '残せていない分を持ったまま開き直しても、いまの中身になる', again);
  await k.flush();
  ok((await reload(s.disk.reboot())).shape === shape(docOf([old[1], a3])), '端末もいまの中身になる');
  // D-225 の審査の 2：2 つのファイルの両方に書いて確かめるまで、消したことを「残せた」にしない
  {
    // 2 つ目だけ書けない
    const t = await seeded();
    const st: string[] = [];
    const kk = new RecordKeeper(t, (_, x) => st.push(x));
    await kk.load(ID);
    let writes = 0, broken = true;
    const write = t.disk.write.bind(t.disk);
    t.disk.write = async (name, text) => { if (++writes === 2 && broken) throw new Error('空きがありません'); return write(name, text); };
    kk.save(docOf([old[1]]), [], [old[0].uid]);
    await wait(5);
    ok(writes === 2 && kk.state(ID) === 'failed' && kk.dirty(ID) && st.at(-1) === 'failed', '1 つ目だけ書けたときは「残せた」にせず、残せていないと知らせる', st);
    broken = false;
    await kk.flush();
    const both = ['a', 'b'].map((x) => decodeFile(t.disk.files.get(`${ID}.${x}.json`)!, ID));
    ok(kk.state(ID) === 'saved' && both.every((f) => f.kind === 'ok' && shape(f.doc) === shape(docOf([old[1]]))), '書き直して 2 つともそろったら「残せた」になる', both);

    // 1 つ目だけ書いて止まったあと、起動して古い側をそろえる書き込みが失敗する
    const u = await seeded();
    const s0 = new FileRecordStore(u.disk);
    await s0.load(ID);
    let n = 0;
    const w2 = u.disk.write.bind(u.disk);
    u.disk.write = async (name, text) => { if (++n === 2) throw new Error('止まった'); return w2(name, text); };
    await s0.save(docOf([old[1]]), delOf(old[0].uid)).catch(() => {});
    const v = new Slow(u.disk.reboot());
    let full = true;
    const w3 = v.disk.write.bind(v.disk);
    v.disk.write = async (name, text) => { if (full) throw new Error('空きがありません'); return w3(name, text); };
    const k3 = new RecordKeeper(v, () => {});
    const opened = await k3.load(ID);
    await wait(5);
    ok(opened.kind === 'ok' && shape(opened.doc) === shape(docOf([old[1]])) && k3.state(ID) === 'failed' && k3.dirty(ID), '古い側をそろえられないあいだは、消したまま見せ、「残せた」にはしない', opened);
    full = false;
    await k3.flush();
    const all = ['a', 'b'].map((x) => decodeFile(v.disk.files.get(`${ID}.${x}.json`)!, ID));
    ok(k3.state(ID) === 'saved' && all.every((f) => f.kind === 'ok' && shape(f.doc) === shape(docOf([old[1]]))), 'そろえられたら「残せた」になり、古い側にも残らない', all);
  }
  // 200 件の図面に、読み終える前の 1 件が合わさって 201 件になっても、どれも消さずに残す（上限は新しく記録するときだけ）
  {
    const full = Array.from({ length: RECORDS_MAX }, (_, i) => rec(i + 1));
    const big = new Slow(new Disk());
    await big.load(ID);
    await big.save(docOf(full), none);
    const t = new Slow(big.disk.reboot());
    t.delay = 5;
    const kk = new RecordKeeper(t, () => {});
    const wait1 = kk.load(ID);
    const extra = rec(1);
    kk.save(docOf([extra]), [extra.uid]);
    const got = await wait1;
    await kk.flush();
    const back = await new FileRecordStore(t.disk.reboot()).load(ID);
    ok(got.kind === 'ok' && got.doc.records.length === RECORDS_MAX + 1 && back.kind === 'ok' && back.doc.records.length === RECORDS_MAX + 1
      && full.every((r) => back.doc.records.some((q) => q.uid === r.uid)), '上限を超えて合わさっても、前の 200 件は 1 件も消えない');
  }
  // 書いているあいだに続けて変わっても、最後の中身が入る
  s = await seeded();
  s.delay = 3;
  k = new RecordKeeper(s, () => {});
  await k.load(ID);
  let list = old.slice();
  for (let i = 0; i < 30; i++) {
    const x = rec(i + 3);
    list = [...list, x];
    k.save(docOf(list), [x.uid]);
    if (i % 5 === 0) await wait(1);
  }
  await k.flush();
  ok((await reload(s.disk.reboot())).shape === shape(docOf(list)), '続けて 30 件記録しても、全部入る');
  done('残す順番（読み終える前・読めない・残せない・続けて記録）');
}

// ---------- 大きさ ----------
{
  const size = (n: number, pts: number): number => encodeFile(docOf(Array.from({ length: n }, (_, i) => rec(i + 1, {
    name: '外壁 南面 2階 手すりまで', points: Array.from({ length: pts }, (_, j) => ({ x: 123.456789012345 + j, y: -987.654321098765 - j, glayer: 3, kind: 'intersection' as const, scale: 50 })),
  }))), 1).length;
  console.log(`大きさ：${RECORDS_MAX} 件・点 4 つ・名前 14 字 ${(size(200, 4) / 1024).toFixed(0)}KB ／ 5000 件 ${(size(5000, 4) / 1048576).toFixed(1)}MB ／ 200 件・点 100 ${(size(200, 100) / 1048576).toFixed(1)}MB`);
}

console.log(failures ? `NG ${failures} / ${checks}` : `全部 OK（${checks} 項目）`);
process.exit(failures ? 1 : 0);
