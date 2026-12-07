import type { Scene } from '../render/geometry.ts';
import type { LoadedInfo } from '../formats/info.ts';
import { loadDrawing } from '../formats/load.ts';
import { entityTable, lineTable } from '../render/builder.ts';
import type { DetectedFormat } from '../formats/detect.ts';

export type { LayerState, LayerInfo, LayerGroupInfo, LoadedInfo } from '../formats/info.ts';

export interface LoadRequest {
  buffer: ArrayBuffer;
  name: string;
  /** 見分けた形式（なければ worker で見分ける） */
  format?: DetectedFormat | null;
  /** 読み込めたら元のファイルの中身を返してもらう（端末に保存するため。画面側で複製を取らずに済む） */
  keep?: boolean;
  /** 図形ごとの属性の表を詰めた形で作る（段階 5 ウ。省けば詰める） */
  compactTable?: boolean;
  /** 円・円弧の線分を持たない形で作る（段階5-6 第2段階。省けば今の形） */
  lazyCurves?: boolean;
}

export type LoadResponse =
  | { ok: true; scene: Scene; info: LoadedInfo; buffer?: ArrayBuffer }
  | { ok: false; error: string };

self.onmessage = async (ev: MessageEvent<LoadRequest>) => {
  const { buffer, name, format, keep, compactTable, lazyCurves } = ev.data;
  entityTable.compact = compactTable ?? true;
  lineTable.lazy = lazyCurves ?? false;
  try {
    const { scene, info } = await loadDrawing(buffer, name, format ?? undefined);

    // 型付き配列は複製せずに受け渡す（数十万要素あるので複製すると重い）
    const transfer: Transferable[] = [
      scene.linePos, scene.lineColor, scene.lineLayer, scene.lineSnap, scene.lineEntity,
      scene.lineStyle, scene.lineDist, scene.dashes, scene.dotPos, scene.dotColor, scene.dotLayer,
      scene.triPos, scene.triColor, scene.triLayer, scene.triEntity,
      scene.snapPoint, scene.snapPointLayer, scene.snapPointColor, scene.snapPointEntity,
      scene.scales, scene.colors, scene.colorGroup, scene.layerCounts, scene.curves, scene.curveLines,
      ...(scene.lostDims ? [scene.lostDims] : []),
      // 段階5-6 第2段階の表（持たない形のときだけある）
      ...[scene.segRuns, scene.segIndex, scene.curveColor, scene.curveLayer, scene.curveStyle, scene.curveSnap,
        scene.curveDist, scene.curveBox].filter((a) => a !== undefined),
      ...Object.values(scene.entities).filter(ArrayBuffer.isView),
    ].map((a) => (a as ArrayBufferView).buffer as ArrayBuffer);
    // 元のファイルの中身も複製せずに返す（画面側はこれを端末に保存する）
    if (keep) transfer.push(buffer);
    const res: LoadResponse = keep ? { ok: true, scene, info, buffer } : { ok: true, scene, info };
    (self as unknown as Worker).postMessage(res, transfer);
  } catch (err) {
    const res: LoadResponse = { ok: false, error: (err as Error).message };
    (self as unknown as Worker).postMessage(res);
  }
};
