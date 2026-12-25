/** 形式ごとに図面を読んで Scene と情報にする。worker と tools から共通に使う */
import { parseJwwIndexed } from '../jww/parser.ts';
import { buildScene, type Scene } from '../render/geometry.ts';
import { finishTimes } from '../render/builder.ts';
import { buildInfo, entityCounts } from '../jww/info.ts';
import type { JwwCut } from '../jww/types.ts';
import type { LoadedInfo } from './info.ts';
import { detectFormat, unsupportedReason } from './detect.ts';

/**
 * 開けなかった JWW が、途中までなら読めるか（作業4 の試作）。図形が 1 つも読めなければ null。
 * 数えるだけで、描画用データは作らない
 */
export function readableCut(buffer: ArrayBuffer): JwwCut | null {
  try {
    const cut = parseJwwIndexed(buffer, true).cut;
    return cut && cut.read > 0 ? cut : null;
  } catch {
    return null;
  }
}

/** partial は、JWW の途中で読めなくなったら、そこまでの図形で開くか（作業4 の試作） */
export async function loadDrawing(
  buffer: ArrayBuffer, name: string, format = detectFormat(new Uint8Array(buffer, 0, Math.min(4096, buffer.byteLength)), name),
  partial = false,
): Promise<{ scene: Scene; info: LoadedInfo }> {
  if (format === 'jww') {
    const t0 = performance.now();
    // 2 回読み：1 回目は図形の場所だけを覚え、描画用データに変えるときに 1 つずつ読み直す
    // （線 1 本ごとの入れ物を並べた図形の一覧を作らない。結果は 1 回で読んだときと同じ）
    const doc = parseJwwIndexed(buffer, partial);
    const t1 = performance.now();
    const counts = entityCounts(doc);
    // 場所の一覧と部品の定義は、描画用データに変え終えたら使わないので、その場で手放す
    finishTimes.fitMs = 0;
    const scene = buildScene(doc, true);
    const t2 = performance.now();
    const info = buildInfo(doc, scene, name, t2 - t0, counts);
    const fitMs = finishTimes.fitMs;
    info.steps = { readMs: t1 - t0, buildMs: t2 - t1 - fitMs, fitMs };
    return { scene, info };
  }
  if (format === 'dxf') {
    // DXF の読み取りは別のチャンクにする（JWW を開く速さを保つため）
    const { loadDxf } = await import('../dxf/load.ts');
    return loadDxf(buffer, name);
  }
  if (format === 'sfc' || format === 'p21') {
    // SXF の読み取りも別のチャンクにする
    const { loadSxf } = await import('../sxf/load.ts');
    const { scene, info } = loadSxf(buffer, name, format);
    return { scene, info };
  }
  throw new Error(unsupportedReason(format) ?? '対応していない形式です');
}
