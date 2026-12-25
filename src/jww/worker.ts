import type { Scene } from '../render/geometry.ts';
import type { LoadedInfo } from '../formats/info.ts';
import type { JwwCut } from './types.ts';
import { loadDrawing, readableCut } from '../formats/load.ts';
import { buildLimits, damageReport, entityTable, isDamageCause, lineTable, type MissingReport } from '../render/builder.ts';
import { farShift } from './far.ts';
import { kFarCheck, nowOverBudget } from '../render/budget.ts';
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
  /**
   * 段階 A-3（M）：K で描く予定で読む（線分の数の代わりに量の予算で止める）。画面の側が、M・K・CPU 本命が入っていて、
   * 確かめ用の比べでも K なしの読み直しでもないときだけ立てる。kMaxRows はその端末のテクスチャの大きさの上限
   */
  kPlan?: boolean;
  kMaxRows?: number;
  /** 作業4（試作）：こわれていて出せなかった図形を数えて知らせる（省けば今までどおり知らせない） */
  damage?: boolean;
  /** 作業4（試作）：途中で読めなくなったら、そこまでの図形で開く（「読めた所だけ見る」を押したときだけ） */
  partial?: boolean;
  /** 作業5（試作）：原点から遠い JWW を、図面の中ほどが原点に来るように寄せて読む（省けば今までどおり） */
  farShift?: boolean;
}

export type LoadResponse =
  | { ok: true; scene: Scene; info: LoadedInfo; buffer?: ArrayBuffer }
  /**
   * damage のときだけ：cut は途中までなら読めるときの読めた所、broken はこわれていて出せない図形のある図面の内訳。
   * どちらかがあれば buffer に元のファイルの中身を返す（画面の側が「読めた所だけ見る」を出す）
   */
  | { ok: false; error: string; cut?: JwwCut; broken?: MissingReport; buffer?: ArrayBuffer };

self.onmessage = async (ev: MessageEvent<LoadRequest>) => {
  const { buffer, name, format, keep, compactTable, lazyCurves, kPlan, kMaxRows, damage, partial, farShift: far } = ev.data;
  entityTable.compact = compactTable ?? true;
  lineTable.lazy = lazyCurves ?? false;
  buildLimits.kPlan = (kPlan ?? false) && lineTable.lazy;
  buildLimits.kMaxRows = kMaxRows ?? 0;
  damageReport.on = damage ?? false;
  farShift.on = far ?? false;
  try {
    let { scene, info } = await loadDrawing(buffer, name, format ?? undefined, partial);
    // M：K の予定で読んだが、原点から 1km を超えて K を使えない図面（暫定の決まり）で、今の描き方の予算を超えていたら、
    // K の予定なしで読み直す（今の描き方で描けるのは 500 万本まで。読み込みの途中では図面の範囲がまだ分からないため）
    if (scene.kPlan && kFarCheck(scene).far && nowOverBudget(scene.segCount ?? scene.linePos.length / 4)) {
      buildLimits.kPlan = false;
      ({ scene, info } = await loadDrawing(buffer, name, format ?? undefined, partial));
      scene.kPlanDropped = 'far';
    }

    // 作業4（D-218）：こわれて出せない図形のある図面は、勝手には開かない。利用者が「読めた所だけ見る」を選んだとき（partial）だけ開く
    if (damageReport.on && !partial && scene.missing?.causes.some(isDamageCause)) {
      const res: LoadResponse = { ok: false, error: '図面のデータの一部がこわれています', broken: scene.missing, buffer };
      (self as unknown as Worker).postMessage(res, [buffer]);
      return;
    }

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
    // 途中までなら読めるかを調べ、読めるなら中身を返す（画面の側が「読めた所だけ見る」を出す）
    const cut = damage && format === 'jww' && !partial ? readableCut(buffer) : null;
    const res: LoadResponse = cut ? { ok: false, error: (err as Error).message, cut, buffer } : { ok: false, error: (err as Error).message };
    (self as unknown as Worker).postMessage(res, cut ? [buffer] : []);
  }
};
