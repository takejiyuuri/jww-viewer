// 確かめ用：Scene の線分を、今の形（全部の線分を配列で持つ形）で読む。
// 段階5-6 第2段階の「円・円弧の線分を持たない形」の図面でも、検査が線分の配列を直に読めるようにする（検査の中だけで並べる。アプリでは並べない）
import { segsOf, type SegScene } from '../src/render/segs.ts';

export interface FullLines {
  linePos: Float32Array;
  lineColor: Uint16Array;
  lineLayer: Uint8Array;
  lineSnap: Uint8Array;
  lineEntity: Uint32Array;
  lineStyle: Uint8Array;
  lineDist: Float32Array;
}

const cache = new WeakMap<object, FullLines>();

/** scene の線分を全部並べた配列（今の形ならそのまま。持たない形なら窓口で作って覚えておく） */
export function lines(scene: SegScene): FullLines {
  if (!scene.segRuns) {
    return {
      linePos: scene.linePos, lineColor: scene.lineColor, lineLayer: scene.lineLayer, lineSnap: scene.lineSnap,
      lineEntity: scene.lineEntity, lineStyle: scene.lineStyle ?? new Uint8Array(0), lineDist: scene.lineDist ?? new Float32Array(0),
    };
  }
  const hit = cache.get(scene);
  if (hit) return hit;
  const g = segsOf(scene), n = g.count;
  const out: FullLines = {
    linePos: new Float32Array(n * 4), lineColor: new Uint16Array(n), lineLayer: new Uint8Array(n), lineSnap: new Uint8Array(n),
    lineEntity: new Uint32Array(n), lineStyle: new Uint8Array(n), lineDist: new Float32Array(n),
  };
  g.fill(0, n, { pos: out.linePos, color: out.lineColor, layer: out.lineLayer, style: out.lineStyle, dist: out.lineDist });
  for (let i = 0; i < n; i++) {
    out.lineSnap[i] = g.snap(i);
    out.lineEntity[i] = g.entity(i);
  }
  cache.set(scene, out);
  return out;
}
