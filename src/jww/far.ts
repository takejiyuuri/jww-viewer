/**
 * 年末開発強化 作業5（試作、既定は切）：原点から遠い JWW の座標を、図面の中ほどが原点に来るように寄せる量を決める。
 *
 * 描画と吸着は座標を単精度で持つので、原点から離れるほど細かい位置を表せない（実寸で 50km 離れると、2 点の距離が数 mm ずれる）。
 * 図面の座標を倍精度のまま引いてから単精度にすれば、図面の大きさの分だけの誤差で済む（DXF はすでにそうしている）。
 *
 * 寄せるのは、次の両方のときだけ：
 *   1. 今のままでは、寸法のずれが FAR_ERROR（実寸 0.05mm、表示の最小の桁 0.1mm の半分）を超えうる
 *   2. 図面の大きさに比べて十分に遠い（寄せると、どの図形のずれも今の 1/4 以下になる）
 * 遠い図形と近い図形が混ざった図面と、原点のまわりから広がる大きな図面は 2 を満たさない。中ほどに寄せると近い図形の精度を落とすので、今のまま（寄せない）
 */
import type { JwwBlockDef, JwwBlockRef, JwwEntitySource, JwwIndexedDocument } from './types.ts';

/** 寄せるか。worker が読み込みごとに決める */
export const farShift = { on: false };

/** 許す寸法のずれ（実寸 mm）。表示の最小の桁 0.1mm の半分 */
export const FAR_ERROR = 0.05;
/** 寄せるのは、座標の大きさがこの分の 1 以下になるときだけ */
const FAR_RATIO = 4;
/** 単精度で持った 2 点の距離のずれの上限（座標の大きさに対する割合）。1 点につき最大 2^-24 */
const REL = 2 ** -23;
/** 寄せる量の刻み（用紙上の mm）。きりのよい数だけを引く（元の座標の端数を変えない） */
const STEP = 10;
/** 座標として受け付ける値の上限（builder.ts の MAX_COORD と同じ）。壊れた値で範囲を決めない */
const LIMIT = 1e9;
/** 部品の入れ子をたどる深さの上限（builder.ts の MAX_DEPTH と同じ） */
const DEPTH = 16;

export class Box {
  minX = Infinity; minY = Infinity; maxX = -Infinity; maxY = -Infinity;
  add(x: number, y: number): void {
    if (!(Math.abs(x) <= LIMIT && Math.abs(y) <= LIMIT)) return;
    if (x < this.minX) this.minX = x;
    if (x > this.maxX) this.maxX = x;
    if (y < this.minY) this.minY = y;
    if (y > this.maxY) this.maxY = y;
  }
  get empty(): boolean { return !(this.minX <= this.maxX); }
}

/** 図形を範囲に入れる手続き。いちばん外側は読みながら（parser.ts）、部品の中身は配列から入れる */
export function boxSink(b: Box): {
  line(l: { x1: number; y1: number; x2: number; y2: number }): void;
  arc(a: { cx: number; cy: number; radius: number }): void;
  point(p: { x: number; y: number; temporary: boolean }): void;
  text(t: { x1: number; y1: number }): void;
  solid(s: { penStyle: number; x1: number; y1: number; x2: number; y2: number; x3: number; y3: number; x4: number; y4: number }): void;
} {
  const round = (x: number, y: number, r: number): void => { b.add(x - r, y - r); b.add(x + r, y + r); };
  return {
    line: (l) => { b.add(l.x1, l.y1); b.add(l.x2, l.y2); },
    arc: (a) => round(a.cx, a.cy, Math.abs(a.radius)),
    // 仮点は表示しない
    point: (p) => { if (!p.temporary) b.add(p.x, p.y); },
    text: (t) => b.add(t.x1, t.y1),
    solid: (s) => {
      // 円の塗りは、点の欄に中心・半径・角度が入っている
      if (s.penStyle >= 101) { round(s.x1, s.y1, Math.abs(s.x4)); return; }
      b.add(s.x1, s.y1); b.add(s.x2, s.y2); b.add(s.x3, s.y3); b.add(s.x4, s.y4);
    },
  };
}

/** 部品の中身の範囲（部品の座標）。中の部品も含む。自分を呼び出す部品・定義の無い部品は飛ばす */
function defBox(no: number, defs: Map<number, JwwBlockDef>, memo: Map<number, Box>, open: Set<number>): Box {
  const hit = memo.get(no);
  if (hit) return hit;
  const box = new Box();
  const def = defs.get(no);
  if (!def || open.has(no) || open.size >= DEPTH) return box;
  open.add(no);
  const e = def.entities;
  const s = boxSink(box);
  e.lines.forEach(s.line);
  e.arcs.forEach(s.arc);
  e.points.forEach(s.point);
  e.texts.forEach(s.text);
  e.solids.forEach(s.solid);
  for (const d of e.dims) s.line(d.line);
  for (const r of e.blocks) addRef(box, r, defs, memo, open);
  open.delete(no);
  memo.set(no, box);
  return box;
}

/** 配置した部品の範囲（四隅を配置の位置・倍率・回転で移した点）を box に入れる */
function addRef(box: Box, r: JwwBlockRef, defs: Map<number, JwwBlockDef>, memo: Map<number, Box>, open: Set<number>): void {
  const d = defBox(r.defNo, defs, memo, open);
  if (d.empty) return;
  const cos = Math.cos(r.angle), sin = Math.sin(r.angle);
  for (const x of [d.minX, d.maxX]) for (const y of [d.minY, d.maxY]) {
    const lx = x * r.scaleX, ly = y * r.scaleY;
    box.add(r.x + lx * cos - ly * sin, r.y + lx * sin + ly * cos);
  }
}

/**
 * 寄せる量（元の座標から引く、用紙上の mm）。寄せないなら null。
 * top は、いちばん外側の図形（部品の配置を除く）の範囲。部品の配置は、中身の範囲を移したもので数える
 * （部品の中身を遠い座標のまま持ち、配置は原点、という図面もあるため）
 */
export function shiftOf(doc: { header: JwwIndexedDocument['header']; entities: JwwEntitySource; blockDefs: Map<number, JwwBlockDef> }, top: Box): [number, number] | null {
  const box = new Box();
  if (!top.empty) { box.add(top.minX, top.minY); box.add(top.maxX, top.maxY); }
  const memo = new Map<number, Box>();
  const refs = doc.entities.blocks;
  for (let i = 0; i < refs.length; i++) addRef(box, refs.at(i)!, doc.blockDefs, memo, new Set());
  if (box.empty) return null;
  // いちばん大きい縮尺で見積もる（グループごとの図形の範囲までは見ない。大きめに見積もるだけ）
  let scale = 1;
  for (const g of doc.header.groups) if (Number.isFinite(g.scale) && g.scale > scale) scale = g.scale;
  const cx = (box.minX + box.maxX) / 2, cy = (box.minY + box.maxY) / 2;
  const before = Math.max(Math.abs(box.minX), Math.abs(box.maxX), Math.abs(box.minY), Math.abs(box.maxY));
  const after = Math.max(box.maxX - box.minX, box.maxY - box.minY) / 2 + STEP;
  if (before * REL * scale <= FAR_ERROR) return null;
  if (after > before / FAR_RATIO) return null;
  // きりのよい数にする。片方の軸だけが遠いときは、もう片方は動かさない
  const step = (v: number, half: number): number => (Math.abs(v) + half) * REL * scale <= FAR_ERROR ? 0 : Math.round(v / STEP) * STEP;
  const ox = step(cx, (box.maxX - box.minX) / 2), oy = step(cy, (box.maxY - box.minY) / 2);
  return ox === 0 && oy === 0 ? null : [ox, oy];
}
