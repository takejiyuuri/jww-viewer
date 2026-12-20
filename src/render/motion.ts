/**
 * 段階 B-2（D-170）：動かしている間は、直前に描いた正確な図面の絵をずらす・拡大縮小して見せ、止まったら正確な図面を描き直す。
 *
 * - 絵は、正確に描いたこまの画面をそのまま写したもの（画面 1 枚分、余白なし）。描画面の MSAA を解いた写し（blitFramebuffer）
 * - 動かしている間（指で移動・拡大縮小しているあいだ）だけ使う。止まったら（画面の側が知らせる）正確な図面を描く
 * - **表示の状態がまったく同じ**（図面・表示の位置と倍率・レイヤ・線色・背景・画面の大きさ・線の描き方）なら、
 *   描き直さずに写しをそのまま置く（1 画素もずらさない。計測で指を動かしている間など、表示が動かないこま）
 * - 計測・吸着・拡大鏡は絵を使わない（本体の図面のデータと、拡大鏡は正確な描画）。文字と計測の札は別の画面で今と同じ
 * - 絵を置ける量（GPU の予算）が無い、写しが作れない（描画面の形式が合わない）ときは使わない（今の描き方）
 *
 * 開発用の切り替え motionImage（既定 OFF、D-170）。
 *
 * W-2（D-187、切り替え aroundImage・既定 OFF）：絵の外に見える所（動かして画面に入ってきた所）を、背景の色でなく
 * 「止めた場所のまわりの小さな絵」（画面の縦横 AROUND_SPAN 倍の範囲を、画面の AROUND_SCALE 倍の細かさで描いた正確な絵）で埋める。
 * 小さな絵は描画側（renderer.ts）が止まっている間に作り、作り終えたら setAround で使えるようにする。動かす間だけ使い、
 * 止めたら今と同じ正確な絵。小さな絵を大きく引き伸ばす（拡大して動かす）ほど薄く重ね、AROUND_FADE_TO 倍で使わない
 */
import type { View } from './renderer.ts';
import { link } from './renderer.ts';

const VS = `#version 300 es
void main() {
  // 画面いっぱいの三角形 1 つ
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
uniform highp sampler2D uImg;
uniform vec2 uSize;
// 今のこまの画素 → 絵の画素：p * uK + uOff（同じ表示のときは uSame で 1 画素ずつそのまま写す）
uniform float uK;
uniform vec2 uOff;
uniform bool uSame;
uniform vec3 uBg;
// W-2（D-187）：絵の外は、止めた場所のまわりの小さな絵（あれば）から取る。今のこまの画素 → 小さな絵の画素：p * uOK + uOOff
uniform bool uOvOn;
uniform highp sampler2D uOv;
uniform vec2 uOSize;
uniform float uOK;
uniform vec2 uOOff;
uniform float uOAlpha;
out vec4 fragColor;
void main() {
  if (uSame) {
    fragColor = texelFetch(uImg, ivec2(gl_FragCoord.xy), 0);
    return;
  }
  vec2 p = gl_FragCoord.xy * uK + uOff;
  if (p.x < 0.0 || p.y < 0.0 || p.x > uSize.x || p.y > uSize.y) {
    if (uOvOn) {
      vec2 q = gl_FragCoord.xy * uOK + uOOff;
      if (q.x >= 0.0 && q.y >= 0.0 && q.x <= uOSize.x && q.y <= uOSize.y) {
        fragColor = vec4(mix(uBg, texture(uOv, q / uOSize).rgb, uOAlpha), 1.0);
        return;
      }
    }
    fragColor = vec4(uBg, 1.0);
    return;
  }
  fragColor = texture(uImg, p / uSize);
}`;

/**
 * W-2：小さな絵の大きさ（画面の縦横の何倍の画素）と範囲（画面の縦横の何倍の図面）。0.5・2 で、画素の量は画面の 1/4（iPhone 約 3.6MB）、
 * 小さな絵の 1 画素は止めたときの画面の 4 画素ぶん（縦横）
 */
export const AROUND_SCALE = 0.5;
export const AROUND_SPAN = 2;
/**
 * W-2：小さな絵の 1 画素が画面で何画素になるか。AROUND_FADE_FROM 倍までそのまま、それより大きいほど薄く重ね、AROUND_FADE_TO 倍で使わない
 * （大きくぼやけるため。止めた倍率のまま動かすと 4 倍＝少し薄く。D-186 の試作で比べた値）
 */
export const AROUND_FADE_FROM = 2;
export const AROUND_FADE_TO = 8;

/** W-2：画面 w × h のときの小さな絵の大きさ（画素） */
export function aroundSize(w: number, h: number): [number, number] {
  return [Math.max(1, Math.round(w * AROUND_SCALE)), Math.max(1, Math.round(h * AROUND_SCALE))];
}

export interface AroundStats {
  /** 作り終えた回数・途中でやめた回数（指が触れた・状態が変わった）・作れなかった理由 */
  builds: number;
  aborted: number;
  failed: string | null;
  /** GPU の描き終わりを確かめられず（WAIT_FAILED など）やめた回数 */
  waitFailed: number;
  /** 小さな絵で絵の外を埋めたこま */
  frames: number;
  /** 作り始めてから作り終えるまで（ms、GPU が描き終えたのを印で見た時刻まで。直近 50 回） */
  buildMs: number[];
  /** 1 回分（帯 1 つ）を GPU が描き終えるまでの時間（ms、直近 200 個） */
  stripMs: number[];
}

export interface MotionStats {
  /** 絵をずらして見せたこま・同じ表示で写しを置いたこま・正確に描いたこま */
  motionFrames: number;
  sameFrames: number;
  exactFrames: number;
  /** 写しを取った回数と、取れなかった理由（取れなければ使わない） */
  captures: number;
  failed: string | null;
}

export class MotionImage {
  private prog: WebGLProgram;
  private u: Record<string, WebGLUniformLocation | null> = {};
  private tex: WebGLTexture | null = null;
  private fbo: WebGLFramebuffer | null = null;
  private w = 0;
  private h = 0;
  /** 写しの元の表示と状態の番号（番号が違えば、同じ表示でも使わない） */
  private shot: { view: View; serial: number } | null = null;
  private format: 'rgba' | 'rgb' = 'rgba';
  readonly stats: MotionStats = { motionFrames: 0, sameFrames: 0, exactFrames: 0, captures: 0, failed: null };

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.prog = link(gl, VS, FS);
    for (const n of ['uImg', 'uSize', 'uK', 'uOff', 'uSame', 'uBg', 'uOvOn', 'uOv', 'uOSize', 'uOK', 'uOOff', 'uOAlpha']) this.u[n] = gl.getUniformLocation(this.prog, n);
  }

  /** GPU の量（写しの絵、バイト） */
  get gpuBytes(): number {
    return this.tex ? this.w * this.h * (this.format === 'rgba' ? 4 : 3) : 0;
  }

  /** 大きさ w × h の画面に必要な量（予算を見るため） */
  static bytesFor(w: number, h: number): number {
    return w * h * 4;
  }

  /** 使える写しがあるか（状態の番号と画面の大きさが同じ） */
  valid(serial: number, w: number, h: number): boolean {
    return !!this.shot && this.shot.serial === serial && this.w === w && this.h === h;
  }

  /** 写しの元の表示と同じか（図面の座標・倍率がまったく同じ） */
  sameView(view: View): boolean {
    const s = this.shot?.view;
    return !!s && s.cx === view.cx && s.cy === view.cy && s.zoom === view.zoom;
  }

  /** 写しを捨てる（状態が変わった・図面を閉じた） */
  invalidate(): void {
    this.shot = null;
  }

  /** いま描き終えた画面（既定の描画面）を写す。取れなければ false（以後この描画面では使わない） */
  capture(view: View, serial: number, w: number, h: number): boolean {
    if (this.stats.failed) return false;
    const gl = this.gl;
    for (let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i++) { /* 前のエラーを読み捨てる */ }
    if (!this.tex || this.w !== w || this.h !== h) this.alloc(w, h);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.fbo);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    let err = gl.getError();
    if (err === gl.INVALID_OPERATION && this.format === 'rgba') {
      // 描画面が透明度なし（RGB）のときは、写しも RGB にしてもう一度
      this.format = 'rgb';
      this.alloc(w, h);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.fbo);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      err = gl.getError();
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (err !== gl.NO_ERROR) {
      this.stats.failed = `写しが取れない（GL ${err}）`;
      this.dropTexture();
      return false;
    }
    this.shot = { view: { cx: view.cx, cy: view.cy, zoom: view.zoom }, serial };
    this.stats.captures++;
    return true;
  }

  /**
   * 写しを置く。view が写しの元と同じなら 1 画素ずつそのまま、違えばずらす・拡大縮小して（外は背景色）。
   * w × h は今の画面の大きさ（写しと同じであること）
   */
  draw(view: View, bg: [number, number, number]): 'same' | 'motion' {
    const gl = this.gl, s = this.shot!;
    const same = this.sameView(view);
    gl.viewport(0, 0, this.w, this.h);
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.uniform1i(this.u.uImg, 0);
    gl.uniform2f(this.u.uSize, this.w, this.h);
    gl.uniform1i(this.u.uSame, same ? 1 : 0);
    // 今のこまの画素 p → 図面 w = V.c + (p − C)/V.zoom → 写しの画素 (w − S.c)·S.zoom + C
    const k = s.view.zoom / view.zoom;
    const cx = this.w / 2, cy = this.h / 2;
    gl.uniform1f(this.u.uK, k);
    gl.uniform2f(this.u.uOff, cx - cx * k + (view.cx - s.view.cx) * s.view.zoom, cy - cy * k + (view.cy - s.view.cy) * s.view.zoom);
    gl.uniform3f(this.u.uBg, bg[0], bg[1], bg[2]);
    // W-2：止めた場所のまわりの小さな絵（同じ状態の番号で作り終えたものだけ）
    const o = this.ov;
    const ov = !same && o && o.ready && o.serial === s.serial ? o : null;
    const mag = ov ? view.zoom / ov.view.zoom : 0;
    const alpha = !ov ? 0 : mag <= AROUND_FADE_FROM ? 1 : mag >= AROUND_FADE_TO ? 0 : 1 - (mag - AROUND_FADE_FROM) / (AROUND_FADE_TO - AROUND_FADE_FROM);
    gl.uniform1i(this.u.uOvOn, ov && alpha > 0 ? 1 : 0);
    gl.uniform1i(this.u.uOv, 1);
    if (ov && alpha > 0) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, ov.tex);
      const ko = ov.view.zoom / view.zoom;
      gl.uniform2f(this.u.uOSize, ov.w, ov.h);
      gl.uniform1f(this.u.uOK, ko);
      gl.uniform1f(this.u.uOAlpha, alpha);
      gl.uniform2f(this.u.uOOff, ov.w / 2 - cx * ko + (view.cx - ov.view.cx) * ov.view.zoom, ov.h / 2 - cy * ko + (view.cy - ov.view.cy) * ov.view.zoom);
      gl.activeTexture(gl.TEXTURE0);
      this.around.frames++;
    }
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.BLEND);
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (ov && alpha > 0) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
    }
    if (same) this.stats.sameFrames++; else this.stats.motionFrames++;
    return same ? 'same' : 'motion';
  }

  private alloc(w: number, h: number): void {
    const gl = this.gl;
    this.dropTexture();
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, this.format === 'rgba' ? gl.RGBA8 : gl.RGB8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.w = w;
    this.h = h;
    this.shot = null;
  }

  private dropTexture(): void {
    const gl = this.gl;
    if (!gl.isContextLost()) {
      if (this.fbo) gl.deleteFramebuffer(this.fbo);
      if (this.tex) gl.deleteTexture(this.tex);
    }
    this.fbo = null;
    this.tex = null;
    this.shot = null;
  }

  /** 写しの絵を消す（量を空ける。次に使うとき取り直す） */
  release(): void {
    this.dropTexture();
    this.dropAround();
  }

  // ---- W-2（D-187）：止めた場所のまわりの小さな絵 ----
  private ov: { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number; view: View; serial: number; ready: boolean } | null = null;
  readonly around: AroundStats = { builds: 0, aborted: 0, failed: null, waitFailed: 0, frames: 0, buildMs: [], stripMs: [] };

  /** GPU の量（小さな絵、バイト。作りかけも数える） */
  get aroundBytes(): number {
    return this.ov ? this.ov.w * this.ov.h * 4 : 0;
  }

  /** 小さな絵が使える（作り終えた）ときの範囲。確かめ用 */
  get aroundView(): { view: View; serial: number; ready: boolean } | null {
    return this.ov ? { view: this.ov.view, serial: this.ov.serial, ready: this.ov.ready } : null;
  }

  /**
   * 小さな絵の描き先（w × h）を用意し、作りかけ（使わない）にする。前の絵は使えなくなる（同じ場所に描き直すため）。
   * 作れなければ null（理由は around.failed）。描き終えたら setAround で使えるようにする
   */
  beginAround(w: number, h: number, view: View, serial: number): WebGLFramebuffer | null {
    const gl = this.gl;
    if (!this.ov || this.ov.w !== w || this.ov.h !== h) {
      this.dropAround();
      // 回数に上限を付ける（エラーが出続ける端末・検査の差し替えでも止まらないように。ほかの所〈kdraw.ts・motion.ts の取り込み〉と同じ）
      for (let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i++) { /* 前の誤りを読み捨てる */ }
      const tex = gl.createTexture();
      const fbo = gl.createFramebuffer();
      if (!tex || !fbo) { this.around.failed = '作れない'; if (tex) gl.deleteTexture(tex); if (fbo) gl.deleteFramebuffer(fbo); return null; }
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      const err = gl.getError();
      if (!ok || err !== gl.NO_ERROR) {
        gl.deleteFramebuffer(fbo);
        gl.deleteTexture(tex);
        this.around.failed = `作れない（GL ${err}）`;
        return null;
      }
      this.ov = { tex, fbo, w, h, view: { ...view }, serial, ready: false };
    }
    this.ov.view = { cx: view.cx, cy: view.cy, zoom: view.zoom };
    this.ov.serial = serial;
    this.ov.ready = false;
    return this.ov.fbo;
  }

  /** 作りかけの小さな絵の描き先（beginAround のあと、続きの帯を描くとき） */
  get aroundTarget(): WebGLFramebuffer | null {
    return this.ov ? this.ov.fbo : null;
  }

  /** 描き終えた小さな絵を使えるようにする（作り始めたときと同じ状態の番号のときだけ） */
  setAround(serial: number): void {
    if (this.ov && this.ov.serial === serial) this.ov.ready = true;
  }

  /** 作りかけの小さな絵を使わない（途中でやめた） */
  abortAround(): void {
    if (this.ov) this.ov.ready = false;
  }

  dropAround(): void {
    const gl = this.gl;
    if (this.ov && !gl.isContextLost()) { gl.deleteFramebuffer(this.ov.fbo); gl.deleteTexture(this.ov.tex); }
    this.ov = null;
  }

  dispose(): void {
    this.dropTexture();
    this.dropAround();
    if (!this.gl.isContextLost()) this.gl.deleteProgram(this.prog);
  }
}
