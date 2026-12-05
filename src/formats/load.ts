/** 形式ごとに図面を読んで Scene と情報にする。worker と tools から共通に使う */
import { parseJww, parseJwwIndexed } from '../jww/parser.ts';
import { diagFrom } from '../diag.ts';
import { setBufGrow } from '../render/builder.ts';
import { buildScene, type Scene } from '../render/geometry.ts';
import { buildInfo, entityCounts } from '../jww/info.ts';
import type { LoadedInfo } from './info.ts';
import { detectFormat, unsupportedReason } from './detect.ts';

export async function loadDrawing(
  buffer: ArrayBuffer, name: string, format = detectFormat(new Uint8Array(buffer, 0, Math.min(4096, buffer.byteLength)), name),
): Promise<{ scene: Scene; info: LoadedInfo }> {
  if (format === 'jww') {
    const t0 = performance.now();
    // 2 回読み：1 回目は図形の場所だけを覚え、描画用データに変えるときに 1 つずつ読み直す
    // （線 1 本ごとの入れ物を並べた図形の一覧を作らない。結果は 1 回で読んだときと同じ）
    const dg = diagFrom(name);
    setBufGrow(dg.oldBuf);
    if (dg.oldParse) {
      const old = parseJww(buffer);
      const sc = buildScene(old);
      return { scene: sc, info: buildInfo(old, sc, name, performance.now() - t0) };
    }
    const doc = parseJwwIndexed(buffer);
    const counts = entityCounts(doc);
    // 場所の一覧と部品の定義は、描画用データに変え終えたら使わないので、その場で手放す
    const scene = buildScene(doc, true);
    return { scene, info: buildInfo(doc, scene, name, performance.now() - t0, counts) };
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
