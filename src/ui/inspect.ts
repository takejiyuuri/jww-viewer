import type { Scene, SceneText } from '../render/geometry.ts';
import { KIND } from '../render/geometry.ts';
import type { SnapIndex } from '../measure/snap.ts';
import type { Highlight } from '../render/overlay.ts';
import { plainText } from '../render/textlayer.ts';
import { entBlock, entLength, entLines, entRgb, entSize2, entText, entTris } from '../render/entities.ts';
import { segsOf } from '../render/segs.ts';
import type { LoadedInfo } from '../jww/worker.ts';
import { hex1, layerStateName, lineTypeName } from '../jww/names.ts';
import { formatLength } from '../measure/measure.ts';

/** 図形の種類の呼び名 */
const KIND_LABEL: Record<number, string> = {
  [KIND.line]: '線',
  [KIND.arc]: '円弧',
  [KIND.circle]: '円',
  [KIND.text]: '文字',
  [KIND.solid]: 'ソリッド',
  [KIND.point]: '点',
  [KIND.dim]: '寸法線',
  [KIND.dimText]: '寸法値',
  [KIND.dimAux]: '寸法補助線',
  [KIND.polyline]: '折れ線',
  [KIND.spline]: 'スプライン',
  [KIND.hatch]: 'ハッチング',
};

/** 線種に意味がある図形 */
const HAS_LINE_TYPE = new Set<number>([KIND.line, KIND.arc, KIND.circle, KIND.dim, KIND.dimAux, KIND.polyline, KIND.spline]);

/** 文字の矩形（回転を考慮）に点が入っているか。pad だけ外側に甘く取る */
export function textContains(t: SceneText, x: number, y: number, pad: number): boolean {
  const a = (t.angle * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const dx = x - t.x;
  const dy = y - t.y;
  const u = dx * cos + dy * sin;
  const v = -dx * sin + dy * cos;
  return u >= -pad && u <= t.width + pad && v >= -pad && v <= t.height + pad;
}

/** 文字の四隅 [x0,y0, x1,y1, x2,y2, x3,y3] */
export function textCorners(t: SceneText): number[] {
  const a = (t.angle * Math.PI) / 180;
  const ux = Math.cos(a), uy = Math.sin(a);
  const vx = -uy, vy = ux;
  return [
    t.x, t.y,
    t.x + ux * t.width, t.y + uy * t.width,
    t.x + ux * t.width + vx * t.height, t.y + uy * t.width + vy * t.height,
    t.x + vx * t.height, t.y + vy * t.height,
  ];
}

function inTriangle(
  px: number, py: number,
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number,
): boolean {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/**
 * タップした位置にある図形を拾う。見えていない色・レイヤの図形は拾わない。
 * 線のすぐ近くなら線、文字の上なら文字、そうでなければ少し離れた線・点、最後に塗りの中、の順。
 * 塗りを最後にするのは、柱のように塗りの上に線や文字が載っているのが普通だから。
 * textShown を渡すと、それが false の文字（累進で隠している元の寸法の数字など）は拾わない。
 */
export function pickEntity(
  scene: Scene,
  index: SnapIndex,
  x: number, y: number, radius: number,
  visible: (color: number, layer: number) => boolean,
  textShown?: (text: number) => boolean,
): number {
  const near = index.nearestLine(x, y, radius);
  if (near.index >= 0 && near.dist <= radius * 0.35) return segsOf(scene).entity(near.index);

  // 文字は小さいものを優先する（大きな表題が手前の細かい文字を覆い隠さないように）
  let textHit = -1;
  let textArea = Infinity;
  const pad = radius * 0.15;
  for (let i = 0; i < scene.texts.length; i++) {
    const t = scene.texts[i];
    if (!visible(t.color, t.layer)) continue;
    if (textShown && !textShown(i)) continue;
    if (!textContains(t, x, y, pad)) continue;
    const area = t.width * t.height;
    if (area < textArea) {
      textArea = area;
      textHit = i;
    }
  }
  if (textHit >= 0) return scene.texts[textHit].entity;

  if (near.index >= 0) return segsOf(scene).entity(near.index);

  const pt = index.nearestPoint(x, y, radius * 0.6);
  if (pt >= 0) return scene.snapPointEntity[pt];

  const tri = scene.triPos;
  for (let i = tri.length / 6 - 1; i >= 0; i--) {
    // 後から描かれた塗りほど手前にあるので、後ろから見る
    if (!visible(scene.triColor[i * 3], scene.triLayer[i * 3])) continue;
    if (inTriangle(x, y, tri[i * 6], tri[i * 6 + 1], tri[i * 6 + 2], tri[i * 6 + 3], tri[i * 6 + 4], tri[i * 6 + 5])) {
      return scene.triEntity[i];
    }
  }
  return -1;
}

/**
 * レイヤ選択で、指の位置で選べる図形の候補（重なった線を選び分けるため）。拾う段は pickEntity と同じで、
 * ①指のすぐ近くの線（半径の 0.35 倍以内）②文字（小さい文字から）③少し離れた線 ④点 ⑤塗り（手前に描かれたものから）。
 * 同じ段の中は指に近い順、同じならレイヤの番号の小さい順、それも同じなら図形の番号の小さい順にする
 * （同じ所を同じようにタップすれば、いつも同じ並びになる）。同じレイヤの図形は最初の 1 つだけにする
 */
export function pickCandidates(
  scene: Scene,
  index: SnapIndex,
  x: number, y: number, radius: number,
  visible: (color: number, layer: number) => boolean,
  textShown?: (text: number) => boolean,
  /** 重なりを 1 つにまとめる見分け（既定はレイヤ。色選択では色のグループ） */
  keyOf?: (entity: number) => number,
): number[] {
  const layerOf = scene.entities.layer;
  const found: { entity: number; tier: number; key: number }[] = [];
  const segs = segsOf(scene);
  for (const near of index.linesNear(x, y, radius)) {
    found.push({ entity: segs.entity(near.index), tier: near.dist <= radius * 0.35 ? 0 : 2, key: near.dist });
  }
  const pad = radius * 0.15;
  for (let i = 0; i < scene.texts.length; i++) {
    const t = scene.texts[i];
    if (!visible(t.color, t.layer)) continue;
    if (textShown && !textShown(i)) continue;
    if (!textContains(t, x, y, pad)) continue;
    found.push({ entity: t.entity, tier: 1, key: t.width * t.height });
  }
  for (const near of index.pointsNear(x, y, radius * 0.6)) {
    found.push({ entity: scene.snapPointEntity[near.index], tier: 3, key: near.dist });
  }
  const tri = scene.triPos;
  const tris = tri.length / 6;
  for (let i = tris - 1; i >= 0; i--) {
    if (!visible(scene.triColor[i * 3], scene.triLayer[i * 3])) continue;
    if (inTriangle(x, y, tri[i * 6], tri[i * 6 + 1], tri[i * 6 + 2], tri[i * 6 + 3], tri[i * 6 + 4], tri[i * 6 + 5])) {
      // 後から描かれた塗りほど手前にあるので、手前から並べる
      found.push({ entity: scene.triEntity[i], tier: 4, key: tris - i });
    }
  }
  found.sort((a, b) => a.tier - b.tier || a.key - b.key || layerOf[a.entity] - layerOf[b.entity] || a.entity - b.entity);
  const seen = new Set<number>();
  const out: number[] = [];
  for (const f of found) {
    if (f.entity < 0) continue;
    const key = keyOf ? keyOf(f.entity) : layerOf[f.entity];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f.entity);
  }
  return out;
}

export function entityShape(scene: Scene, i: number): Highlight {
  const e = scene.entities;
  const [ls, lc] = entLines(scene, i);
  const [ts, tc] = entTris(scene, i);
  const ti = entText(e, i);
  let point: [number, number] | null = null;
  if (e.kind[i] === KIND.point) {
    for (let k = 0; k < scene.snapPointEntity.length; k++) {
      if (scene.snapPointEntity[k] === i) {
        point = [scene.snapPoint[k * 2], scene.snapPoint[k * 2 + 1]];
        break;
      }
    }
  }
  return {
    lines: segsOf(scene).slicePos(ls, lc),
    tris: scene.triPos.subarray(ts * 6, (ts + tc) * 6),
    box: ti >= 0 && scene.texts[ti] ? textCorners(scene.texts[ti]) : null,
    point,
  };
}

export interface EntityRow {
  label: string;
  /** そのまま HTML として差し込む（呼び出し側で値はエスケープ済み） */
  html: string;
}

export interface EntityDescription {
  kind: string;
  layer: number;
  rows: EntityRow[];
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
}

function formatScale(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0) return '1';
  return Number.isInteger(scale) ? String(scale) : scale.toFixed(3).replace(/0+$/, '');
}

/** 楕円（縦横の半径が違う円・円弧）か */
function isEllipse(e: Scene['entities'], i: number): boolean {
  const a = e.size[i];
  const b = entSize2(e, i);
  return a > 0 && Math.abs(a - b) > a * 1e-6;
}

/** 図形の種類の呼び名。楕円は円と分けて呼ぶ */
export function kindLabel(scene: Scene, i: number): string {
  const e = scene.entities;
  const kind = e.kind[i];
  if (kind === KIND.circle && isEllipse(e, i)) return '楕円';
  if (kind === KIND.arc && isEllipse(e, i)) return '楕円弧';
  return KIND_LABEL[kind] ?? '図形';
}

/** 「読めた所だけ」の図面で、図形 i の長さを出してよいか（縮尺と座標を確かめられたか。作業4、D-218） */
function lengthSure(scene: Scene, i: number): boolean {
  const t = scene.trust;
  if (!t) return true;
  if (!t.groups[scene.entities.group[i]]) return false;
  const u = t.unsure;
  if (!u) return true;
  let lo = 0, hi = u.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (u[m] < i) lo = m + 1;
    else hi = m;
  }
  return u[lo] !== i;
}

/** 長さを表す行の見出し（describeEntity が付けるもの） */
const LENGTH_LABELS = new Set(['長さ', '長径', '半径', '円弧の長さ', '寸法線の長さ']);

/**
 * 図形の属性を、画面に並べる行の形で返す。
 * 長さや半径は、その図形の縮尺（寸法は寸法そのもののレイヤグループ）を掛けた実寸で出す。
 * swatch は色番号から見本の style（--ink と --paper）を返す（いまの背景に合わせた色）。
 */
export function describeEntity(
  scene: Scene,
  info: LoadedInfo,
  i: number,
  swatch: (color: number) => string,
): EntityDescription {
  const e = scene.entities;
  const kind = e.kind[i];
  const layer = e.layer[i];
  const g = layer >> 4;
  const l = layer & 15;
  const group = info.groups[g];
  const scale = scene.scales[e.group[i]] || 1;
  const rows: EntityRow[] = [];

  // レイヤ
  const gName = group?.name?.trim() || `グループ ${hex1(g)}`;
  const lInfo = group?.layers[l];
  const lName = lInfo?.name?.trim() || `レイヤ ${hex1(l)}`;
  if (info.layerMode === 'flat') {
    // 平らな形式（DXF）はレイヤの名前だけ。グループと番号は仮のものなので出さない
    const off = lInfo && lInfo.state === 0 ? '<span class="lflag">元の図面で非表示</span>' : '';
    rows.push({ label: 'レイヤ', html: `${escapeHtml(lInfo?.name ?? '')}${off}` });
  } else {
    const jw = lInfo && lInfo.state === 0 ? `<span class="lflag">Jw で${layerStateName(0)}</span>` : '';
    rows.push({
      label: 'レイヤ',
      html: `<span class="lno">${hex1(g)}</span>${escapeHtml(gName)}`
        + `<span class="sep">›</span><span class="lno">${hex1(l)}</span>${escapeHtml(lName)}${jw}`,
    });
  }

  // 線色と線種
  const color = e.color[i];
  const groupIndex = scene.colorGroup[color];
  const colorName = scene.groups[groupIndex]?.label ?? `線色${e.pen[i]}`;
  const rgb = entRgb(e, i);
  const custom = rgb >= 0
    ? ` <span class="sub">(${rgb & 255}, ${(rgb >> 8) & 255}, ${(rgb >> 16) & 255})</span>`
    : '';
  let penHtml = `<span class="dot" style="${swatch(color)}"></span>${escapeHtml(colorName)}${custom}`;
  if (HAS_LINE_TYPE.has(kind)) {
    const style = e.style[i];
    const typeName = info.lineTypeNames ? (info.lineTypeNames[style] ?? '実線') : lineTypeName(style, info.sxfLineTypeNames);
    penHtml += `<span class="sep">／</span>${escapeHtml(typeName)}`;
  }
  rows.push({ label: kind === KIND.text || kind === KIND.dimText ? '文字色' : '線色', html: penHtml });

  // 寸法
  const real = (v: number): string => formatLength(v * scale);
  const scaleNote = `<span class="sub">1/${formatScale(scale)}</span>`;
  const size = e.size[i];
  switch (kind) {
    case KIND.line:
    case KIND.polyline:
    case KIND.spline:
      rows.push({ label: '長さ', html: `${real(size)} ${scaleNote}` });
      break;
    case KIND.arc:
    case KIND.circle:
      if (isEllipse(e, i)) {
        rows.push({ label: '長径', html: `${real(size * 2)}<span class="sep">／</span>短径 ${real(entSize2(e, i) * 2)} ${scaleNote}` });
      } else if (kind === KIND.circle) {
        rows.push({ label: '半径', html: `${real(size)}<span class="sep">／</span>直径 ${real(size * 2)} ${scaleNote}` });
      } else {
        rows.push({ label: '半径', html: `${real(size)} ${scaleNote}` });
      }
      if (kind === KIND.arc) rows.push({ label: '円弧の長さ', html: real(entLength(e, i)) });
      break;
    case KIND.solid:
      if (size > 0) rows.push({ label: '半径', html: `${real(size)} ${scaleNote}` });
      break;
    case KIND.text: {
      const t = scene.texts[entText(e, i)];
      if (t) rows.push({ label: '文字', html: escapeHtml(plainText(t.text)) });
      // 図面上の大きさは、JWW では用紙の mm、DXF では図面の単位
      const unit = info.units ? info.units.name : 'mm';
      rows.push({ label: '文字の高さ', html: `${size.toFixed(2)} ${escapeHtml(unit)} <span class="sub">図面上</span>` });
      break;
    }
    case KIND.dim:
    case KIND.dimText: {
      const t = scene.texts[entText(e, i)];
      if (t) rows.push({ label: '寸法値', html: escapeHtml(plainText(t.text)) });
      rows.push({ label: '寸法線の長さ', html: `${real(size)} ${scaleNote}` });
      break;
    }
    case KIND.dimAux: {
      const t = scene.texts[entText(e, i)];
      if (t) rows.push({ label: '寸法値', html: escapeHtml(plainText(t.text)) });
      rows.push({ label: '長さ', html: `${real(size)} ${scaleNote}` });
      break;
    }
    default:
      break;
  }

  // 作業4：縮尺か座標を確かめられない図形の長さは、値を出さない
  if (!lengthSure(scene, i)) {
    for (const r of rows) if (LENGTH_LABELS.has(r.label)) r.html = '確かめられません <span class="sub">図面がこわれているため</span>';
  }

  // 部品
  const block = entBlock(e, i);
  if (block >= 0) rows.push({ label: '部品', html: escapeHtml(scene.blockNames[block] ?? '') });

  return { kind: kindLabel(scene, i), layer, rows };
}
