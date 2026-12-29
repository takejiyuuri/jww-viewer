import type { View } from './renderer.ts';
import type { MeasureMode, MeasurePoint } from '../measure/measure.ts';
import { circlePoints, samePoint, type Axis, type SnapResult } from '../measure/snap.ts';
import {
  formatAngle, formatArea, formatLength, formatVolume, measureAngles, measureArea, measureLengths, polygonCenter, snapLabel,
} from '../measure/measure.ts';
import { RECORD_COLOR, recordInk, type MeasureInk } from '../measure/colors.ts';
import type { Background } from './theme.ts';
import { drawOrdinates, type OrdinateLayer } from '../ruishin/draw.ts';

/**
 * 背景の明暗によって見え方が変わる補助線の色。
 * 白背景に白い点線を引いても見えないので、背景ごとに用意する。
 */
const INK: Record<Background, { guide: string; frame: string; halo: string; mark: string }> = {
  dark: {
    guide: 'rgba(255,255,255,0.35)',
    frame: 'rgba(255,255,255,0.5)',
    halo: 'rgba(0,0,0,0.55)',
    mark: 'rgba(255,255,255,0.72)',
  },
  light: {
    guide: 'rgba(0,0,0,0.32)',
    frame: 'rgba(0,0,0,0.42)',
    halo: 'rgba(255,255,255,0.8)',
    mark: 'rgba(0,0,0,0.72)',
  },
};

export interface MagnifierBox {
  /** CSS ピクセル、左上原点 */
  x: number;
  y: number;
  size: number;
}

/** 属性を見ている図形の形。目立たせて描く */
export interface Highlight {
  /** 線分 [x1,y1,x2,y2, ...]（図面座標） */
  lines: Float32Array;
  /** 塗り三角形 [x1,y1,x2,y2,x3,y3, ...] */
  tris: Float32Array;
  /** 文字の四隅（寸法線なら寸法値の文字） */
  box: number[] | null;
  /** 点だけの図形の位置 */
  point: [number, number] | null;
}

export interface OverlayState {
  /** 「全体」を押す前に見えていた範囲（図面座標）。全体を見ているあいだ囲って見せる。無ければ null */
  backRect: { minX: number; minY: number; maxX: number; maxY: number } | null;
  /**
   * バーやパネルに隠れずに見えている範囲（CSS ピクセル）。「前の範囲」の囲いはこの中に掛かるときだけ描く。
   * 札は labelLeft〜labelRight（左右の安全領域を除いた所）の中に出す
   */
  backArea: { top: number; bottom: number; left: number; right: number; labelLeft: number; labelRight: number } | null;
  points: MeasurePoint[];
  /** 属性を見ている図形 */
  highlight: Highlight | null;
  /** レイヤ選択モードで選んだ図形（黄色で描く）。選んでいないか、見えていなければ null */
  layerPick: Highlight | null;
  /** 水平・垂直に拘束しているときの基準点と向き */
  constraint: { x: number; y: number; axis: Axis } | null;
  /** つまんで動かしている点の番号 */
  activeIndex: number | null;
  /** 長押し中のスナップ候補 */
  preview: SnapResult | null;
  /** 長押し中の指の位置（CSS ピクセル） */
  cursor: { x: number; y: number } | null;
  magnifier: MagnifierBox | null;
  /** 拡大鏡が映している図面座標と倍率（指の位置が中心） */
  magnifierView: { x: number; y: number; zoom: number; dpr: number } | null;
  /** 計測に使う縮尺分母 */
  scale: number;
  /** 利用者が縮尺を選んでいて、すべての区間をその縮尺で測る */
  fixedScale: boolean;
  /** 距離・面積・体積のどれを測っているか */
  mode: MeasureMode;
  /** 体積で面積に掛ける高さ（実寸 mm） */
  height: number;
  /** 計測の印・線・数字の色 */
  ink: MeasureInk;
  /** 記録した計測の札の位置（CSS ピクセル）と番号。focused は押して見せている記録の札 */
  badges: RecordBadge[];
  /** 札を押して見せている記録。いま測っているものと同じ描き方で、記録の色で描く。無ければ null */
  focus: MeasureShape | null;
  /** 累進寸法。直していなければ null */
  ordinate: OrdinateLayer | null;
}

/** 計測の形と、辺の長さ・面積を出すのに要るもの */
export interface MeasureShape {
  points: MeasurePoint[];
  mode: MeasureMode;
  scale: number;
  fixedScale: boolean;
  height: number;
}

/** 記録した計測の札 */
export interface RecordBadge {
  /** CSS ピクセル、左上原点 */
  x: number;
  y: number;
  label: string;
  focused: boolean;
  /** 受け取った記録（四角の札。自分の記録は丸） */
  got?: boolean;
}

/** 属性で見ている図形を目立たせる色 */
const ACCENT = '#35d07f';

/**
 * レイヤ選択モードで選んだ図形の黄色と、その縁取り。
 * 黒い背景では黄色そのものが、白い背景では黒い縁取りが目立つ。計測の色の「黄」や図面の黄色い線とは、太さと縁取りで見分ける
 */
const PICK = '#facc15';
const PICK_EDGE = 'rgba(0, 0, 0, 0.9)';

/**
 * 「前の範囲」を囲う色。Jw_cad の標準の線色（水色・白・緑・黄・ピンク・青・赤）にない橙にして、図面の線と見分ける
 */
const BACK = '#ff9f0a';
const BACK_INK: MeasureInk = {
  stroke: BACK,
  line: BACK,
  guide: BACK,
  fill: 'rgba(255, 159, 10, 0.08)',
  text: BACK,
  label: 'rgba(11,12,16,0.88)',
  dot: 'rgba(11,12,16,0.65)',
};

/**
 * 札の種類。note＝図面の上の控えめな名前（吸着先・「前の範囲」）、value＝辺や頂点ごとの値、
 * main＝いちばん見たい値（面積・体積、最後の角度、白い背景では 1 区間だけの距離も）
 */
type PillKind = 'note' | 'value' | 'main';

/** 札の字と大きさ（CSS ピクセル）。白い背景は屋外で使うことが多いので、値を大きく太くする */
const PILL: Record<Background, Record<PillKind, { px: number; weight: number; pad: number; h: number }>> = {
  dark: {
    note: { px: 12, weight: 400, pad: 12, h: 20 },
    value: { px: 12, weight: 400, pad: 12, h: 20 },
    main: { px: 14, weight: 600, pad: 18, h: 26 },
  },
  light: {
    note: { px: 12, weight: 400, pad: 12, h: 20 },
    value: { px: 14, weight: 600, pad: 14, h: 24 },
    main: { px: 17, weight: 700, pad: 20, h: 32 },
  },
};

export class Overlay {
  private ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private dpr = 1;
  /** 直前のコマで何も描かなかったか（空のあいだこの層を隠しておくため。切り替えは変わったときだけ） */
  private wasEmpty = true;
  /** いまの背景。補助線の色を決めるのに使う */
  background: Background = 'dark';
  /**
   * 拡大鏡の中に文字を描く。文字は別のキャンバスで描いているので、描き方は外から渡してもらう。
   * x, y, w, h は拡大鏡の範囲（デバイスピクセル）
   */
  /** 拡大鏡の中に出した吸着先の名前の位置（キャンバスの画素。検査で重なりを確かめるのに使う。出していなければ null） */
  magnifierLabelBox: { x: number; y: number; w: number; h: number; text: string; inside: boolean } | null = null;
  drawMagnifierText: ((ctx: CanvasRenderingContext2D, view: View, x: number, y: number, w: number, h: number) => void) | null = null;

  readonly canvas: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('2D コンテキストを取得できません');
    this.ctx = ctx;
  }

  resize(cssW: number, cssH: number, dpr: number): void {
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    this.dpr = dpr;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.w = w;
    this.h = h;
  }

  private toScreen(view: View, x: number, y: number): [number, number] {
    return [
      (x - view.cx) * view.zoom + this.w / 2,
      this.h / 2 - (y - view.cy) * view.zoom,
    ];
  }

  render(view: View, s: OverlayState): void {
    const ctx = this.ctx;
    const k = this.dpr;
    // 何も描かないあいだは、この層ごと隠す。GPU で描く 2D キャンバス（Chrome で確認）では、
    // 描いていた状態から空になったあと、中身の変わらないコマで消したはずの前の絵（「前の範囲」の囲いなど）が
    // 1 コマおきに画面に出ることがある。隠しておけば出ない。切り替えは空かどうかが変わったときだけ
    const empty = !s.backRect && !s.highlight && !s.layerPick && !s.constraint && s.points.length === 0 && !s.preview && !s.magnifier
      && s.badges.length === 0 && !s.focus && !(s.ordinate && s.ordinate.chains.length);
    if (empty !== this.wasEmpty) {
      this.canvas.style.visibility = empty ? 'hidden' : '';
      this.wasEmpty = empty;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    this.magnifierLabelBox = null;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const pts = s.points.map((p) => this.toScreen(view, p.x, p.y));

    // 拡大鏡が出ている間は、その中に測線やラベルを描き込まない。
    // 拡大して見たいのは図面そのものなので、上に重ねると邪魔になる。
    const mag = s.magnifier;
    if (mag) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, this.w, this.h);
      ctx.rect(mag.x * k, mag.y * k, mag.size * k, mag.size * k);
      ctx.clip('evenodd');
    }

    // 「前の範囲」。図面の上の目印なので、属性のハイライトや計測より下に描く
    if (s.backRect && s.backArea) this.drawBackRect(view, s.backRect, s.backArea, k);

    // 属性を見ている図形。測線より下に描いて、計測の表示を隠さないようにする
    if (s.highlight) {
      this.drawHighlight(s.highlight, (x, y) => this.toScreen(view, x, y), k);
    }

    // レイヤ選択モードで選んだ図形。図面の上の目印なので、累進の数字・計測・記録の札より下に描く
    if (s.layerPick) this.drawLayerPick(s.layerPick, (x, y) => this.toScreen(view, x, y), k);

    // 累進寸法。図面の一部として、計測や記録の札より下に描く
    if (s.ordinate && s.ordinate.chains.length) {
      drawOrdinates(ctx, (x, y) => this.toScreen(view, x, y), view.zoom, k, this.background, s.ordinate);
    }

    // 札を押して見せている記録。いま測っているものより下に描き、記録の色で見分ける
    if (s.focus) this.drawMeasure(view, s.focus, null, k, recordInk(this.background), -1);
    // 記録の札。線は引かず、番号だけを図面の上に浮かべる
    for (const b of s.badges) this.badge(b.x * k, b.y * k, b.label, k, b.focused, b.got);

    const ink = s.ink;

    // 直交拘束の基準線。この線の上だけを動くことを示す
    if (s.constraint) {
      const [cx, cy] = this.toScreen(view, s.constraint.x, s.constraint.y);
      ctx.strokeStyle = ink.guide;
      ctx.lineWidth = 1 * k;
      ctx.setLineDash([9 * k, 7 * k]);
      ctx.beginPath();
      if (s.constraint.axis === 'horizontal') {
        ctx.moveTo(0, cy);
        ctx.lineTo(this.w, cy);
      } else {
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx, this.h);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    this.drawMeasure(view, s, pts, k, ink, s.activeIndex);

    // 長押し中のプレビュー
    if (s.preview) {
      const [px, py] = this.toScreen(view, s.preview.x, s.preview.y);
      ctx.strokeStyle = INK[this.background].guide;
      ctx.lineWidth = 1 * k;
      ctx.setLineDash([5 * k, 5 * k]);
      ctx.beginPath();
      ctx.moveTo(0, py);
      ctx.lineTo(this.w, py);
      ctx.moveTo(px, 0);
      ctx.lineTo(px, this.h);
      ctx.stroke();
      ctx.setLineDash([]);

      // 円の 9 点の印（D-160）。吸着先の印より下に描く
      if (s.preview.circle) this.drawCirclePoints(s.preview, (wx, wy) => this.toScreen(view, wx, wy), k, ink);

      this.marker(px, py, k, true, ink);
      if (s.preview.kind !== 'free') {
        this.pill(px, py - 26 * k, snapLabel(s.preview), k, null);
      }
    }

    if (mag) ctx.restore();

    // ルーペ
    if (s.magnifier) {
      const m = s.magnifier;
      const x = m.x * k;
      const y = m.y * k;
      const size = m.size * k;
      const view2 = s.magnifierView;

      // 拡大鏡の中の図形は WebGL が描き直しているので、文字もここで拡大して重ねる
      if (view2 && this.drawMagnifierText) {
        ctx.save();
        this.roundRect(x, y, size, size, 14 * k);
        ctx.clip();
        this.drawMagnifierText(ctx, { cx: view2.x, cy: view2.y, zoom: view2.zoom }, x, y, size, size);
        ctx.restore();
      }

      // 累進寸法を表示しているときは、拡大鏡の中にも累進の数字・矢印・起点の丸を描く
      // （元の寸法の数字は隠しているので、描かないと拡大鏡の中から寸法の数字が消えてしまう）
      if (view2 && s.ordinate && s.ordinate.chains.length) {
        const mx = x + size / 2;
        const my = y + size / 2;
        ctx.save();
        this.roundRect(x, y, size, size, 14 * k);
        ctx.clip();
        drawOrdinates(ctx, (wx, wy) => [
          mx + ((wx - view2.x) * view2.zoom * k) / view2.dpr,
          my - ((wy - view2.y) * view2.zoom * k) / view2.dpr,
        ], view2.zoom, k, this.background, s.ordinate);
        ctx.restore();
      }

      ctx.strokeStyle = INK[this.background].frame;
      ctx.lineWidth = 2 * k;
      this.roundRect(x, y, size, size, 14 * k);
      ctx.stroke();

      const cx = x + size / 2;
      const cy = y + size / 2;

      // 拡大鏡の中にも、拾おうとしている図形を同じように目立たせる
      if (s.highlight && view2) {
        ctx.save();
        this.roundRect(x, y, size, size, 14 * k);
        ctx.clip();
        this.drawHighlight(s.highlight, (wx, wy) => [
          cx + ((wx - view2.x) * view2.zoom * k) / view2.dpr,
          cy - ((wy - view2.y) * view2.zoom * k) / view2.dpr,
        ], k);
        ctx.restore();
      }
      // レイヤ選択の長押しでは、指の下の線（離すと選ぶ線）を拡大鏡の中でも黄色で示す
      if (s.layerPick && view2) {
        ctx.save();
        this.roundRect(x, y, size, size, 14 * k);
        ctx.clip();
        this.drawLayerPick(s.layerPick, (wx, wy) => [
          cx + ((wx - view2.x) * view2.zoom * k) / view2.dpr,
          cy - ((wy - view2.y) * view2.zoom * k) / view2.dpr,
        ], k);
        ctx.restore();
      }

      // 円の 9 点の印は、拡大鏡の中にも拡大鏡の倍率で正しい位置に描く（枠の外は切る）
      const mv0 = s.magnifierView;
      if (mv0 && s.preview?.circle) {
        ctx.save();
        this.roundRect(x, y, size, size, 14 * k);
        ctx.clip();
        this.drawCirclePoints(s.preview, (wx, wy) => [
          cx + ((wx - mv0.x) * mv0.zoom * k) / mv0.dpr,
          cy - ((wy - mv0.y) * mv0.zoom * k) / mv0.dpr,
        ], k, ink);
        ctx.restore();
      }

      // 中心は指が触れている場所。吸着先の印より控えめに、けれど見える程度に
      ctx.strokeStyle = INK[this.background].halo;
      ctx.lineWidth = 3.2 * k;
      const center = () => {
        ctx.beginPath();
        ctx.moveTo(cx - 10 * k, cy);
        ctx.lineTo(cx + 10 * k, cy);
        ctx.moveTo(cx, cy - 10 * k);
        ctx.lineTo(cx, cy + 10 * k);
        ctx.stroke();
      };
      center();
      ctx.strokeStyle = INK[this.background].mark;
      ctx.lineWidth = 1.2 * k;
      center();

      // 吸着先は拡大鏡の中の該当する場所に描く。
      // 中心を吸着先に合わせてしまうと、吸着先が変わるたび景色ごと飛んで見づらい。
      const mv = s.magnifierView;
      if (mv && s.preview) {
        const sx = cx + ((s.preview.x - mv.x) * mv.zoom * k) / mv.dpr;
        const sy = cy - ((s.preview.y - mv.y) * mv.zoom * k) / mv.dpr;
        const inside =
          sx > x + 6 * k && sx < x + size - 6 * k && sy > y + 6 * k && sy < y + size - 6 * k;
        if (inside) {
          const cross = (): void => {
            ctx.beginPath();
            ctx.moveTo(sx - 13 * k, sy);
            ctx.lineTo(sx + 13 * k, sy);
            ctx.moveTo(sx, sy - 13 * k);
            ctx.lineTo(sx, sy + 13 * k);
            ctx.stroke();
          };
          // 縁取りは印と反対の明るさにする（白黒の黒でも埋もれないように）
          ctx.strokeStyle = ink.label;
          ctx.lineWidth = 4.5 * k;
          cross();
          ctx.strokeStyle = ink.stroke;
          ctx.lineWidth = 1.6 * k;
          cross();
          ctx.beginPath();
          ctx.arc(sx, sy, 5.5 * k, 0, Math.PI * 2);
          ctx.stroke();
        }
        // 吸着先の名前を拡大鏡の枠の中にも出す（I-065、D-162）。吸着点の上の名前は指に隠れるので、
        // 指から離れた拡大鏡の中で読めるようにする。吸着先の印・拡大鏡の中心とは重ねない
        if (s.preview.kind !== 'free') this.magnifierLabel(snapLabel(s.preview), x, y, size, inside ? sy : null, k);
      }
    }
  }

  /**
   * 拡大鏡の中の吸着先の名前。ふだんは枠の中の下側。吸着先の印が下側にあるときは上側に出す。
   * 拡大鏡が小さくて枠の中に入れると中心（指の位置）を隠すときは、枠のすぐ外（下、入らなければ上）に出す
   */
  private magnifierLabel(text: string, x: number, y: number, size: number, markY: number | null, k: number): void {
    const { h } = this.pillSize(text, k, 'note');
    const pad = 6 * k;
    /** 中心の十字（±10px）とその縁取りを避ける幅 */
    const centerHalf = 13 * k;
    /** 吸着先の印（±13px の十字）とその縁取りを避ける幅 */
    const markHalf = 16 * k;
    const bottomY = y + size - pad - h / 2;
    const topY = y + pad + h / 2;
    const clearsCenter = (ly: number): boolean => Math.abs(ly - (y + size / 2)) >= h / 2 + centerHalf;
    const clearsMark = (ly: number): boolean => markY === null || Math.abs(ly - markY) >= h / 2 + markHalf;
    let ly: number | null = null;
    for (const cand of [bottomY, topY]) {
      if (clearsCenter(cand) && clearsMark(cand)) {
        ly = cand;
        break;
      }
    }
    if (ly === null) {
      // 枠の外：下に入らなければ上
      const below = y + size + pad + h / 2;
      ly = below + h / 2 <= this.h ? below : Math.max(h / 2, y - pad - h / 2);
    }
    // 地の色は今の名前（吸着点の上）と同じ濃い半透明。暗い背景でも見分けられるよう、拡大鏡の枠と同じ色で縁取る
    this.pill(x + size / 2, ly, text, k, null);
    const { w } = this.pillSize(text, k, 'note');
    this.magnifierLabelBox = { x: x + size / 2 - w / 2, y: ly - h / 2, w, h, text, inside: ly > y && ly < y + size };
    const ctx = this.ctx;
    ctx.strokeStyle = INK[this.background].frame;
    ctx.lineWidth = 1 * k;
    this.roundRect(x + size / 2 - w / 2, ly - h / 2, w, h, h / 2);
    ctx.stroke();
  }

  /**
   * 計測の線・印・辺の長さ・面積の値を描く。いま測っているものと、札を押して見せている記録に使う。
   * pts は点の画面座標（null なら求める）。active は大きく描く点の番号（null なら最後の点、-1 ならどれも大きくしない）
   */
  private drawMeasure(
    view: View, s: MeasureShape, pts: Array<[number, number]> | null, k: number, ink: MeasureInk, active: number | null,
  ): void {
    const ctx = this.ctx;
    pts ??= s.points.map((p) => this.toScreen(view, p.x, p.y));
    // 面積・体積では、3 点以上で最後の点から最初の点へ戻して囲む
    const closed = (s.mode === 'area' || s.mode === 'volume') && pts.length >= 3;

    // 囲んだ範囲を薄く塗る
    if (closed) {
      ctx.fillStyle = ink.fill;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fill();
    }

    // 測線。囲むときの最後の点から最初の点へ戻る辺は点線にして、置いた辺と見分ける
    if (pts.length >= 2) {
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      this.strokeLine(ink, k);
      if (closed) {
        ctx.setLineDash([7 * k, 6 * k]);
        ctx.beginPath();
        ctx.moveTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
        ctx.lineTo(pts[0][0], pts[0][1]);
        this.strokeLine(ink, k);
        ctx.setLineDash([]);
      }
    }

    // 角度は、頂点ごとに 2 辺のあいだへ弧を描き、角度の札を添える（辺の長さは出さず、角度を読みやすくする）
    if (s.mode === 'angle' && pts.length >= 3) this.drawAngles(s.points, pts, k, ink);

    // 辺の長さ。下の計測結果と同じ縮尺で実寸に直す
    // （距離は区間ごとに両端が乗っている図の縮尺、面積・体積は囲んだ範囲全体で一つの縮尺）
    if (pts.length >= 2 && s.mode !== 'angle') {
      const n = pts.length;
      const edges = s.mode === 'length'
        ? measureLengths(s.points, s.scale, s.fixedScale).segments
        : measureArea(s.points, s.scale, s.fixedScale).edges;
      for (let i = 0; i < edges.length; i++) {
        // 同じ所に重ねた点のあいだ（長さ 0）は、印の上に「0.0 mm」が重なるだけなので出さない
        if (!(edges[i] > 1e-6)) continue;
        const a = pts[i];
        const b = pts[(i + 1) % n];
        const text = formatLength(edges[i]);
        let mx = (a[0] + b[0]) / 2;
        let my = (a[1] + b[1]) / 2;
        // 白い背景では、1 区間だけの距離を大きく出す。両端の印に重なって読めなくなる短い線では、線の下（縦の線は右）へ逃がす
        const main = edges.length === 1 && this.background === 'light';
        if (main) {
          const { w, h } = this.pillSize(text, k, 'main');
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
          let nx = -(b[1] - a[1]) / len;
          let ny = (b[0] - a[0]) / len;
          if (ny < -1e-6 || (Math.abs(ny) <= 1e-6 && nx < 0)) [nx, ny] = [-nx, -ny];
          // 札が線に沿って占める長さ（片側）。印の外側（ふちまで約 11px）が札に入るか
          const along = Math.min(Math.abs(ny) > 1e-6 ? w / 2 / Math.abs(ny) : Infinity, Math.abs(nx) > 1e-6 ? h / 2 / Math.abs(nx) : Infinity);
          if (len / 2 - 11 * k < along) {
            const off = (Math.abs(nx) * w + Math.abs(ny) * h) / 2 + 14 * k;
            mx += nx * off;
            my += ny * off;
          }
        }
        this.pill(mx, my, text, k, ink, main ? 'main' : 'value');
      }
    }

    // 確定した点。動かしている点は大きく描く
    for (let i = 0; i < pts.length; i++) {
      const strong = i === active || (active === null && i === pts.length - 1);
      this.marker(pts[i][0], pts[i][1], k, strong, ink);
    }

    // 面積・体積の値は、囲んだ範囲の真ん中に大きめに出す（辺の長さより手前に）
    if (closed) {
      const m = measureArea(s.points, s.scale, s.fixedScale);
      const c = polygonCenter(s.points);
      const [cx, cy] = this.toScreen(view, c.x, c.y);
      const text = s.mode === 'volume' ? formatVolume(m.area * s.height) : formatArea(m.area);
      this.pill(cx, cy, text, k, ink, 'main');
    }
  }

  /** 作ってある道筋を計測の線として引く。濃いふちのある色（白い背景）では、先に太いふちを引いてから重ねる */
  private strokeLine(ink: MeasureInk, k: number): void {
    const ctx = this.ctx;
    if (ink.edge) {
      ctx.strokeStyle = ink.edge;
      ctx.lineWidth = 7 * k;
      ctx.stroke();
    }
    ctx.strokeStyle = ink.line;
    ctx.lineWidth = (ink.edge ? 3 : 2) * k;
    ctx.stroke();
  }

  /**
   * 「全体」を押す前に見えていた範囲を、縁取りした実線の四角で囲い、「前の範囲」の札を添える。
   * 寄せていた範囲がとても小さくても見えるよう、画面では最低限の大きさにする
   */
  private drawBackRect(
    view: View,
    r: { minX: number; minY: number; maxX: number; maxY: number },
    area: { top: number; bottom: number; left: number; right: number; labelLeft: number; labelRight: number },
    k: number,
  ): void {
    const ctx = this.ctx;
    let [x0, y0] = this.toScreen(view, r.minX, r.maxY);
    let [x1, y1] = this.toScreen(view, r.maxX, r.minY);
    // 見えている範囲（デバイスピクセル）
    const top = area.top * k;
    const bottom = area.bottom * k;
    const left = area.left * k;
    const right = area.right * k;
    // 前の範囲が見えている所に掛からない（画面の外）か、見えている所をすっぽり覆う（全体より引いて見ていた）ときは、
    // 囲っても枠が見えず色が付くだけなので描かない（ボタンの「前の範囲」で戻れることは変わらない）
    if (x1 < left || x0 > right || y1 < top || y0 > bottom) return;
    if (x0 <= left && x1 >= right && y0 <= top && y1 >= bottom) return;
    const min = 16 * k;
    if (x1 - x0 < min) {
      const c = (x0 + x1) / 2;
      x0 = c - min / 2;
      x1 = c + min / 2;
    }
    if (y1 - y0 < min) {
      const c = (y0 + y1) / 2;
      y0 = c - min / 2;
      y1 = c + min / 2;
    }
    // ほかの計測の表示と同じく、道筋を作ってから塗る・引く。線は実線で、図面の線の上でも見えるよう縁取りする
    ctx.beginPath();
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.fillStyle = BACK_INK.fill;
    ctx.fill();
    ctx.setLineDash([]);
    ctx.strokeStyle = INK[this.background].halo;
    ctx.lineWidth = 3.75 * k;
    ctx.stroke();
    ctx.strokeStyle = BACK;
    ctx.lineWidth = 1.75 * k;
    ctx.stroke();

    // 札は四角の左上の外（上）に置く。上のバーに隠れるなら四角の下の外へ、そこもパネルに隠れるなら四角の内側へ。
    // 見えている範囲の左右からははみ出さない
    const text = '前の範囲';
    ctx.font = `${12 * k}px -apple-system, "Hiragino Sans", system-ui, sans-serif`;
    const pw = ctx.measureText(text).width + 12 * k;
    const ph = 20 * k;
    const gap = 4 * k;
    const minX = area.labelLeft * k + pw / 2 + 6 * k;
    const maxX = area.labelRight * k - pw / 2 - 6 * k;
    const lx = Math.max(minX, Math.min(maxX, Math.max(x0, area.labelLeft * k) + pw / 2));
    let ly: number;
    if (y0 - gap - ph >= top + gap) ly = y0 - gap - ph / 2;
    else if (y1 + gap + ph <= bottom - gap) ly = y1 + gap + ph / 2;
    else ly = Math.max(y0, top) + gap + ph / 2;
    this.pill(lx, ly, text, k, BACK_INK);
  }

  /** 図形を目立たせる。線は背景色の縁を付けた太線、塗りは薄く、文字は枠で囲む */
  private drawHighlight(h: Highlight, map: (x: number, y: number) => [number, number], k: number): void {
    const ctx = this.ctx;
    const halo = INK[this.background].halo;

    if (h.tris.length) {
      ctx.fillStyle = 'rgba(53, 208, 127, 0.3)';
      ctx.beginPath();
      for (let i = 0; i + 5 < h.tris.length; i += 6) {
        const [ax, ay] = map(h.tris[i], h.tris[i + 1]);
        const [bx, by] = map(h.tris[i + 2], h.tris[i + 3]);
        const [cx, cy] = map(h.tris[i + 4], h.tris[i + 5]);
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.lineTo(cx, cy);
        ctx.closePath();
      }
      ctx.fill();
    }

    if (h.lines.length) {
      ctx.beginPath();
      for (let i = 0; i + 3 < h.lines.length; i += 4) {
        const [ax, ay] = map(h.lines[i], h.lines[i + 1]);
        const [bx, by] = map(h.lines[i + 2], h.lines[i + 3]);
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
      }
      ctx.strokeStyle = halo;
      ctx.lineWidth = 6.5 * k;
      ctx.stroke();
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 3 * k;
      ctx.stroke();
    }

    if (h.box) {
      const b = h.box;
      ctx.beginPath();
      for (let i = 0; i < 4; i++) {
        const [px, py] = map(b[i * 2], b[i * 2 + 1]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(53, 208, 127, 0.16)';
      ctx.fill();
      ctx.strokeStyle = halo;
      ctx.lineWidth = 5 * k;
      ctx.stroke();
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 2 * k;
      ctx.stroke();
    }

    if (h.point) {
      const [px, py] = map(h.point[0], h.point[1]);
      ctx.beginPath();
      ctx.arc(px, py, 9 * k, 0, Math.PI * 2);
      ctx.strokeStyle = halo;
      ctx.lineWidth = 5 * k;
      ctx.stroke();
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 2.5 * k;
      ctx.stroke();
    }
  }

  /**
   * レイヤ選択モードで選んだ図形を黄色で描く。線は黒い縁取りを付けた太い黄色、塗りは暗く沈めてから黄色を重ね、
   * 文字は枠で囲み、点は丸で囲む（属性の緑より太く、どちらの背景でも縁取りか黄色のどちらかがはっきり見える）
   */
  private drawLayerPick(h: Highlight, map: (x: number, y: number) => [number, number], k: number): void {
    const ctx = this.ctx;

    if (h.tris.length) {
      ctx.beginPath();
      for (let i = 0; i + 5 < h.tris.length; i += 6) {
        const [ax, ay] = map(h.tris[i], h.tris[i + 1]);
        const [bx, by] = map(h.tris[i + 2], h.tris[i + 3]);
        const [cx, cy] = map(h.tris[i + 4], h.tris[i + 5]);
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.lineTo(cx, cy);
        ctx.closePath();
      }
      ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
      ctx.fill();
      ctx.fillStyle = 'rgba(250, 204, 21, 0.55)';
      ctx.fill();
    }

    if (h.lines.length) {
      ctx.beginPath();
      for (let i = 0; i + 3 < h.lines.length; i += 4) {
        const [ax, ay] = map(h.lines[i], h.lines[i + 1]);
        const [bx, by] = map(h.lines[i + 2], h.lines[i + 3]);
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
      }
      ctx.strokeStyle = PICK_EDGE;
      ctx.lineWidth = 8 * k;
      ctx.stroke();
      ctx.strokeStyle = PICK;
      ctx.lineWidth = 4 * k;
      ctx.stroke();
    }

    if (h.box) {
      const b = h.box;
      ctx.beginPath();
      for (let i = 0; i < 4; i++) {
        const [px, py] = map(b[i * 2], b[i * 2 + 1]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(250, 204, 21, 0.22)';
      ctx.fill();
      ctx.strokeStyle = PICK_EDGE;
      ctx.lineWidth = 7 * k;
      ctx.stroke();
      ctx.strokeStyle = PICK;
      ctx.lineWidth = 3 * k;
      ctx.stroke();
    }

    if (h.point) {
      const [px, py] = map(h.point[0], h.point[1]);
      ctx.beginPath();
      ctx.arc(px, py, 10 * k, 0, Math.PI * 2);
      ctx.strokeStyle = PICK_EDGE;
      ctx.lineWidth = 7 * k;
      ctx.stroke();
      ctx.strokeStyle = PICK;
      ctx.lineWidth = 3.5 * k;
      ctx.stroke();
    }
  }

  /**
   * 円の 9 点の印（D-160）。ふだんは小さな白抜きの丸（中心は小さな十字を添える）、吸着中の点は計測の色で塗って大きく。
   * 点の位置は吸着と同じ circlePoints の値を使う（印と吸着先を食い違わせない）
   */
  private drawCirclePoints(
    p: SnapResult, toScreen: (x: number, y: number) => [number, number], k: number, ink: MeasureInk,
  ): void {
    const c = p.circle;
    if (!c) return;
    const ctx = this.ctx;
    const pts = circlePoints(c.cx, c.cy, c.r);
    // 吸着中の点：吸着先と同じ位置の点（円周点・中心のほか、同じ位置の交点・端点で選ばれたときも）
    const active = p.kind === 'free' ? -1 : pts.findIndex(([x, y]) => samePoint(x, y, p.x, p.y));
    const halo = INK[this.background].halo;
    for (let j = 0; j < pts.length; j++) {
      if (j === active) continue;
      const [sx, sy] = toScreen(pts[j][0], pts[j][1]);
      const r = 3.6 * k;
      const ring = (): void => {
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        if (j === 0) {
          ctx.moveTo(sx - r * 1.9, sy);
          ctx.lineTo(sx - r, sy);
          ctx.moveTo(sx + r, sy);
          ctx.lineTo(sx + r * 1.9, sy);
          ctx.moveTo(sx, sy - r * 1.9);
          ctx.lineTo(sx, sy - r);
          ctx.moveTo(sx, sy + r);
          ctx.lineTo(sx, sy + r * 1.9);
        }
        ctx.stroke();
      };
      ctx.strokeStyle = halo;
      ctx.lineWidth = 3.4 * k;
      ring();
      ctx.strokeStyle = ink.stroke;
      ctx.lineWidth = 1.4 * k;
      ring();
    }
    if (active >= 0) {
      const [sx, sy] = toScreen(pts[active][0], pts[active][1]);
      ctx.beginPath();
      ctx.arc(sx, sy, 5.6 * k, 0, Math.PI * 2);
      ctx.fillStyle = ink.stroke;
      ctx.fill();
      ctx.strokeStyle = halo;
      ctx.lineWidth = 2 * k;
      ctx.stroke();
    }
  }

  private marker(x: number, y: number, k: number, strong: boolean, ink: MeasureInk): void {
    const ctx = this.ctx;
    const r = (strong ? 8 : 6) * k;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = ink.dot;
    ctx.fill();
    if (ink.edge) {
      ctx.strokeStyle = ink.edge;
      ctx.lineWidth = 6 * k;
      ctx.stroke();
    }
    ctx.strokeStyle = ink.stroke;
    ctx.lineWidth = (strong || ink.edge ? 2.4 : 1.8) * k;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - r * 0.55, y);
    ctx.lineTo(x + r * 0.55, y);
    ctx.moveTo(x, y - r * 0.55);
    ctx.lineTo(x, y + r * 0.55);
    ctx.stroke();
  }

  /**
   * 数字などのラベル。ink が null なら控えめな色（吸着先の種類）。
   * main はいちばん見たい値で、辺の長さより大きく太く、縁も付けて目立たせる
   */
  /**
   * 角度の弧と札。頂点ごとに、狭い側（180° 以下）の 2 辺のあいだへ弧を描き、その真ん中の向きの少し外に角度を出す。
   * 弧の半径は、短い方の辺の長さに合わせて小さくする（隣の頂点の弧と重ならないように）
   */
  private drawAngles(points: MeasurePoint[], pts: Array<[number, number]>, k: number, ink: MeasureInk): void {
    const ctx = this.ctx;
    const angles = measureAngles(points);
    for (let i = 1; i + 1 < pts.length; i++) {
      const deg = angles[i - 1];
      if (deg === null) continue;
      const [vx, vy] = pts[i];
      const la = Math.hypot(pts[i - 1][0] - vx, pts[i - 1][1] - vy);
      const lb = Math.hypot(pts[i + 1][0] - vx, pts[i + 1][1] - vy);
      const r = Math.min(30 * k, 0.45 * Math.min(la, lb));
      if (!(r > 3 * k)) continue;
      // 画面の座標（下向きが正）での 2 辺の向き。狭い側を回るよう、始めと終わりを決める
      const a0 = Math.atan2(pts[i - 1][1] - vy, pts[i - 1][0] - vx);
      const a1 = Math.atan2(pts[i + 1][1] - vy, pts[i + 1][0] - vx);
      let d = a1 - a0;
      while (d <= -Math.PI) d += 2 * Math.PI;
      while (d > Math.PI) d -= 2 * Math.PI;
      ctx.beginPath();
      ctx.arc(vx, vy, r, a0, a0 + d, d < 0);
      if (!ink.edge) {
        ctx.strokeStyle = INK[this.background].halo;
        ctx.lineWidth = 4 * k;
        ctx.stroke();
      }
      this.strokeLine(ink, k);
      // 札は弧の外側へ、札の端が弧から少し離れる所まで出す（札で弧を隠さないように）
      const mid = a0 + d / 2;
      const text = formatAngle(deg);
      const kind: PillKind = i === pts.length - 2 ? 'main' : 'value';
      const { w, h } = this.pillSize(text, k, kind);
      const c = Math.abs(Math.cos(mid)), sn = Math.abs(Math.sin(mid));
      const reach = Math.min(c > 1e-6 ? w / 2 / c : Infinity, sn > 1e-6 ? h / 2 / sn : Infinity);
      const off = r + 6 * k + reach;
      this.pill(vx + Math.cos(mid) * off, vy + Math.sin(mid) * off, text, k, ink, kind);
    }
  }

  /** 札の大きさ（デバイスピクセル）。札の字体もここで決める */
  private pillSize(text: string, k: number, kind: PillKind): { w: number; h: number } {
    const p = PILL[this.background][kind];
    this.ctx.font = `${p.weight === 400 ? '' : `${p.weight} `}${p.px * k}px -apple-system, "Hiragino Sans", system-ui, sans-serif`;
    return { w: this.ctx.measureText(text).width + p.pad * k, h: p.h * k };
  }

  private pill(x: number, y: number, text: string, k: number, ink: MeasureInk | null, kind: PillKind = 'note'): void {
    const ctx = this.ctx;
    const { w, h } = this.pillSize(text, k, kind);
    ctx.fillStyle = ink ? ink.label : 'rgba(0,0,0,0.7)';
    this.roundRect(x - w / 2, y - h / 2, w, h, h / 2);
    ctx.fill();
    if (kind === 'main' && ink) {
      ctx.strokeStyle = ink.stroke;
      ctx.lineWidth = 1.5 * k;
      ctx.stroke();
    }
    ctx.fillStyle = ink ? ink.text : '#c9cfda';
    // 揃え方はこの札の中だけで変える。残すと、あとで同じキャンバスに描く拡大鏡の中の図面の文字がずれる
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y + 0.5 * k);
    ctx.restore();
  }

  /**
   * 記録の札。図面の線や計測の札に紛れないよう、濃い地に記録の色の太めの縁と文字にする。
   * 押して見せている記録の札は、地を記録の色で塗って（文字は濃く）どれを見ているかを示す
   */
  private badge(x: number, y: number, text: string, k: number, focused: boolean, got = false): void {
    const ctx = this.ctx;
    ctx.font = `700 ${14 * k}px -apple-system, "Hiragino Sans", system-ui, sans-serif`;
    const h = 24 * k;
    const w = Math.max(h, ctx.measureText(text).width + (got ? 10 : 14) * k);
    // 自分の記録は丸、受け取った記録は四角（D-240 の 6）
    this.roundRect(x - w / 2, y - h / 2, w, h, got ? 4 * k : h / 2);
    ctx.fillStyle = focused ? RECORD_COLOR : 'rgba(11,12,16,0.92)';
    ctx.fill();
    ctx.strokeStyle = focused ? 'rgba(11,12,16,0.92)' : RECORD_COLOR;
    ctx.lineWidth = 2 * k;
    ctx.stroke();
    ctx.fillStyle = focused ? '#0b0c10' : RECORD_COLOR;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y + 0.5 * k);
    ctx.restore();
  }

  private roundRect(x: number, y: number, w: number, h: number, r: number): void {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
}
