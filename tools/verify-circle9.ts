// 円の 9 点吸着（D-158・D-160）の確かめ（ブラウザ不要）。
//   node tools/verify-circle9.ts [図面 .jww ...]
// 1. 合成した図形で答えの分かっている場面：9 点の座標（倍精度・0/90/180/270 度は足し算だけ）、部品の回転・反転・拡大、
//    原点から遠い円、対象外（円弧・楕円・部品で楕円になった円）、小さい円、隠したレイヤ、上限で途中まで切れた円、
//    重なった円・同心円・縮尺の違う円、対象の円の保持、直交、累進の起点（円の 9 点を渡さない）は今と同じ
// 2. 図面：索引で選んだ答えが、すべての線分・点・円を調べた答え（総当たり）と同じか（CPU 本命 ON・OFF の両方）、
//    円の 9 点を渡したときと渡さないときで答えが変わった所が「円周点」か「真円の中心の倍精度化」だけか
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { lines as fullLines } from './full-lines.ts';
import { parseJww } from '../src/jww/parser.ts';
import {
  Builder, Palette, KIND, SNAP_FLAG, lineTable, finishScene, MAX_LINE_FLOATS, IDENTITY, CURVE_STRIDE, arcSegments,
  buildScene, type Scene,
} from '../src/render/geometry.ts';
import { emitConic } from '../src/render/prim.ts';
import { expandEntities } from '../src/render/entities.ts';
import {
  SnapIndex, snapTable, circlePoints, curveIndex, onlinePoint, arcMidpoint, segmentCrossings, CIRCLE_ANGLES,
  type CircleSnapOptions, type CurveMap, type SnapResult,
} from '../src/measure/snap.ts';
import {
  emptyEntities, type JwwArc, type JwwBlockDef, type JwwDocument, type JwwEntities, type JwwLine,
} from '../src/jww/types.ts';

let failures = 0;
let checks = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  checks++;
  if (ok) return;
  failures++;
  console.log(`NG: ${msg}${info === undefined ? '' : ` ${JSON.stringify(info)}`}`);
};

const setMode = (on: boolean): void => {
  lineTable.lazy = on;
  snapTable.levels = on;
  snapTable.curves = on;
};

// ---------- 合成した図形 ----------

const common = { group: 0, penStyle: 1, penColor: 1, penWidth: 0, layer: 0, glayer: 0, flag: 0 };
const line = (x1: number, y1: number, x2: number, y2: number, glayer = 0): JwwLine => ({ ...common, glayer, x1, y1, x2, y2 });
const arc = (
  cx: number, cy: number, radius: number, o: { start?: number; sweep?: number; flat?: number; tilt?: number; glayer?: number; layer?: number } = {},
): JwwArc => {
  const sweep = o.sweep ?? Math.PI * 2;
  return {
    ...common, glayer: o.glayer ?? 0, layer: o.layer ?? 0, cx, cy, radius, startAngle: o.start ?? 0, arcAngle: sweep,
    tilt: o.tilt ?? 0, flatness: o.flat ?? 1, isCircle: sweep >= Math.PI * 2,
  };
};

function makeDoc(parts: Partial<JwwEntities>, blockDefs = new Map<number, JwwBlockDef>(), scales: number[] = []): JwwDocument {
  const layers = Array.from({ length: 16 }, () => ({ state: 2, protect: 0, name: '' }));
  return {
    header: {
      version: 600, memo: '', paperSize: 3, writeGroup: 0,
      groups: Array.from({ length: 16 }, (_, g) => ({ state: 2, writeLayer: 0, scale: scales[g] ?? 100, protect: 0, name: '', layers })),
      penColors: Array.from({ length: 10 }, () => ({ rgb: 0xffffff, width: 1 })),
      sxfColors: [], sxfColorNames: [], sxfLineTypeNames: [], zoom: 1, originX: 0, originY: 0,
    },
    entities: { ...emptyEntities(), ...parts },
    blockDefs,
    warnings: [],
  };
}

const opts = (minRadius = 0.01, hold: CircleSnapOptions['hold'] = null): CircleSnapOptions => ({ minRadius, hold });
const same = (a: number, b: number): boolean => a === b;

function synthetic(mode: boolean): void {
  setMode(mode);
  const tag = mode ? '[ON]' : '[OFF]';

  // 1. 9 点の座標：中心は元の式の倍精度、円周は circlePoints と 1 ビットも同じ。0/90/180/270 度は cx±r・cy±r そのもの
  const cases: Array<[number, number, number]> = [
    [0, 0, 5], [-123.456, -789.012, 37.5], [1_000_500.25, -999_000.125, 12.3], [999_000, 999_000, 5], [3, -4, 100_000],
  ];
  // 原点から 1,000km 離れた 0.1mm の円：線分の座標の丸めが線分の長さに近く、全周かを見分けられないので 9 点吸着しない
  {
    const scene = buildScene(makeDoc({ arcs: [arc(999_000, 999_000, 0.1)] }));
    const index = new SnapIndex(scene);
    const got = index.query(999_000.1003, 999_000, 0.05, opts(0.001));
    const ctr = index.query(999_000.001, 999_000, 0.05, opts(0.001));
    check(`${tag} 見分けられない円は 9 点吸着しない（中心は倍精度で吸着）`, got.kind !== 'quadrant' && !got.circle
      && ctr.kind === 'center' && ctr.x === 999_000 && ctr.y === 999_000 && !ctr.circle, { got, ctr });
  }
  for (const [cx, cy, r] of cases) {
    const scene = buildScene(makeDoc({ arcs: [arc(cx, cy, r)] }));
    const index = new SnapIndex(scene);
    const pts = circlePoints(cx, cy, r);
    const snapR = r * 0.05;
    // 中心
    {
      const got = index.query(cx + snapR * 0.3, cy - snapR * 0.2, snapR, opts(r * 0.01));
      check(`${tag} 中心は元の式の倍精度 (${cx},${cy},${r})`, got.kind === 'center' && same(got.x, cx) && same(got.y, cy), got);
      check(`${tag} 中心でも対象の円が付く (${cx},${cy},${r})`, !!got.circle && got.circle.r === r, got.circle);
    }
    for (let j = 1; j <= 8; j++) {
      const [px, py] = pts[j];
      // 指は点から外向きに少し・円に沿って少しずらす（円の線の上を正確になぞると「線上」が勝つのは今の中点と同じ）
      const a = (CIRCLE_ANGLES[j - 1] * Math.PI) / 180;
      const fx = px + snapR * (0.03 * Math.cos(a) - 0.01 * Math.sin(a)), fy = py + snapR * (0.03 * Math.sin(a) + 0.01 * Math.cos(a));
      const got = index.query(fx, fy, snapR, opts(r * 0.01));
      check(`${tag} 円周 ${CIRCLE_ANGLES[j - 1]}° に吸着 (${cx},${cy},${r})`,
        got.kind === 'quadrant' && got.angle === CIRCLE_ANGLES[j - 1] && same(got.x, px) && same(got.y, py), got);
    }
    check(`${tag} 0/90/180/270° は足し算だけ`, pts[1][0] === cx + r && pts[1][1] === cy && pts[3][0] === cx && pts[3][1] === cy + r
      && pts[5][0] === cx - r && pts[7][1] === cy - r);
    // 円の 9 点を渡さないとき（累進の起点）は円周点にならない
    const old = index.query(pts[2][0], pts[2][1], snapR);
    check(`${tag} 9 点を渡さなければ円周点にならない`, old.kind !== 'quadrant' && old.circle === undefined, old);
  }

  // 2. 部品の回転・反転・等倍以外の拡大（真円のまま）：円周点は図面の右を 0° とした向き
  {
    const def: JwwBlockDef = { no: 1, referred: true, time: 0, name: 'p', entities: { ...emptyEntities(), arcs: [arc(1, 2, 4, { start: 0.7 })] } };
    const refs = [
      { ...common, x: 50, y: 10, scaleX: 1, scaleY: 1, angle: Math.PI / 6, defNo: 1 },
      { ...common, x: -50, y: 10, scaleX: -2.5, scaleY: 2.5, angle: 0.3, defNo: 1 },
      { ...common, x: 0, y: -60, scaleX: 3, scaleY: -3, angle: -1.1, defNo: 1 },
    ];
    const scene = buildScene(makeDoc({ blocks: refs }, new Map([[1, def]])));
    const index = new SnapIndex(scene);
    for (const ref of refs) {
      const co = Math.cos(ref.angle), si = Math.sin(ref.angle);
      const lx = 1 * ref.scaleX, ly = 2 * ref.scaleY;
      const cx = ref.x + lx * co - ly * si, cy = ref.y + lx * si + ly * co;
      const r = 4 * Math.abs(ref.scaleX);
      for (let j = 1; j <= 8; j++) {
        const a = (CIRCLE_ANGLES[j - 1] * Math.PI) / 180;
        const wx = cx + r * Math.cos(a), wy = cy + r * Math.sin(a);
        const got = index.query(wx + 0.015 * Math.cos(a), wy + 0.015 * Math.sin(a), 0.5, opts());
        check(`${tag} 部品の円（回転${ref.angle} 倍率${ref.scaleX}）の ${CIRCLE_ANGLES[j - 1]}°`,
          got.kind === 'quadrant' && got.angle === CIRCLE_ANGLES[j - 1] && Math.hypot(got.x - wx, got.y - wy) < 1e-9 * (1 + r), got);
      }
    }
  }

  // 3. 対象外：円弧・楕円・部品で楕円になった円・小さい円では円周点も印も出ない（中心・線上は今までどおり）
  {
    const def: JwwBlockDef = { no: 1, referred: true, time: 0, name: 'p', entities: { ...emptyEntities(), arcs: [arc(0, 0, 4)] } };
    const scene = buildScene(makeDoc({
      arcs: [arc(0, 0, 5, { sweep: Math.PI * 1.9 }), arc(30, 0, 5, { flat: 0.5, tilt: 0.3 }), arc(90, 0, 1)],
      blocks: [{ ...common, x: 60, y: 0, scaleX: 2, scaleY: 1, angle: 0, defNo: 1 }],
    }, new Map([[1, def]])));
    const index = new SnapIndex(scene);
    let bad = 0;
    for (const [cx, r] of [[0, 5], [30, 5], [60, 8], [90, 1]] as const) {
      for (let a = 0; a < 360; a += 7.5) {
        const t = (a * Math.PI) / 180;
        const got = index.query(cx + r * Math.cos(t) + 0.02, r * Math.sin(t) * (cx === 30 ? 0.5 : 1), 0.6, opts(cx === 90 ? 2 : 0.01));
        if (got.kind === 'quadrant' || got.circle) bad++;
      }
    }
    check(`${tag} 円弧・楕円・楕円になった円・小さい円では円周点も印も出ない`, bad === 0, { bad });
    const c = index.query(90.01, 0.01, 0.6, opts(2));
    check(`${tag} 小さい円の中心は今までどおり吸着`, c.kind === 'center' && c.x === 90 && c.y === 0 && !c.circle, c);
  }

  // 4. 隠したレイヤの円には吸着しない（中心も円周点も印も）
  {
    const scene = buildScene(makeDoc({ arcs: [arc(0, 0, 5, { layer: 3 })] }));
    const index = new SnapIndex(scene);
    const mask = new Uint8Array(256).fill(1);
    mask[3] = 0;
    index.setVisibleLayers(mask);
    const a = index.query(5.01, 0, 1, opts());
    const b = index.query(0.01, 0, 1, opts());
    check(`${tag} 隠したレイヤの円には吸着しない`, a.kind === 'free' && !a.circle && b.kind === 'free' && !b.circle, { a, b });
  }

  // 5. 優先順位：端点・交点・中心は円周点より強い。同じ位置なら今までの候補の種類のまま（印はその点を吸着中にする）
  {
    const scene = buildScene(makeDoc({ arcs: [arc(0, 0, 5)], lines: [line(5, 0, 12, 0), line(-8, 8, 8, -8)] }));
    const index = new SnapIndex(scene);
    const e = index.query(5.02, 0.01, 1, opts());
    check(`${tag} 同じ位置の端点が円周点より優先`, e.kind === 'endpoint' && !!e.circle, e);
    const d = 5 * Math.SQRT1_2;
    const x = index.query(d + 0.01, -d + 0.02, 1, opts());
    check(`${tag} 同じ位置の交点が円周点より優先`, x.kind === 'intersection' && !!x.circle, x);
    // 線上（2.2）と円周点（0.95）：円周の 0° から円に沿って少し離れた所では、線上（任意の位置）も取れる
    const t = 0.4; // 5 × 0.4 = 2mm ほど離れた所
    const o = index.query(5 * Math.cos(t) + 0.05, 5 * Math.sin(t), 1, opts());
    check(`${tag} 円周点から離れた円周上は線上のまま`, o.kind === 'online', o);
  }

  // 6. 重なった円・同心円・縮尺の違うレイヤグループ
  {
    const scene = buildScene(makeDoc({
      arcs: [arc(0, 0, 10, { glayer: 0 }), arc(0, 0, 4, { glayer: 1 }), arc(14, 0, 6, { glayer: 1 })],
    }, new Map(), [100, 50]));
    const index = new SnapIndex(scene);
    const groupOfCurve = (k: number): number => scene.entities.group[scene.curves[k * CURVE_STRIDE]];
    const small = index.query(4.02, 0.01, 1, opts());
    check(`${tag} 同心円：小さい円の 0° はその円・その縮尺`, small.kind === 'quadrant' && small.circle?.r === 4 && small.glayer === groupOfCurve(small.circle.curve), small);
    const big = index.query(0, 10.02, 1, opts());
    check(`${tag} 同心円：大きい円の 90° はその円・その縮尺`, big.kind === 'quadrant' && big.circle?.r === 10 && big.glayer === groupOfCurve(big.circle.curve), big);
    check(`${tag} 縮尺の違う円は違うレイヤグループで測る`, small.glayer !== big.glayer, { small: small.glayer, big: big.glayer });
    const ctr = index.query(0.3, 0.2, 1, opts());
    check(`${tag} 同心円の中心では、円周が近い円の印`, ctr.kind === 'center' && ctr.circle?.r === 4, ctr);
    check(`${tag} 同心円の中心：測る縮尺は印の円のもの（レイヤグループ・縮尺が一致）`,
      !!ctr.circle && ctr.glayer === groupOfCurve(ctr.circle.curve) && scene.scales[ctr.glayer] === scene.scales[groupOfCurve(ctr.circle.curve)],
      { glayer: ctr.glayer, circleGroup: ctr.circle && groupOfCurve(ctr.circle.curve) });
    const ctrBig = index.query(0.3, 0.2, 12, opts());
    check(`${tag} 同心円の中心（吸着半径が大きいとき）も、印の円と測る縮尺が一致`,
      ctrBig.kind === 'center' && !!ctrBig.circle && ctrBig.glayer === groupOfCurve(ctrBig.circle.curve), ctrBig);
    // 並び順を入れ替えた同心円（先に見つかる中心と、印の円が違う縮尺になる並び）
    for (const order of [0, 1]) {
      const pair = [arc(0, 0, 10, { glayer: 0 }), arc(0, 0, 4, { glayer: 1 })];
      const sc2 = buildScene(makeDoc({ arcs: order ? pair.reverse() : pair }, new Map(), [100, 50]));
      const ix2 = new SnapIndex(sc2);
      const g2 = (k: number): number => sc2.entities.group[sc2.curves[k * CURVE_STRIDE]];
      for (const [fx, fy, want] of [[0.2, 0.1, 4], [0.1, 0.05, 4]] as const) {
        const q = ix2.query(fx, fy, 1, opts());
        check(`${tag} 同心円（並び ${order}）：中心で印の円 r${want}・縮尺が一致`,
          q.kind === 'center' && q.circle?.r === want && q.glayer === g2(q.circle.curve) && sc2.scales[q.glayer] === sc2.scales[g2(q.circle.curve)], q);
      }
      // 直交で中心を選んだとき、印を付ける円は選んだ点と同じ縮尺のものだけ
      const ax = ix2.queryOnAxis(0, -20, 'vertical', 0.1, 0.2, 1, opts());
      check(`${tag} 直交・同心円（並び ${order}）：印の円と測る縮尺が一致`,
        ax.kind === 'center' && (!ax.circle || ax.glayer === g2(ax.circle.curve)), ax);
    }
    // 2 つの円の円周が近い所：指に近い円の 9 点
    const p = index.query(8.02, 0.01, 1, opts());
    check(`${tag} 重なった円：近い円（右の円の 180°）`, p.kind === 'quadrant' && p.circle?.r === 6 && p.angle === 180, p);
  }

  // 7. 対象の円の保持：大きい円の円周から中心へ指を動かす途中も印を出し、円の外へ離れたら消す
  {
    const scene = buildScene(makeDoc({ arcs: [arc(0, 0, 100)], lines: [line(30, 30, 40, 30)] }));
    const index = new SnapIndex(scene);
    const first = index.query(100.5, 0, 3, opts());
    check(`${tag} 保持：円周の 0° で対象の円`, first.kind === 'quadrant' && first.circle?.r === 100, first);
    let hold = first.circle ?? null;
    let lost = 0;
    for (let x = 95; x >= 0; x -= 5) {
      const got = index.query(x, 0.5, 3, opts(1, hold));
      if (got.circle?.curve !== first.circle?.curve) lost++;
      hold = got.circle ?? hold;
    }
    check(`${tag} 保持：中心まで動かす途中で印が消えない`, lost === 0, { lost });
    const mid = index.query(50, 0.5, 3, opts(1, null));
    check(`${tag} 保持しなければ、円の内側の離れた所では印なし`, !mid.circle, mid);
    const far = index.query(200, 0, 3, opts(1, first.circle));
    check(`${tag} 保持していても、円から離れたら印なし`, !far.circle && far.kind === 'free', far);
    const other = index.query(35, 30.2, 3, opts(1, first.circle));
    check(`${tag} 保持中も、ほかの線への吸着は妨げない`, other.kind === 'midpoint', other);
  }

  // 8. 直交：拘束線の上に正確にある円周点だけ。投影した点を円周点にしない。今までの直交の答えは変えない
  {
    const scene = buildScene(makeDoc({ arcs: [arc(0, 0, 5)] }));
    const index = new SnapIndex(scene);
    const d = 5 * Math.SQRT1_2;
    // 基準が 45° の高さ：拘束線と円の交点が 45°・135° の点（今までどおり交点が選ばれ、印はその点を吸着中に）
    const a = index.queryOnAxis(-20, d, 'horizontal', d + 0.05, d + 0.3, 1, opts());
    const a0 = index.queryOnAxis(-20, d, 'horizontal', d + 0.05, d + 0.3, 1);
    check(`${tag} 直交：今までと同じ位置・種類`, a.kind === a0.kind && Math.abs(a.x - a0.x) < 1e-12 && a.y === a0.y, { a, a0 });
    check(`${tag} 直交：45° の点と同じ位置なら印が付く`, !!a.circle && Math.abs(a.x - d) < 1e-9, a);
    // 基準が 45° より少し上：拘束線は円周点を通らない → 円周点にしない
    const b = index.queryOnAxis(-20, d + 0.01, 'horizontal', d, d, 1, opts());
    check(`${tag} 直交：投影した点は円周点にしない`, b.kind !== 'quadrant', b);
    // 中心から真上：90° の点（交点と同じ位置）
    const c = index.queryOnAxis(0, -20, 'vertical', 0.2, 5.1, 1, opts());
    check(`${tag} 直交：90° の点の位置`, c.kind !== 'free' && c.x === 0 && Math.abs(c.y - 5) < 1e-9, c);
  }
  // 8b. 直交・原点から遠い図面：倍精度の丸めを超えて拘束線から外れた点は、円周点にも 9 点の印の対象にもしない
  {
    const X = 1_000_000, Y = 2_000_000;
    const scene = buildScene(makeDoc({ arcs: [arc(X, Y, 200)] }));
    const index = new SnapIndex(scene);
    const k = index.query(X + 200.05, Y, 1, opts());
    const circle = k.circle;
    check(`${tag} 遠い円：円周 0° に吸着（倍精度）`, k.kind === 'quadrant' && k.x === X + 200 && k.y === Y, k);
    if (circle) {
      const p = circlePoints(circle.cx, circle.cy, circle.r);
      const [qx, qy] = p[2]; // 45°
      // 基準が 45° の点の高さちょうど：円周点（か同じ位置の交点）
      const on = index.queryOnAxis(X - 50, qy, 'horizontal', qx + 0.02, qy + 0.3, 1, opts());
      check(`${tag} 遠い円・直交：拘束線の上にちょうどある 45° は吸着できる`, on.kind !== 'free' && Math.abs(on.x - qx) < 1e-6 && on.y === qy, on);
      // 1e-7mm（丸めの分を大きく超え、前の判定 1e-9×座標＝2e-3mm より小さい）だけ外れた拘束線
      for (const off of [1e-7, 1e-5, -1e-7]) {
        const o = index.queryOnAxis(X - 50, qy + off, 'horizontal', qx + 0.02, qy + 0.3, 1, opts());
        // 円周点にしない。印を付けるのは、選んだ点が 9 点のどれかと倍精度の丸めの分（64 ulp）以内のときだけ
        const ulps = 64 * Number.EPSILON * Math.max(Math.abs(o.x), Math.abs(o.y));
        const nearest = Math.min(...p.map(([px, py]) => Math.hypot(px - o.x, py - o.y)));
        check(`${tag} 遠い円・直交：${off}mm 外れた拘束線では円周点にせず、印も付けない`, o.kind !== 'quadrant' && (o.circle === undefined || nearest <= ulps), { o, nearest, ulps });
      }
    }
  }
}

// 9. 上限で途中まで切れた円：表示されていない側の点に吸着しない（その円の 9 点吸着はしない）。全周ある円は使える
function cutCircle(mode: boolean): void {
  setMode(mode);
  const tag = mode ? '[ON]' : '[OFF]';
  lineTable.lazy = mode;
  const b = new Builder(new Palette({ base: () => [0, 0, 0], label: () => '' }), { arcTolerance: 0.02, pointRadius: () => 0 });
  lineTable.lazy = false;
  const conic = (cx: number, r: number) => ({ cx, cy: 0, ux: r, uy: 0, vx: 0, vy: r, start: 0, sweep: Math.PI * 2 });
  b.begin(KIND.circle, 1, 1, 0, 0, -1);
  emitConic(b, conic(-1000, 300), IDENTITY, 0, 0, false, true);
  b.end(300);
  b.begin(KIND.line, 1, 1, 0, 0, -1);
  const left = MAX_LINE_FLOATS / 4 - b.virtualLines - 100;
  for (let i = 0; i < left; i++) b.addSegment(i * 1e-3, -2000, i * 1e-3 + 1e-3, -2000, 0, 0, true);
  b.end(1);
  b.begin(KIND.circle, 1, 1, 0, 0, -1);
  emitConic(b, conic(5000, 300), IDENTITY, 0, 0, false, true);
  b.end(300);
  const scene = finishScene(b, { paper: null, dashes: new Uint32Array(128), scales: new Float64Array(16).fill(1) });
  setMode(mode);
  const index = new SnapIndex(scene);
  const n = arcSegments(300, Math.PI * 2);
  check(`${tag} 前提：2 つ目の円は上限で途中まで（${n} 本のうち 100 本）`, n > 100);
  const okFull = index.query(-1000 + 300.01, 0.01, 2, opts());
  check(`${tag} 全周ある円の 0° は円周点`, okFull.kind === 'quadrant' && !!okFull.circle, okFull);
  // 切れた円：出ている所（0° 付近）でも、9 点吸着はしない（印も出さない）。今までの線上・中心はそのまま
  let bad = 0;
  for (let j = 0; j < 8; j++) {
    const t = (j * Math.PI) / 4;
    const got = index.query(5000 + 300 * Math.cos(t) + 0.01, 300 * Math.sin(t), 2, opts());
    const old = index.query(5000 + 300 * Math.cos(t) + 0.01, 300 * Math.sin(t), 2);
    if (got.kind === 'quadrant' || got.circle || got.kind !== old.kind || got.x !== old.x || got.y !== old.y) bad++;
  }
  check(`${tag} 途中まで切れた円は 9 点吸着しない・今までの答えのまま`, bad === 0, { bad });
}

for (const mode of [false, true]) {
  synthetic(mode);
  cutCircle(mode);
}
setMode(false);
console.log(`合成した図形：${checks} 項目、NG ${failures}`);

// ---------- 図面：総当たりとの照合と、9 点を渡す前後の比べ ----------

const WEIGHT: Record<string, number> = {
  endpoint: 0.4, center: 0.45, intersection: 0.55, midpoint: 0.95, online: 2.2, quadrant: 0.95,
};
const CROSS_MAX = 60;

/** 真円で一周し、全周が描かれている円か（図形の線分の数が、許容誤差 0.02mm で一周を折った数と同じか） */
function usableCircles(scene: Scene): Map<number, { cx: number; cy: number; r: number; group: number }> {
  const e = expandEntities(scene);
  const out = new Map<number, { cx: number; cy: number; r: number; group: number }>();
  const n = scene.curves.length / CURVE_STRIDE;
  for (let k = 0; k < n; k++) {
    const o = k * CURVE_STRIDE;
    const ent = scene.curves[o];
    if (scene.entities.kind[ent] !== KIND.circle) continue;
    const [cx, cy, ux, uy, vx, vy, , sweep] = Array.from(scene.curves.subarray(o + 1, o + 9));
    const ul = Math.hypot(ux, uy), vl = Math.hypot(vx, vy);
    if (Math.abs(sweep) < Math.PI * 2 - 1e-12 || Math.abs(ul - vl) > ul * 1e-9 || Math.abs(ux * vx + uy * vy) > ul * vl * 1e-9) continue;
    if (e.lineCount[ent] !== arcSegments(ul, Math.PI * 2)) continue;
    out.set(k, { cx, cy, r: ul, group: scene.entities.group[ent] });
  }
  return out;
}

interface Best { kind: string; score: number; x: number; y: number }

function bruteForce(
  scene: Scene, curveOf: CurveMap, circles: Map<number, { cx: number; cy: number; r: number }>,
  x: number, y: number, radius: number, minR: number | null,
): Best | null {
  const { linePos: pos, lineSnap: snap } = fullLines(scene);
  const r2 = radius * radius;
  let best: Best | null = null;
  const consider = (px: number, py: number, kind: string): void => {
    const d2 = (px - x) ** 2 + (py - y) ** 2;
    if (d2 > r2) return;
    const score = Math.sqrt(d2) * WEIGHT[kind];
    if (!best || score < best.score) best = { kind, score, x: px, y: py };
  };
  const near: Array<[number, number]> = [];
  for (let i = 0; i < pos.length / 4; i++) {
    if (!snap[i]) continue;
    const ax = pos[i * 4], ay = pos[i * 4 + 1], bx = pos[i * 4 + 2], by = pos[i * 4 + 3];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const d2 = (ax + dx * t - x) ** 2 + (ay + dy * t - y) ** 2;
    if (d2 > r2) continue;
    near.push([d2, i]);
    const f = snap[i];
    if (f & SNAP_FLAG.start) consider(ax, ay, 'endpoint');
    if (f & SNAP_FLAG.end) consider(bx, by, 'endpoint');
    if (f & SNAP_FLAG.mid) consider((ax + bx) / 2, (ay + by) / 2, 'midpoint');
    const m = arcMidpoint(scene, curveOf, i);
    if (m) consider(m[0], m[1], 'midpoint');
    const q = onlinePoint(scene, curveOf, i, x, y);
    if (q) consider(q[0], q[1], 'online');
  }
  near.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = near.slice(0, CROSS_MAX).map((v) => v[1]);
  const hits: number[] = [];
  for (let a = 0; a < cross.length; a++) {
    for (let b = a + 1; b < cross.length; b++) {
      hits.length = 0;
      segmentCrossings(scene, curveOf, cross[a], cross[b], hits);
      for (let h = 0; h < hits.length; h += 2) consider(hits[h], hits[h + 1], 'intersection');
    }
  }
  // 単独点。円の 9 点を使うときは、真円の中心を元の式の倍精度の値に
  const pts = scene.snapPoint;
  const centerOf = new Map<number, [number, number]>();
  if (minR !== null) {
    for (let k = 0; k < scene.curves.length / CURVE_STRIDE; k++) {
      const o = k * CURVE_STRIDE;
      const ent = scene.curves[o];
      if (scene.entities.kind[ent] !== KIND.circle) continue;
      const ux = scene.curves[o + 3], uy = scene.curves[o + 4], vx = scene.curves[o + 5], vy = scene.curves[o + 6];
      const ul = Math.hypot(ux, uy), vl = Math.hypot(vx, vy);
      if (Math.abs(scene.curves[o + 8]) < Math.PI * 2 - 1e-12) continue;
      if (Math.abs(ul - vl) > ul * 1e-9 || Math.abs(ux * vx + uy * vy) > ul * vl * 1e-9) continue;
      if (!centerOf.has(ent)) centerOf.set(ent, [scene.curves[o + 1], scene.curves[o + 2]]);
    }
  }
  for (let i = 0; i < pts.length / 2; i++) {
    const c = minR !== null ? centerOf.get(scene.snapPointEntity[i]) : undefined;
    if (c) consider(c[0], c[1], 'center');
    else consider(pts[i * 2], pts[i * 2 + 1], 'center');
  }
  if (minR !== null) {
    for (const c of circles.values()) {
      if (c.r < minR) continue;
      const p = circlePoints(c.cx, c.cy, c.r);
      for (let j = 1; j <= 8; j++) consider(p[j][0], p[j][1], 'quadrant');
    }
  }
  return best;
}

const files = process.argv.slice(2);
if (!files.length) console.log('図面の照合：図面のパスが無いので SKIP');
const timeRows: string[] = [];
let totalTrials = 0, totalBad = 0, changedQuadrant = 0, changedCenter = 0, changedOther = 0;
for (const file of files) {
  const raw = readFileSync(file);
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  const doc = parseJww(ab);
  for (const mode of [false, true]) {
    setMode(mode);
    const scene = buildScene(doc);
    const index = new SnapIndex(scene);
    setMode(false);
    const curveOf = curveIndex(scene);
    const circles = usableCircles(scene);
    const label = `${basename(file)} ${mode ? 'ON' : 'OFF'}`;
    const b = scene.fitBounds;
    const cssW = 390, cssH = 844, dpr = 3;
    const fitZoom = Math.min((cssW * dpr) / Math.max(b.maxX - b.minX, 1e-6), (cssH * dpr) / Math.max(b.maxY - b.minY, 1e-6)) * 0.94;
    // 円の円周点のそば・円の内側・無作為な位置を混ぜる（円が無い図面は無作為な位置だけ）
    const list = [...circles.values()];
    let seed = 12345;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return seed / 4294967296;
    };
    const timesOld: number[] = [], timesNew: number[] = [];
    let bad = 0, trials = 0;
    const probes: Array<[number, number, number, number]> = [];
    const brute = scene.curves.length / CURVE_STRIDE < 200_000 && fullLines(scene).linePos.length / 4 < 2_000_000;
    for (const mag of [1, 8, 64]) {
      const zoom = fitZoom * mag;
      const radius = 22 * (dpr / zoom);
      const minR = 8 * (dpr / zoom);
      const N = brute ? 150 : 1000;
      for (let n = 0; n < N; n++) {
        let x: number, y: number;
        const pick = list.length ? list[Math.floor(rnd() * list.length)] : null;
        if (pick && n % 3 === 0) {
          const t = (Math.floor(rnd() * 8) * Math.PI) / 4 + (rnd() - 0.5) * 0.2;
          x = pick.cx + pick.r * Math.cos(t) + (rnd() - 0.5) * radius;
          y = pick.cy + pick.r * Math.sin(t) + (rnd() - 0.5) * radius;
        } else if (pick && n % 3 === 1) {
          x = pick.cx + (rnd() - 0.5) * radius * 2;
          y = pick.cy + (rnd() - 0.5) * radius * 2;
        } else {
          x = b.minX + rnd() * (b.maxX - b.minX);
          y = b.minY + rnd() * (b.maxY - b.minY);
        }
        probes.push([x, y, radius, minR]);
        const old = index.query(x, y, radius);
        const got: SnapResult = index.query(x, y, radius, opts(minR));
        // 前後の違い：円周点か、真円の中心の倍精度化（単精度の丸めの分だけ）以外で変わっていないか
        if (got.kind !== old.kind || got.x !== old.x || got.y !== old.y) {
          if (got.kind === 'quadrant') changedQuadrant++;
          else if (got.kind === 'center' && old.kind === 'center' && Math.hypot(got.x - old.x, got.y - old.y) <= 2.4e-7 * (Math.abs(got.x) + Math.abs(got.y) + 1)) changedCenter++;
          else {
            changedOther++;
            if (changedOther <= 5) console.log(`NG: ${label} 円周点・中心以外で答えが変わった`, { x, y, old, got });
          }
        }
        // 印の円と吸着先：吸着先が円周点ならその円の点そのもの
        if (got.kind === 'quadrant') {
          const c = got.circle!;
          const p = circlePoints(c.cx, c.cy, c.r)[1 + (got.angle ?? 0) / 45];
          if (p[0] !== got.x || p[1] !== got.y) {
            bad++;
            if (bad <= 3) console.log(`NG: ${label} 印の点と吸着先が違う`, got);
          }
        }
        if (brute) {
          const want = bruteForce(scene, curveOf, circles, x, y, radius, minR);
          trials++;
          const gotScore = got.kind === 'free' ? Infinity : Math.hypot(got.x - x, got.y - y) * WEIGHT[got.kind];
          const wantScore = want ? want.score : Infinity;
          if (!(gotScore <= wantScore * 1.0001 + 1e-12 && gotScore >= wantScore * 0.9999 - 1e-12) && !(gotScore === Infinity && wantScore === Infinity)) {
            bad++;
            if (bad <= 3) console.log(`NG: ${label} 総当たりと違う`, { x, y, got, want });
          }
        }
      }
    }
    // 吸着時間：同じ指の位置の並びを、9 点なし→9 点あり→9 点なし→9 点ありの順に 2 回ずつ流し、後の 2 回ずつで比べる
    // （先に流したほうだけが温まって得をしないように）
    for (let pass = 0; pass < 4; pass++) {
      const withCircle = pass % 2 === 1;
      for (const [x, y, radius, minR] of probes) {
        const t0 = performance.now();
        if (withCircle) index.query(x, y, radius, opts(minR));
        else index.query(x, y, radius);
        const dt = performance.now() - t0;
        if (pass >= 2) (withCircle ? timesNew : timesOld).push(dt);
      }
    }
    totalTrials += trials;
    totalBad += bad;
    const stat = (a: number[]): string => {
      const s = [...a].sort((p, q) => p - q);
      const avg = s.reduce((p, q) => p + q, 0) / s.length;
      return `平均 ${(avg * 1000).toFixed(1)}µs・95% ${(s[Math.floor(s.length * 0.95)] * 1000).toFixed(1)}µs・最大 ${(s[s.length - 1] * 1000).toFixed(1)}µs`;
    };
    const row = `${label}：円 ${circles.size}、吸着 ${timesNew.length} 回、総当たり ${brute ? `${trials} 回 違い ${bad}` : '省略（大きい図面）'}、`
      + `9 点なし ${stat(timesOld)} ／ 9 点あり ${stat(timesNew)}`;
    console.log(row);
    timeRows.push(row);
    if (bad) failures++;
  }
}
if (files.length) {
  console.log(`前後で答えが変わった所：円周点 ${changedQuadrant}、真円の中心の倍精度化 ${changedCenter}、それ以外 ${changedOther}`);
  if (changedOther) failures++;
  console.log(`総当たり ${totalTrials} 回、違い ${totalBad}`);
}
console.log(failures ? `NG ${failures} 件` : 'すべて OK');
process.exit(failures ? 1 : 0);
