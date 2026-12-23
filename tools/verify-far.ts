// 原点から遠い JWW の計測のずれと、図面の中ほどへ寄せる試作（年末開発強化 作業5、既定は切）の検査（ブラウザ不要）。
//   1. 近い図面は、切り替えを入れても 1 ビットも変わらない（縮尺 1/1〜1/1000、300 枚）
//   2. 縮尺と原点からの距離ごとの、6m の柱間のずれと「6.000 m」と出る割合（前と後の表）。寄せたら 0.05mm 以内・全部「6.000 m」
//   3. 寄せる境目（どの縮尺・どの距離から寄せるか）
//   4. 遠い図形と近い図形が混ざった図面は寄せない（表）
//   5. 部品（中身が遠い・配置が遠い）、円、面積、累進、文字、用紙枠、「全体」の範囲、1km 超の決まりへの影響
import { loadDrawing } from '../src/formats/load.ts';
import type { LoadedInfo } from '../src/formats/info.ts';
import { farShift } from '../src/jww/far.ts';
import { kFarCheck } from '../src/render/budget.ts';
import { lineTable, type Scene } from '../src/render/builder.ts';
import { SnapIndex, snapTable } from '../src/measure/snap.ts';
import { formatLength, measureArea, measureLengths, type MeasurePoint } from '../src/measure/measure.ts';
import { extractChains } from '../src/ruishin/extract.ts';
import { sceneDigest } from './scene-digest.ts';
import { makeJww } from './jww-synth.mjs';

lineTable.lazy = snapTable.levels = snapTable.curves = true;

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) { console.log(`OK: ${msg}`); return; }
  failures++;
  console.log(`NG: ${msg}${info === undefined ? '' : ` ${JSON.stringify(info)?.slice(0, 500)}`}`);
};
type Loaded = { scene: Scene; info: LoadedInfo };
async function open(bytes: Uint8Array, on: boolean): Promise<Loaded> {
  farShift.on = on;
  try {
    return await loadDrawing(bytes.slice().buffer as ArrayBuffer, 'far.jww');
  } finally {
    farShift.on = false;
  }
}
const digest = (l: Loaded): string => sceneDigest(l.scene, l.info.warnings) + JSON.stringify([l.scene.origin ?? null, l.scene.lostDims ?? null]);
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SCALES = [1, 50, 100, 200, 500, 1000];
const KM = 1e6;

// ---- 1. 近い図面
{
  const bad: unknown[] = [];
  for (let seed = 1; seed <= 300; seed++) {
    const r = rng(seed);
    const scale = SCALES[seed % SCALES.length];
    // A1（841×594）の用紙の中と、まわりに少しはみ出す所まで
    const p = (): [number, number] => [(r() - 0.5) * 830, (r() - 0.5) * 830];
    const entities: object[] = Array.from({ length: 60 }, () => {
      const [x, y] = p(), layer = [Math.floor(r() * 16), 0];
      switch (Math.floor(r() * 6)) {
        case 0: return { arc: [x * 0.9, y * 0.9, r() * 30, r(), r() * 6, r() < 0.5, r(), r() + 0.1], layer };
        case 1: return { solid: [x, y, ...p(), ...p(), ...p()], layer };
        case 2: return { dim: [x, y, x * 0.5, y], value: '100', layer };
        case 3: return { text: 'ABC', at: [x, y], angle: 0, size: 3, layer };
        case 4: return { ref: 1, at: [x * 0.9, y * 0.9], rot: r() * 6, layer };
        default: return { line: [x, y, ...p()], layer };
      }
    });
    const bytes = makeJww({ scale, entities, defs: [{ no: 1, entities: [{ line: [0, 0, 20, 10] }, { arc: [5, 5, 4, 0, 6.28, true] }] }] });
    const off = await open(bytes, false), on = await open(bytes, true);
    if (digest(off) !== digest(on)) bad.push([seed, scale, on.scene.origin]);
  }
  check('用紙（A1）の中の図面 300 枚：縮尺 1/1〜1/1000 のどれでも、入と切で 1 ビットも変わらない', bad.length === 0, bad);
}

// ---- 2. 6m の柱間
/** 建物の向き（度）。0 だと、丸めの刻みにそろった長さはどこに置いてもずれないので、斜めの建物でも見る */
const TILT = 17;
/** ちょうど 6m 離れた柱の組を 100 組。組ごとに端数の違う所に置く（端数がそろうと、丸めのずれが打ち消し合って見えなくなる） */
const PAIRS = 100;
function pairs(scale: number, ox: number, oy: number, r: () => number, tilt = TILT): { entities: object[]; at: [number, number][] } {
  const at: [number, number][] = [];
  const entities: object[] = [];
  for (let k = 0; k < PAIRS; k++) {
    // 柱の組どうしは 8m おき。縦横は 1 組ごとに替える
    const x = ox + (((k % 10) * 8000) + r() * 1000) / scale, y = oy + ((Math.floor(k / 10) * 8000) + r() * 1000) / scale;
    const th = ((tilt + (k % 2 ? 0 : 90)) * Math.PI) / 180;
    const ends: [number, number][] = [[x, y], [x + (6000 / scale) * Math.cos(th), y + (6000 / scale) * Math.sin(th)]];
    for (const [px, py] of ends) {
      at.push([px, py]);
      entities.push({ line: [px, py, px + 300 / scale, py] }, { line: [px, py, px, py + 300 / scale] });
    }
  }
  return { entities, at };
}
/** 原点から実寸 far（mm）だけ離れた図面 */
function grid(scale: number, far: number, tilt = TILT): { bytes: Uint8Array; at: [number, number][] } {
  const { entities, at } = pairs(scale, (far * 0.8) / scale, (-far * 0.6) / scale, rng(1), tilt);
  return { bytes: makeJww({ scale, entities }), at };
}
interface Err { max: number; ok: number; n: number; snapped: boolean }
/** 柱の角に吸着して、柱間を画面の計測と同じ道筋で測る */
function spans(l: Loaded, at: [number, number][], scale: number): Err {
  const [ox, oy] = l.scene.origin ?? [0, 0];
  const index = new SnapIndex(l.scene);
  // 指は角から少し外れた所（柱の線の無い側）に置く
  const off = 60 / scale;
  const pick = (k: number): MeasurePoint => index.query(at[k][0] - ox - off, at[k][1] - oy - off, 200 / scale, { minRadius: 1 }) as MeasurePoint;
  let max = 0, ok = 0, snapped = true;
  for (let k = 0; k < PAIRS; k++) {
    const p = pick(k * 2), q = pick(k * 2 + 1);
    if (p.kind !== 'endpoint' || q.kind !== 'endpoint') snapped = false;
    const mm = Math.hypot(q.x - p.x, q.y - p.y) * scale;
    max = Math.max(max, Math.abs(mm - 6000));
    if (formatLength(mm) === '6.000 m') ok++;
  }
  return { max, ok, n: PAIRS, snapped };
}
{
  console.log('   縮尺・原点からの距離｜斜めの建物 今：ずれの最大・「6.000 m」と出た数｜寄せた後｜縦横の建物 今｜寄せた後');
  const bad: unknown[] = [];
  for (const [scale, km] of [[1, 1], [1, 100], [100, 1], [100, 10], [100, 100], [500, 10], [500, 50], [500, 100], [1000, 50], [1000, 100]]) {
    const { bytes, at } = grid(scale, km * KM);
    const off = await open(bytes, false), on = await open(bytes, true);
    const a = spans(off, at, scale), b = spans(on, at, scale);
    const flat = grid(scale, km * KM, 0);
    const c = spans(await open(flat.bytes, false), flat.at, scale), d = spans(await open(flat.bytes, true), flat.at, scale);
    console.log(`   1/${scale}・${km}km｜${a.max.toFixed(3)}mm・${a.ok}/${a.n}｜${b.max.toFixed(3)}mm・${b.ok}/${b.n}${on.scene.origin ? '' : '（寄せない）'}｜${c.max.toFixed(3)}mm・${c.ok}/${c.n}｜${d.max.toFixed(3)}mm・${d.ok}/${d.n}`);
    if (!(b.max <= 0.05) || b.ok !== b.n || !b.snapped || !(d.max <= 0.05) || d.ok !== d.n || !d.snapped) bad.push([scale, km, b]);
  }
  check('寄せると、10 通りすべてで 6m の柱間のずれが 0.05mm 以内・すべて「6.000 m」', bad.length === 0, bad);
}

// ---- 3. 寄せる境目
{
  const rows: string[] = [], bad: unknown[] = [];
  for (const scale of SCALES) {
    let from = 0;
    for (const km of [0.05, 0.1, 0.2, 0.3, 0.35, 0.4, 0.45, 0.5, 0.6, 1, 2]) {
      const { bytes, at } = grid(scale, km * KM);
      const on = await open(bytes, true);
      if (on.scene.origin && !from) from = km;
      // 寄せなかった所でも、ずれは 0.05mm 以内のはず
      const e = spans(on, at, scale);
      if (e.max > 0.05 || e.ok !== e.n) bad.push([scale, km, e.max]);
    }
    rows.push(`1/${scale}：${from}km から`);
  }
  console.log(`   寄せ始める距離（実寸、80m 四方の図面）　${rows.join('　')}`);
  check('寄せなかった距離でも、ずれは 0.05mm 以内', bad.length === 0, bad);
}

// ---- 4. 遠い図形と近い図形が混ざる
{
  console.log('   混ざり方｜寄せるか｜遠い方のずれ（今 → 入）｜近い方のずれ（今 → 入）');
  const scale = 500;
  const bad: unknown[] = [];
  for (const [name, near, far] of [['近い 9 割・遠い 1 割', 9, 1], ['半分ずつ', 1, 1], ['遠い 9 割・近い 1 割（図面枠など）', 1, 9]] as const) {
    const R = rng(5);
    const entities: object[] = [];
    // 200m おきに n 個並べ、ずれは 1 個目で見る
    const put = (n: number, ox: number, oy: number): [number, number][] => {
      let first: [number, number][] = [];
      for (let k = 0; k < n; k++) {
        const g = pairs(scale, ox + k * 400, oy, R);
        entities.push(...g.entities);
        if (k === 0) first = g.at;
      }
      return first;
    };
    const a = put(near, 0, 0), b = put(far, 80000, -60000);
    const bytes = makeJww({ scale, entities });
    const off = await open(bytes, false), on = await open(bytes, true);
    const v = [spans(off, b, scale), spans(on, b, scale), spans(off, a, scale), spans(on, a, scale)].map((e) => e.max);
    console.log(`   ${name}｜${on.scene.origin ? '寄せる' : '寄せない'}｜${v[0].toFixed(2)} → ${v[1].toFixed(2)}mm｜${v[2].toFixed(3)} → ${v[3].toFixed(3)}mm`);
    if (on.scene.origin || digest(off) !== digest(on)) bad.push(name);
  }
  check('混ざった図面（1/500、近い方と 50km 先）は寄せず、今と 1 ビットも変わらない（遠い方のずれは残る）', bad.length === 0, bad);
}

// ---- 5. ほかの所への影響
{
  const S = 500, ox = 80000.25, oy = -60000.75;
  /** 同じ図面を、原点の近くと遠くに描く */
  const doc = (dx: number, dy: number, inDef: boolean): object => {
    const L = (x1: number, y1: number, x2: number, y2: number): object => ({ line: [x1 + dx, y1 + dy, x2 + dx, y2 + dy] });
    // 部品：中身を遠い座標で持って原点に置く形（DXF から変えた図面に多い）と、中身は原点のまわりで遠くに置く形
    const part = [[0, 0, 20, 0], [20, 0, 20, 12], [20, 12, 0, 12], [0, 12, 0, 0]];
    return {
      scale: S,
      entities: [
        L(0, 0, 60, 0), L(60, 0, 60, 24), L(60, 24, 0, 24), L(0, 24, 0, 0),
        { arc: [30 + dx, 40 + dy, 6, 0, Math.PI * 2, true] },
        { dim: [dx, dy - 10, dx + 12, dy - 10], value: '6000' }, { dim: [dx + 12, dy - 10, dx + 30, dy - 10], value: '9000' }, { dim: [dx + 30, dy - 10, dx + 60, dy - 10], value: '15000' },
        { text: 'ROOM', at: [dx + 5, dy + 5], angle: 0, size: 3 },
        { point: [dx + 40, dy + 40] },
        inDef ? { ref: 1, at: [0, 0] } : { ref: 1, at: [dx + 5, dy + 60] },
      ],
      defs: [{ no: 1, entities: part.map(([a, b, c, d]) => (inDef ? { line: [a + 5 + dx, b + 60 + dy, c + 5 + dx, d + 60 + dy] } : { line: [a, b, c, d] })) }],
    };
  };
  for (const inDef of [false, true]) {
    const label = inDef ? '部品の中身が遠い' : '部品の配置が遠い';
    const near = await open(makeJww(doc(0, 0, false)), false);
    const bytes = makeJww(doc(ox, oy, inDef));
    const on = await open(bytes, true), off = await open(bytes, false);
    const [sx, sy] = on.scene.origin ?? [0, 0];
    const wrong: unknown[] = [];
    const at = (l: Loaded, x: number, y: number): MeasurePoint => {
      const o = l.scene.origin ?? [0, 0];
      const [bx, by] = l === near ? [0, 0] : [ox, oy];
      const hit = new SnapIndex(l.scene).query(x + bx - o[0] - 0.2, y + by - o[1] - 0.2, 1, { minRadius: 0.5 });
      if (hit.kind !== 'endpoint' && hit.kind !== 'center') wrong.push([label, x, y, hit.kind]);
      return hit as MeasurePoint;
    };
    const values = (l: Loaded): number[] => {
      const room = measureArea([at(l, 0, 0), at(l, 60, 0), at(l, 60, 24), at(l, 0, 24)], S);
      const part = measureLengths([at(l, 5, 60), at(l, 25, 60), at(l, 25, 72)], S);
      const c = at(l, 30, 40), p = at(l, 40, 40);
      return [room.area / 1e6, part.total, Math.hypot(c.x - p.x, c.y - p.y) * S];
    };
    const v = values(on), w = values(near), z = values(off);
    console.log(`   ${label}：面積 m²・部品の長さ mm・円の中心から点 mm　正解 360, 16000, 5000　今 ${z.map((q) => q.toFixed(3)).join(', ')}　入 ${v.map((q) => q.toFixed(3)).join(', ')}`);
    check(`${label}：面積・部品の辺・円の中心から点までが、原点の近くに描いた図面と同じ（面積 0.001m²・長さ 0.05mm 以内）`,
      !!on.scene.origin && Math.abs(v[0] - w[0]) <= 1e-3 && Math.abs(v[1] - w[1]) <= 0.05 && Math.abs(v[2] - w[2]) <= 0.05 && wrong.length === 0, { v, w, wrong });
    const chain = (l: Loaded): string => extractChains(l.scene).map((c) => c.stops.map((s) => ((s - c.stops[0]) * S).toFixed(1)).join('-')).join('|');
    check(`${label}：累進の列と累計が、原点の近くに描いた図面と同じ`, chain(on) === chain(near) && chain(near) === '0.0-6000.0-15000.0-30000.0', [chain(on), chain(near)]);
    const f = on.scene.fitBounds, g = near.scene.fitBounds;
    const size = (b: typeof f): number[] => [b.maxX - b.minX, b.maxY - b.minY];
    check(`${label}：「全体」の範囲が図面をちょうど囲む（用紙枠も同じだけ動かす）`,
      on.scene.paper !== null && Math.abs(on.scene.paper.minX - (near.scene.paper!.minX - sx)) < 1e-6 && f.minX <= ox - sx + 0.01 && f.maxX >= ox - sx + 59.99 && size(f)[0] < 200,
      { on: size(f), near: size(g) });
    const same = ['lines', 'arcs', 'points', 'texts', 'dims', 'blocks'].every((k) => (on.info.counts as unknown as Record<string, number>)[k] === (off.info.counts as unknown as Record<string, number>)[k]);
    check(`${label}：図面情報の数・レイヤ・色・図形の表は変わらない`, same && on.scene.entities.count === off.scene.entities.count
      && String(on.scene.layerCounts) === String(off.scene.layerCounts) && String(on.scene.colors) === String(off.scene.colors)
      && String(on.scene.entities.kind) === String(off.scene.entities.kind));
  }
  // 1km（用紙上の座標 1,000,000mm）を超えたら K を使わない決まり（D-120）は、元の座標で見る
  const far: string[] = [];
  for (const m of [999, 1000, 1001, -999, -1001]) {
    const e = m * 1000;
    const bytes = makeJww({ scale: 1, entities: [{ line: [e - Math.sign(e) * 5000, 0, e, 0] }, { line: [e, 0, e, 3000] }] });
    const off = kFarCheck((await open(bytes, false)).scene), onS = await open(bytes, true), on = kFarCheck(onS.scene);
    if (!onS.scene.origin || off.far !== on.far || on.far !== Math.abs(m) > 1000) far.push(`${m}m 今 ${off.far} 入 ${on.far}`);
  }
  check('1km を超えたら描き方を替える決まりは、寄せても元の座標で判断する（±999・1000・±1001m）', far.length === 0, far);
  // こわれた値が 1 つあっても、範囲の見積もりが狂わない
  const { bytes, at } = grid(500, 50 * KM);
  const base = await open(bytes, true);
  const g = at.map(([x, y]) => ({ line: [x, y, x + 0.6, y] }));
  const broken = await open(makeJww({ scale: 500, entities: [...g, { line: [NaN, 0, 1e300, 5] }] }), true);
  check('使えない値の図形が混ざっていても、寄せる量は変わらない', JSON.stringify(broken.scene.origin) === JSON.stringify(base.scene.origin), [broken.scene.origin, base.scene.origin]);
}

console.log(failures ? `${failures} 件 NG` : 'すべて OK');
process.exit(failures ? 1 : 0);
