// 読み込み中のメモリを減らす作り（段階 2）の検査（ブラウザ不要）。
// 1. 伸びる配列（Buf）：区切りをまたいで積む・書き換える・取り消す・まとめる が、ふつうの配列と同じ結果になるか
// 2. ZIP：一覧の時点では展開せず、選んだ図面だけを元と同じ中身に展開できるか。壊れた ZIP・大きすぎる中身を断るか
// 3. JWW：図形の一覧を手放しても、図面の情報（図形の数）と描画データが手放さないときと同じか
// 描画データが改善前と 1 バイトも変わらないことは、改善前後の Scene の指紋を比べて別に確かめる
import { deflateRawSync } from 'node:zlib';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Buf } from '../src/render/builder.ts';
import { drawingsInZip } from '../src/jww/zip.ts';
import { loadDrawing } from '../src/formats/load.ts';
import { parseJww, parseJwwIndexed } from '../src/jww/parser.ts';
import { DEEP_WARNING, TRUNCATED_WARNING, buildScene, type Scene } from '../src/render/geometry.ts';
import { buildInfo, entityCounts } from '../src/jww/info.ts';
import { makeJww } from './jww-synth.mjs';
import { samplesDir } from './samples.mjs';
import { SnapIndex, VISIT_LIMIT, curveIndex, curveIndexArray } from '../src/measure/snap.ts';
import { joinTangents, joinTangentsRange } from '../src/render/renderer.ts';

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) { console.log(`OK: ${msg}`); return; }
  failures++;
  console.log(`NG: ${msg}${info === undefined ? '' : ` ${JSON.stringify(info)}`}`);
};

// ---------- 1. Buf ----------
{
  // 決まった種で乱数を作り、ふつうの配列と同じ操作をして比べる
  let seed = 12345;
  const rand = (n: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed % n;
  };
  const CHUNK = 1 << 14;
  const b = new Buf((n) => new Float32Array(n));
  const ref: number[] = [];
  let ops = 0;
  for (let round = 0; round < 3000; round++) {
    const op = rand(10);
    if (op < 6) {
      const k = 1 + rand(9);
      const vals = Array.from({ length: k }, () => rand(1000) / 8);
      b.push(...vals);
      ref.push(...vals);
    } else if (op < 8 && ref.length > 0) {
      const i = rand(ref.length);
      const v = rand(1000) / 4;
      b.set(i, v);
      ref[i] = v;
    } else if (op === 8 && ref.length > 0) {
      // 後ろの少しだけを取り消す（吸着点の取り消しと同じ使い方）。ときどき区切りの境目ちょうどにする
      const n = rand(4) === 0 ? Math.floor(ref.length / CHUNK) * CHUNK : ref.length - rand(Math.min(ref.length, 40) + 1);
      b.truncate(n);
      ref.length = n;
    } else {
      // 区切りの境目ちょうどまで一気に積む
      const to = (Math.floor(ref.length / CHUNK) + 1) * CHUNK - ref.length;
      const vals = Array.from({ length: to }, (_, j) => j % 97);
      for (let j = 0; j < vals.length; j += 1000) b.push(...vals.slice(j, j + 1000));
      ref.push(...vals);
    }
    ops++;
  }
  let getOk = b.len === ref.length;
  for (let i = 0; getOk && i < ref.length; i += 7) getOk = b.get(i) === Math.fround(ref[i]);
  check(`Buf：${ops} 回の操作のあと、長さと中身がふつうの配列と同じ（${ref.length} 個・区切り ${Math.ceil(ref.length / CHUNK)} 個）`, getOk);
  const out = b.trim();
  check('Buf：まとめた配列がちょうどの長さで、中身が同じ', out.length === ref.length && out.every((v, i) => v === Math.fround(ref[i])));
  check('Buf：まとめたあとは空になる（区切りを手放す）', b.len === 0);
  // 境目ちょうどで取り消してから積み直す
  const c = new Buf((n) => new Uint32Array(n));
  for (let i = 0; i < CHUNK * 2; i++) c.push(i);
  c.truncate(CHUNK);
  c.push(7, 8);
  c.truncate(0);
  c.push(1, 2, 3);
  const t = c.trim();
  check('Buf：区切りの境目・0 まで取り消して積み直しても正しい', t.length === 3 && t[0] === 1 && t[2] === 3);
  check('Buf：何も積まなければ長さ 0 の配列', new Buf((n) => new Uint8Array(n)).trim().length === 0);
  // 区切りの境目で「積んでは取り消す」をくり返しても、区切りを作り直さない（上限のあとの円で読み込みが遅くなった件）
  let made = 0;
  const d = new Buf((n) => { made++; return new Uint32Array(n); });
  for (let i = 0; i < CHUNK; i++) d.push(i);
  const before = made;
  for (let r = 0; r < 1000; r++) { d.push(7, 8); d.truncate(CHUNK); }
  d.push(9);
  const dt = d.trim(); // trim でまとめる配列を 1 つ作るので、作るのは区切り 1 つ＋まとめ 1 つまで
  check('Buf：境目で積んでは取り消すのをくり返しても、区切りを作り直さない', made - before <= 2 && dt.length === CHUNK + 1 && dt[CHUNK - 1] === CHUNK - 1 && dt[CHUNK] === 9, { made: made - before });
}

// ---------- 2. ZIP ----------
interface ZipFile { name: string; data: Uint8Array; store?: boolean; usize?: number; raw?: Uint8Array }
const makeZip = (files: ZipFile[]): ArrayBuffer => {
  const parts: Uint8Array[] = [];
  const cens: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = new TextEncoder().encode(f.name);
    const data = f.raw ?? (f.store ? f.data : deflateRawSync(f.data));
    const usize = f.usize ?? f.data.length;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(f.store ? 0 : 8, 8);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(usize, 22);
    head.writeUInt16LE(name.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(f.store ? 0 : 8, 10);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(usize, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    parts.push(head, name, data);
    cens.push(cen, name);
    offset += 30 + name.length + data.length;
  }
  const central = Buffer.concat(cens);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  const all = Buffer.concat([...parts, central, end]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength);
};
const equal = (a: ArrayBuffer, b: Uint8Array): boolean => {
  const x = new Uint8Array(a);
  if (x.length !== b.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== b[i]) return false;
  return true;
};
const rejects = async (fn: () => Promise<unknown>, re: RegExp): Promise<string | null> => {
  try {
    await fn();
    return null;
  } catch (e) {
    const m = (e as Error).message;
    return re.test(m) ? m : `違う理由: ${m}`;
  }
};
{
  // 展開の流れに渡す区切り（1MB）をいくつもまたぐ大きさの、圧縮の効く中身
  const big = new Uint8Array(3 * 1024 * 1024 + 123);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 10)) & 0xff;
  const small = new TextEncoder().encode('JwwData. small drawing');
  const zip = makeZip([
    { name: 'a/大きい図面.jww', data: big },
    { name: '__MACOSX/a/._大きい図面.jww', data: small },
    { name: 'b.jww', data: small, store: true },
    { name: 'readme.txt', data: small },
  ]);
  const list = await drawingsInZip(zip, 200 * 1024 * 1024);
  check('ZIP：一覧は図面だけを ZIP の並び順で、大きさは書いてある値', JSON.stringify(list.map((e) => [e.name, e.size]))
    === JSON.stringify([['大きい図面.jww', big.length], ['b.jww', small.length]]), list.map((e) => [e.name, e.size]));
  const second = await list[1].extract();
  check('ZIP：選んだ図面だけを展開できる（圧縮なし）', equal(second, small));
  const first = await list[0].extract();
  check('ZIP：deflate の図面を、区切りをまたいでも元と同じ中身に展開できる', equal(first, big));
  check('ZIP：もう一度展開しても同じ中身（一覧から選び直せる）', equal(await list[0].extract(), big));
  check('ZIP：展開した中身は ZIP と別の入れ物（ZIP を手放しても残る）', first !== zip && second !== zip);

  // 合計は上限を超えても、1 つずつなら上限以内（選んだものだけ展開するので開ける）
  const two = makeZip([{ name: 'x.jww', data: big }, { name: 'y.jww', data: big }]);
  const lim = await drawingsInZip(two, big.length + 10);
  check('ZIP：図面 1 つずつが上限以内なら、合計が上限を超えても一覧に出す', lim.length === 2);
  check('ZIP：1 つが上限を超える図面は一覧の時点で断る',
    (await rejects(() => drawingsInZip(two, big.length - 1), /大きすぎます/)) !== null);
  // 書いてある大きさより大きく展開される（ZIP 爆弾）・小さい・壊れた中身
  const bomb = await drawingsInZip(makeZip([{ name: 'bomb.jww', data: big, usize: 1000 }]), 200 * 1024 * 1024);
  const r1 = await rejects(() => bomb[0].extract(), /展開できませんでした/);
  check('ZIP：書いてある大きさを超えて展開されたら止める', r1 !== null && !r1.startsWith('違う'), r1);
  const short = await drawingsInZip(makeZip([{ name: 's.jww', data: small, usize: small.length + 5 }]), 200 * 1024 * 1024);
  const r2 = await rejects(() => short[0].extract(), /展開できませんでした/);
  check('ZIP：書いてある大きさに足りなければ断る', r2 !== null && !r2.startsWith('違う'), r2);
  const broken = await drawingsInZip(makeZip([{ name: 'c.jww', data: big, raw: new Uint8Array([0xff, 0xff, 0xff, 0xff, 1, 2, 3]) }]), 200 * 1024 * 1024);
  const r3 = await rejects(() => broken[0].extract(), /./);
  check('ZIP：壊れた圧縮データは展開の時点で断る（固まらない）', r3 !== null, r3);
  // 途中で切れた ZIP は一覧の時点で断る（今までどおり）
  const cut = makeZip([{ name: 'c.jww', data: big }]);
  const v = new DataView(cut);
  // 中央の記録の圧縮後の大きさを、ファイルより大きくする
  v.setUint32(v.getUint32(cut.byteLength - 22 + 16, true) + 20, 50 * 1024 * 1024, true);
  check('ZIP：途中で切れた ZIP は一覧の時点で断る',
    (await rejects(() => drawingsInZip(cut, 200 * 1024 * 1024), /途中で切れて/)) !== null);
}

// ---------- 2b. ZIP の安全性（異常な圧縮率・巨大な展開サイズ・大量のファイル・壊れた ZIP） ----------
/** 時間を区切って待つ（固まったら NG にする） */
const within = async <T>(ms: number, p: Promise<T>): Promise<T | 'timeout'> =>
  Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))]);
const MAX = 200 * 1024 * 1024;
{
  // 1. 圧縮率が極端（0 が 300MB → 約 0.3MB）で、展開後の大きさを正直に書いた ZIP：上限を超えるので一覧の時点で断る（展開しない）
  const zeros300 = deflateRawSync(new Uint8Array(300 * 1024 * 1024));
  const honest = makeZip([{ name: 'bomb.jww', data: new Uint8Array(0), raw: zeros300, usize: 300 * 1024 * 1024 }]);
  const before = process.memoryUsage().arrayBuffers;
  const r1 = await rejects(() => drawingsInZip(honest, MAX), /大きすぎます/);
  check(`ZIP 爆弾（圧縮 ${(zeros300.length / 1024).toFixed(0)}KB → 展開 300MB、正直に記録）は一覧の時点で断り、展開しない`,
    r1 !== null && !r1.startsWith('違う') && process.memoryUsage().arrayBuffers - before < 50 * 1024 * 1024, r1);

  // 2. 同じ中身で、展開後の大きさを小さく偽った ZIP：記録された大きさを少し超えた所で止める（300MB まで広げない）
  const liar = await drawingsInZip(makeZip([{ name: 'liar.jww', data: new Uint8Array(0), raw: zeros300, usize: 1000 }]), MAX);
  const t0 = performance.now();
  const r2 = await within(10000, rejects(() => liar[0].extract(), /展開できませんでした/));
  check('大きさを偽った ZIP 爆弾は、記録された大きさを超えた所で止める（固まらない）',
    r2 !== 'timeout' && r2 !== null && !String(r2).startsWith('違う'), { r2, ms: Math.round(performance.now() - t0) });

  // 3. 上限ちょうどの巨大な展開サイズを書いて、中身は小さい ZIP：展開後に大きさが足りず断る（記録された大きさの入れ物は一時的に作る。上限以内）
  const tiny = await drawingsInZip(makeZip([{ name: 'huge.jww', data: new Uint8Array(10), usize: MAX }]), MAX);
  const r3 = await within(10000, rejects(() => tiny[0].extract(), /展開できませんでした/));
  check('上限ちょうどの大きさを書いて中身が小さい ZIP は、展開のあとで断る', r3 !== 'timeout' && r3 !== null && !String(r3).startsWith('違う'), r3);

  // 4. 図面を 65,534 個（ZIP64 でない ZIP で数えられる最大）入れた ZIP：一覧はすぐ作れ、展開はまだしない
  const small = new TextEncoder().encode('JwwData.');
  const many: ZipFile[] = Array.from({ length: 65534 }, (_, i) => ({ name: `d${i}.jww`, data: small, store: true }));
  const manyZip = makeZip(many);
  const t1 = performance.now();
  const list = await drawingsInZip(manyZip, MAX);
  const ms = performance.now() - t1;
  check(`図面 65,534 個の ZIP は一覧を ${Math.round(ms)}ms で作り、展開はしない（選んだものだけ展開）`,
    list.length === 65534 && ms < 5000 && equal(await list[65533].extract(), small), { n: list.length, ms: Math.round(ms) });

  // 5. 一覧の数を偽った ZIP（中央の記録が足りない）・中央の記録の場所が外れている ZIP は断る
  const fake = makeZip([{ name: 'a.jww', data: small }]);
  const fv = new DataView(fake);
  fv.setUint16(fake.byteLength - 22 + 10, 500, true);
  check('一覧の数を偽った ZIP は断る', (await rejects(() => drawingsInZip(fake, MAX), /形式が読めません/)) !== null);
  const off = makeZip([{ name: 'a.jww', data: small }]);
  new DataView(off).setUint32(off.byteLength - 22 + 16, 0x7fffffff, true);
  check('中央の記録の場所が外れている ZIP は断る', (await rejects(() => drawingsInZip(off, MAX), /形式が読めません/)) !== null);
  const loc = makeZip([{ name: 'a.jww', data: small }]);
  const lv = new DataView(loc);
  lv.setUint32(lv.getUint32(loc.byteLength - 22 + 16, true) + 42, loc.byteLength + 10, true);
  check('中身の場所が外れている ZIP は断る', (await rejects(() => drawingsInZip(loc, MAX), /形式が読めません/)) !== null);

  // 6. 壊れた ZIP（1〜8 バイトを書き換えた 3,000 通り）：一覧も展開も、答えを返すか理由を付けて断るかのどちらかで、固まらない
  const base = new Uint8Array(makeZip([
    { name: 'a.jww', data: new TextEncoder().encode('JwwData.'.repeat(4000)) },
    { name: 'b.jww', data: small, store: true },
    { name: 'c.dxf', data: new TextEncoder().encode('0\nSECTION\n'.repeat(500)) },
  ]));
  let seed = 99;
  const rand = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
  let ok = 0, refused = 0, hung = 0, other = 0;
  for (let k = 0; k < 3000; k++) {
    const b = base.slice();
    for (let j = 1 + rand(8); j > 0; j--) b[rand(b.length)] = rand(256);
    const run = async (): Promise<'ok' | 'refused'> => {
      try {
        const l = await drawingsInZip(b.buffer, MAX);
        for (const e of l) {
          const d = await e.extract();
          if (d.byteLength !== e.size) throw new Error('大きさが違う');
        }
        return 'ok';
      } catch (e) {
        if (!(e instanceof Error)) throw e;
        return 'refused';
      }
    };
    const r = await within(5000, run().catch(() => 'other' as const));
    if (r === 'timeout') hung++;
    else if (r === 'ok') ok++;
    else if (r === 'refused') refused++;
    else other++;
  }
  check(`壊れた ZIP 3,000 通り：開けた ${ok}・理由を付けて断った ${refused}・固まった ${hung}`, hung === 0 && other === 0, { ok, refused, hung, other });
}

// ---------- 3. JWW の図形の一覧を手放す ----------
const digest = (s: Scene): string => {
  const parts: string[] = [];
  const walk = (k: string, x: unknown): void => {
    if (ArrayBuffer.isView(x)) { parts.push(`${k}:${Array.from(new Uint8Array(x.buffer, x.byteOffset, x.byteLength)).join(',')}`); return; }
    if (x && typeof x === 'object') { for (const kk of Object.keys(x).sort()) walk(`${k}.${kk}`, (x as Record<string, unknown>)[kk]); return; }
    parts.push(`${k}=${JSON.stringify(x)}`);
  };
  walk('', s);
  return parts.join('|');
};
{
  const entities = [
    { line: [0, 0, 100, 0] }, { line: [0, 0, 0, 50] },
    { arc: [50, 50, 20, 0, Math.PI * 2, true] },
    { text: 'あいう', at: [10, 10] },
    { ref: 2, at: [200, 0] },
  ];
  const bytes = makeJww({ entities, defs: [{ no: 2, entities: [{ line: [0, 0, 5, 0] }] }] }) as Uint8Array;
  const ab = (): ArrayBuffer => bytes.slice().buffer;
  const doc1 = parseJww(ab());
  const counts = entityCounts(doc1);
  const kept = buildScene(doc1);
  check('JWW：手放さなければ図形の一覧はそのまま', entityCounts(doc1).lines === counts.lines && doc1.entities.arcs.length === counts.arcs);
  const doc2 = parseJww(ab());
  const released = buildScene(doc2, true);
  check('JWW：手放すと図形の一覧は空になる', doc2.entities.lines.length === 0 && doc2.entities.arcs.length === 0 && doc2.blockDefs.size === 0);
  check('JWW：手放しても描画データは同じ', digest(kept) === digest(released));
  // 2 回読み（場所だけ覚えて読み直す）でも、1 回で読んだときと描画データ・図形の数が同じ
  const idx = parseJwwIndexed(ab());
  check('2 回読み：図形の数が 1 回で読んだときと同じ', JSON.stringify(entityCounts(idx)) === JSON.stringify(counts));
  check('2 回読み：描画データが 1 回で読んだときと同じ（部品・文字・円を含む）', digest(buildScene(idx)) === digest(kept));
  check('2 回読み：同じ図形を何度読み直しても同じ', JSON.stringify(idx.entities.lines.at(1)) === JSON.stringify(idx.entities.lines.at(1))
    && JSON.stringify(idx.entities.texts.at(0)) === JSON.stringify(parseJww(ab()).entities.texts[0]) && idx.entities.lines.at(99) === undefined);
  const { info } = await loadDrawing(ab(), 'x.jww');
  check('JWW：読み込んだ図面の情報の図形の数は、手放す前に数えたもの', JSON.stringify(info.counts) === JSON.stringify(counts), info.counts);
  check('JWW：情報の図形の数は、図形の一覧から作る今までの方法と同じ',
    JSON.stringify(buildInfo(parseJww(ab()), kept, 'x.jww', 0).counts) === JSON.stringify(info.counts));
}

// ---------- 4. 50MB の検証図面（あれば） ----------
{
  const file = fileURLToPath(new URL('../samples/large/JWW_test_50MB.jww', import.meta.url));
  if (!existsSync(file)) {
    console.log(`SKIP: ${file} が無いので 50MB の図面は確かめていません`);
  } else {
    const b = readFileSync(file);
    const ab = (): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    const counts = entityCounts(parseJww(ab()));
    const { scene, info } = await loadDrawing(ab(), 'JWW_test_50MB.jww');
    check('50MB：図形の数が手放す前と同じで、欠けた図形も「一部未表示」の警告もない',
      JSON.stringify(info.counts) === JSON.stringify(counts) && !scene.missing
      && !info.warnings.includes(TRUNCATED_WARNING) && !info.warnings.includes(DEEP_WARNING), { counts: info.counts, warnings: info.warnings });
  }
}

// ---------- 5. 表示したあとのメモリ（吸着の索引を軽く・つながりを小分けに作る） ----------
{
  // 曲線の対応：範囲だけを持つ形と、線分 1 本ずつの表とで、全部の線分の答えが同じ
  const sameCurves = (s: Scene): boolean => {
    const map = curveIndex(s);
    const arr = curveIndexArray(s);
    for (let i = 0; i < arr.length; i++) if (map.of(i) !== arr[i]) return false;
    return true;
  };
  // つながり：どう区切って作っても、一度に作ったものと 1 つも違わない
  const sameJoins = (s: Scene, per: number): boolean => {
    const whole = joinTangents(s.linePos, s.lineColor, s.lineLayer);
    const n = s.linePos.length / 4;
    const chunk = new Int16Array(Math.max(1, Math.min(n, per)) * 2);
    for (let from = 0; from < n; from += per) {
      const to = Math.min(n, from + per);
      joinTangentsRange(s.linePos, s.lineColor, s.lineLayer, from, to, chunk);
      for (let k = 0; k < (to - from) * 2; k++) if (chunk[k] !== whole[from * 2 + k]) return false;
    }
    return true;
  };
  const scenes: [string, Scene][] = [];
  const many = [];
  for (let k = 0; k < 400; k++) {
    const x = (k % 20) * 30, y = Math.floor(k / 20) * 30;
    many.push({ arc: [x, y, 8, 0, Math.PI * 2, true] }, { arc: [x + 10, y, 6, 0.3, 2.1, false] }, { line: [x - 10, y, x + 20, y] });
    many.push({ ref: 3, at: [x, y + 12] });
  }
  const synth = makeJww({ entities: many, defs: [{ no: 3, entities: [{ arc: [0, 0, 2, 0, Math.PI * 2, true] }] }] }) as Uint8Array;
  scenes.push(['合成（円・円弧・部品の中の円）', (await loadDrawing(synth.slice().buffer, 's.jww')).scene]);
  for (const f of ['a-ruishin.jww', 'b-synth.jww', 'large/JWW_test_50MB.jww']) {
    const file = path.join(samplesDir, f);
    if (!existsSync(file)) { console.log(`SKIP: ${f}`); continue; }
    const b = readFileSync(file);
    scenes.push([f, (await loadDrawing(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), f)).scene]);
  }
  for (const [name, s] of scenes) {
    check(`曲線の対応（${name}）：範囲だけを持つ形でも、全部の線分の答えが同じ`, sameCurves(s));
    check(`つながり（${name}）：区切って作っても一度に作ったものと同じ（1・7・1000・26 万本ずつ）`,
      [1, 7, 1000, 1 << 18].every((per) => sameJoins(s, per)));
  }
  // 範囲が重なる・並びが逆・範囲の無い古い形でも、答えは線分 1 本ずつの表と同じ（重なりは表に戻す）
  const base = scenes[0][1];
  const k = base.curveLines!.length / 2;
  const shuffled = Uint32Array.from(base.curveLines!);
  for (let i = 0; i + 3 < shuffled.length; i += 4) { const a = shuffled[i], b = shuffled[i + 1]; shuffled[i] = shuffled[i + 2]; shuffled[i + 1] = shuffled[i + 3]; shuffled[i + 2] = a; shuffled[i + 3] = b; }
  const overlap = Uint32Array.from(base.curveLines!);
  overlap[3] = overlap[3] + 5; // 2 つ目の範囲を後ろへ伸ばして 3 つ目と重ねる
  check(`曲線の対応：並びが逆（${k} 個の式）でも同じ`, sameCurves({ ...base, curveLines: shuffled }));
  check('曲線の対応：範囲が重なっても同じ（後の式が勝つ）', sameCurves({ ...base, curveLines: overlap }));
  check('曲線の対応：範囲の無い古い形でも同じ', sameCurves({ ...base, curveLines: undefined }));
  check('曲線の対応：線分の数を超える範囲は切る', sameCurves({ ...base, curveLines: Uint32Array.from([0, base.lineEntity.length + 9]) }));

  // 調べ済みの印（2 バイト）：回の番号が上限を超えて数え直しても、答えは同じ
  const idx = new SnapIndex(base);
  const pts: [number, number][] = [];
  let seed = 7;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  for (let i = 0; i < 300; i++) pts.push([base.bounds.minX + rnd() * (base.bounds.maxX - base.bounds.minX), base.bounds.minY + rnd() * (base.bounds.maxY - base.bounds.minY)]);
  const ask = (ix: SnapIndex): string => JSON.stringify(pts.map(([x, y]) => [ix.query(x, y, 15), ix.linesNear(x, y, 15)]));
  const first = ask(idx);
  let wraps = 0, last = 0;
  for (let i = 0; i < VISIT_LIMIT * 2 + 500; i++) {
    const [x, y] = pts[i % pts.length];
    idx.linesNear(x, y, 15);
    const v = (idx as unknown as { visit: number }).visit;
    if (v < last) wraps++;
    last = v;
    if (v <= 0 || v >= VISIT_LIMIT) { wraps = -1e9; break; }
  }
  check(`調べ済みの印：回の番号を ${wraps} 回数え直しても 1〜${VISIT_LIMIT - 1} に収まる`, wraps >= 2);
  check('調べ済みの印：数え直したあとも、同じ場所の答えが最初と同じ', ask(idx) === first && ask(new SnapIndex(base)) === first);
}

console.log(failures === 0 ? 'すべて OK' : `NG が ${failures} 件`);
process.exit(failures === 0 ? 0 : 1);
