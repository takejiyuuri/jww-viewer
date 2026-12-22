// 累進の値を、別に計算した正解と比べる（年末開発強化 作業2）。
// src/ruishin の計算は正解を出すのに使わない。先に「どこに・いくつの寸法があるか」を実寸で決め、そこから
//   ・図面（.jww）　・列の端の位置と、起点から各端までの正しい値　・書かれるはずの文字
// の 3 つを作る。図面だけをアプリに読ませ、出てきた列・値・文字を正解と比べる。
//   node tools/verify-truth-ruishin.ts [図面の枚数（既定 1000）] [乱数の種（既定 1）]
// 違いが出たら、その図面を同じ種で小さく（寸法を 1 本ずつ減らして）してから出す。
import { loadDrawing } from '../src/formats/load.ts';
import { extractChains } from '../src/ruishin/extract.ts';
import { flippedOrigin, formatValue, ordinates, type Chain } from '../src/ruishin/ordinate.ts';
import { makeJww } from './jww-synth.mjs';
import { rng, sjis } from './check-samples.mjs';

/** 許す差（実寸 mm）。表示の最小の桁 0.1mm の半分 */
const TOL = 0.05;

type Pt = [number, number];
/** 寸法 1 本。a・b は列の向きに沿った実寸 mm（列の原点から）、text は書いてある寸法値（読めない文字もある） */
interface Dim { a: number; b: number; text: string; loose: boolean; reversed: boolean }
/** 同じ寸法線の上の寸法。deg は向き、base は寸法線の上の 1 点（用紙 mm） */
interface Row { deg: number; base: Pt; group: number; unit: 'mm' | 'm'; decimals: number; comma: boolean; dims: Dim[] }
interface Drawing { scales: number[]; rows: Row[] }

// ---------- 正解（アプリの計算を使わない） ----------
/** 寸法値の書き方。四捨五入は 10 進で行う（2 進の端数で 1 つ下の桁に落ちないよう、文字を組み立てて比べる） */
function writeValue(mm: number, row: Pick<Row, 'unit' | 'decimals' | 'comma'>): string {
  const scaled = Math.round((mm / (row.unit === 'm' ? 1000 : 1)) * 10 ** row.decimals + 1e-7);
  const digits = String(scaled).padStart(row.decimals + 1, '0');
  const int = row.decimals ? digits.slice(0, -row.decimals) : digits;
  const frac = row.decimals ? `.${digits.slice(-row.decimals)}` : '';
  let head = '';
  for (let i = 0; i < int.length; i++) head += (row.comma && i > 0 && (int.length - i) % 3 === 0 ? ',' : '') + int[i];
  return head + frac;
}
/** 書いてある寸法値が示す実寸 mm。数字だけで書いてなければ null */
function readValue(text: string, unit: 'mm' | 'm'): number | null {
  let s = '';
  for (const ch of text) {
    const u = ch.charCodeAt(0);
    if (ch === ',' || ch === '，' || ch === ' ' || ch === '　') continue;
    if (u >= 0xff10 && u <= 0xff19) s += String(u - 0xff10);
    else if (ch === '．') s += '.';
    else s += ch;
  }
  if (!s.length || [...s].some((c) => !'0123456789.'.includes(c)) || s.split('.').length > 2 || s.startsWith('.') || s.endsWith('.')) return null;
  return Number(s) * (unit === 'm' ? 1000 : 1);
}
interface Truth { row: Row; at: number[]; real: number[]; unit: 'mm' | 'm'; decimals: number; comma: boolean }
/** 寸法のつながりから、あるはずの列を出す。端がつながる 2 本以上がひとつの列 */
function truths(d: Drawing): Truth[] {
  const out: Truth[] = [];
  for (const row of d.rows) {
    // つながりは、寸法どうしを総当たりで結んで求める（並べ替えて順に見る方法は使わない）
    const n = row.dims.length, joint = 0.05 * d.scales[row.group];
    const team = row.dims.map((_, i) => i);
    const find = (i: number): number => (team[i] === i ? i : (team[i] = find(team[i])));
    for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) {
      const p = row.dims[i], q = row.dims[j];
      if (Math.max(p.a, q.a) <= Math.min(p.b, q.b) + joint / 2) team[find(i)] = find(j);
    }
    for (const t of new Set(row.dims.map((_, i) => find(i)))) {
      const mine = row.dims.filter((_, i) => find(i) === t);
      if (mine.length < 2) continue;
      const at = [...new Set(mine.flatMap((x) => [x.a, x.b]))].sort((x, y) => x - y);
      const real = [0];
      for (let k = 1; k < at.length; k++) {
        // その区間だけを測った寸法があれば書いてある値、なければ図形の長さ
        const own = mine.map((x) => (x.a === at[k - 1] && x.b === at[k] ? readValue(x.text, row.unit) : null)).find((v) => v !== null);
        real.push(real[k - 1] + (own ?? at[k] - at[k - 1]));
      }
      const read = mine.filter((x) => readValue(x.text, row.unit) !== null).map((x) => x.text);
      // 読める寸法値が 1 つもない列は、単位も分からないので mm で書く
      out.push({ row, at, real, unit: read.length ? row.unit : 'mm', decimals: Math.max(0, ...read.map((s) => (s.replace('．', '.').split('.')[1] ?? '').length)), comma: read.some((s) => /[,，]/.test(s)) });
    }
  }
  return out;
}
/** 列に沿った実寸の位置を、用紙の上の点に */
const onRow = (d: Drawing, row: Row, a: number, side = 0): Pt => {
  const t = (row.deg * Math.PI) / 180, u = a / d.scales[row.group];
  return [row.base[0] + u * Math.cos(t) - side * Math.sin(t), row.base[1] + u * Math.sin(t) + side * Math.cos(t)];
};
/** 位置 a までの、最初の端からの正しい実寸。端の外は図形の長さのまま伸びる */
const realTo = (t: Truth, a: number): number => {
  const n = t.at.length;
  if (a <= t.at[0]) return a - t.at[0];
  if (a >= t.at[n - 1]) return t.real[n - 1] + a - t.at[n - 1];
  const k = t.at.findIndex((v) => v >= a);
  const f = (a - t.at[k - 1]) / (t.at[k] - t.at[k - 1]);
  return t.real[k - 1] * (1 - f) + t.real[k] * f;
};

// ---------- 図面を作る ----------
function makeDrawing(r: () => number): Drawing {
  // 半分は用紙の中ほど、半分は原点から 1m までの広い範囲
  const reach = r() < 0.5 ? 300 : 1300;
  const int = (n: number): number => Math.floor(r() * n);
  const pickOf = <T>(list: readonly T[]): T => list[int(list.length)];
  const scales = Array.from({ length: 16 }, () => pickOf([1, 10, 20, 30, 50, 100, 200, 500]));
  const rows: Row[] = [];
  const count = 1 + int(8);
  for (let i = 0; i < count; i++) {
    const group = int(4), S = scales[group];
    const unit = r() < 0.2 ? 'm' : 'mm';
    const row: Row = {
      deg: pickOf([0, 0, 0, 90, 90, 90, 45, 135, 180, 270, 30, int(7200) * 0.05 + 0.025]), // 半端な角度は、ほかの列と「ほとんど平行」（0.006° 以内＝同じ向きとみなす）にならない所から
      base: [(r() - 0.5) * reach, (r() - 0.5) * reach],
      group, unit, decimals: unit === 'm' ? 1 + int(3) : pickOf([0, 0, 0, 1, 2]), comma: r() < 0.5, dims: [],
    };
    // 用紙の上で 3〜30mm の区間を並べる。ときどき間を空けて、同じ寸法線の上の別の列にする
    let a = Math.round((r() - 0.5) * 50 * S);
    const runs = 1 + int(3);
    const text = (len: number): string => {
      const q = r();
      if (q < 0.04) return pickOf(['', 'φ100', '3,640(芯)', 'R25', '45°', '-', 'W=900']);   // 長さとして読めない
      if (q < 0.10) return writeValue(len * (1 + (r() - 0.5) * 0.4), row);                      // 書き換えてある
      const s = writeValue(len, row);
      return q < 0.14 ? [...s].map((c) => ('0' <= c && c <= '9' ? String.fromCharCode(c.charCodeAt(0) + 0xfee0) : c === ',' ? '，' : '．')).join('') : s; // 全角
    };
    for (let k = 0; k < runs; k++) {
      const n = 1 + int(6);
      const at = [a];
      for (let j = 0; j < n; j++) {
        // 実寸は、書き方の最小の桁にそろえる（書いた値と図形の長さが同じになる）。1 割は端数のまま
        const step = unit === 'm' ? 1000 / 10 ** row.decimals : 1 / 10 ** row.decimals;
        let len = (3 + r() * 27) * S;
        if (r() > 0.1) len = Math.max(step, Math.round(len / step) * step);
        at.push(at[j] + len);
      }
      const loose = r() < 0.15;
      for (let j = 0; j < n; j++) {
        if (n > 2 && r() < 0.08) continue; // 途中の 1 本が抜けている（全体の寸法があれば列は続く）
        const t = text(at[j + 1] - at[j]);
        // 線と数字だけの寸法は、数字が線の長さと合うものだけが寸法とみなされる
        const ok = readValue(t, unit) !== null && Math.abs(readValue(t, unit)! - (at[j + 1] - at[j])) < 0.3;
        row.dims.push({ a: at[j], b: at[j + 1], text: t, loose: loose && ok, reversed: r() < 0.3 });
      }
      if (n >= 3 && r() < 0.3) row.dims.push({ a: at[0], b: at[n], text: writeValue(at[n] - at[0], row), loose: false, reversed: false }); // 同じ線の上の全体の寸法
      a = at[n] + pickOf([1, 5, 40]) * S * (1 + r());
    }
    rows.push(row);
  }
  return { scales, rows };
}
function toJww(d: Drawing): ArrayBuffer {
  const entities: object[] = [];
  for (const row of d.rows) for (const x of row.dims) {
    let p = onRow(d, row, x.a), q = onRow(d, row, x.b);
    if (x.reversed) [p, q] = [q, p];
    const layer = [row.group, 2];
    if (!x.loose) { entities.push({ dim: [...p, ...q], value: sjis(x.text), size: 2, layer, ext: 1 }); continue; }
    entities.push({ line: [...p, ...q], layer });
    // 数字は線の中ほどの 0.5mm 上。向きは線と同じ
    const bytes = sjis(x.text), w = bytes.length * 2 * 0.8, deg = row.deg % 180;
    const [mx, my] = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], t = (deg * Math.PI) / 180;
    entities.push({ text: bytes, at: [mx - Math.cos(t) * w / 2 - Math.sin(t) * 0.5, my - Math.sin(t) * w / 2 + Math.cos(t) * 0.5], angle: deg, size: 2, layer });
  }
  return makeJww({ entities, scale: 1, groupScales: d.scales }).slice().buffer as ArrayBuffer;
}

// ---------- 比べる ----------
interface Tally { chains: number; stops: number; labels: number; origins: number; worst: number; lastDigit: number; over: string[] }
async function compare(d: Drawing, tally?: Tally): Promise<string[]> {
  const bad: string[] = [];
  const { scene } = await loadDrawing(toJww(d), 'truth.jww');
  const chains = extractChains(scene);
  const want = truths(d);
  if (chains.length !== want.length) bad.push(`列の数：正解 ${want.length}・アプリ ${chains.length}`);
  const left = new Set<Chain>(chains);
  for (const t of want) {
    const S = d.scales[t.row.group];
    const r = rng(Math.round(t.row.base[0] * 1e4 + t.at[0])); // 起点の場所。ほかの寸法を外しても変わらない
    const pts = t.at.map((a) => onRow(d, t.row, a));
    // 同じ端かどうか。用紙の原点から 1m より遠いと、単精度の端数だけで実寸 0.05mm を少し超えることがある
    const near = (p: Pt, x: number, y: number): boolean => Math.hypot(p[0] - x, p[1] - y) * S <= Math.max(TOL, 2e-4 * S);
    const name = `向き ${+t.row.deg.toFixed(2)}°・縮尺 1/${S}・端 ${t.at.length} か所`;
    // 端の点が全部同じ列をさがす（並びの向きはどちらでもよい）
    const stopsOf = (c: Chain): Pt[] => ordinates(c, { x: pts[0][0], y: pts[0][1] }).map((o) => [o.x, o.y]);
    const c = [...left].find((q) => q.group === t.row.group && q.stops.length === pts.length && stopsOf(q).length === pts.length
      && (stopsOf(q).every(([x, y], i) => near(pts[i], x, y)) || stopsOf(q).every(([x, y], i) => near(pts[pts.length - 1 - i], x, y))));
    if (!c) { bad.push(`正解の列が見つからない：${name}`); continue; }
    left.delete(c);
    if (tally) { tally.chains++; tally.stops += pts.length; }
    // 起点：端の上・端と端の間・列の外・寸法線から離れた点
    const lo = t.at[0], hi = t.at[t.at.length - 1], span = hi - lo;
    const origins: Array<[string, number, number]> = [
      ['最初の端', lo, 0], ['最後の端', hi, 0], ['途中の端', t.at[Math.floor(r() * t.at.length)], 0],
      ['端の間', lo + r() * span, 0], ['手前の外', lo - r() * span, 0], ['先の外', hi + r() * span, 0], ['線から離れた点', lo + (r() * 1.6 - 0.3) * span, (r() - 0.5) * 80],
    ];
    for (const [what, a, side] of origins) {
      const [x, y] = onRow(d, t.row, a, side);
      const from = realTo(t, a);
      const list = ordinates(c, { x, y });
      if (tally) tally.origins++;
      // 矢印の向きのもとになる符号：起点より先と手前で、必ず逆になる
      const signs = new Set(t.at.map((v, i) => Math.sign(list.find((q) => near(pts[i], q.x, q.y))?.value ?? 0) * Math.sign(v - a)).filter((v) => v !== 0));
      if (signs.size > 1) bad.push(`${name}・起点 ${what}：起点の先と手前の区別が違う`);
      for (let i = 0; i < t.at.length; i++) {
        const o = list.find((q) => near(pts[i], q.x, q.y));
        // 起点が端から用紙で 0.001mm 以内なら、その端の上にあるとみなす決まり（docs/ruishin.md）
        const right = Math.abs(t.at[i] - a) / S <= 1e-3 ? 0 : Math.abs(t.real[i] - from);
        if (!o) { bad.push(`${name}・起点 ${what}：端 ${i} の値が無い`); continue; }
        const diff = Math.abs(Math.abs(o.value) - right);
        if (tally) { tally.labels++; tally.worst = Math.max(tally.worst, diff); }
        // 寸法線から離れた所に起点を置くと、線の向きの端数（単精度）が離れたぶんだけ効く。大きい縮尺で 0.05mm を超えるものは別に数える
        const slack = side ? Math.max(TOL, 3e-4 * S) : TOL;
        if (diff > TOL && diff <= slack) { tally?.over.push(`1/${S}・線から用紙で ${Math.abs(side).toFixed(0)}mm：差 ${diff.toFixed(3)}mm`); continue; }
        if (!(diff <= TOL)) { bad.push(`${name}・起点 ${what}：端 ${i} の値 正解 ${right}・アプリ ${Math.abs(o.value)}`); continue; }
        // 書かれる文字。書き方（単位・桁・カンマ）が同じで、数は正解から許す差の中
        const shown = formatValue(o.value, c.format);
        const form = { unit: t.unit, decimals: t.decimals, comma: t.comma };
        const text = (mm: number): string => { const v = writeValue(mm, form); return Number(v.replaceAll(',', '')) === 0 ? '0' : v; };
        if (shown === text(right)) continue;
        const mm = Number(shown.replaceAll(',', '')) * (form.unit === 'm' ? 1000 : 1);
        const half = ((form.unit === 'm' ? 1000 : 1) / 10 ** form.decimals) / 2;
        if (shown !== text(mm) || Math.abs(mm - right) > TOL + half + 1e-9) bad.push(`${name}・起点 ${what}：端 ${i} の文字 正解 ${text(right)}・アプリ ${shown}`);
        else if (tally) tally.lastDigit++;
      }
      // 反対の端へ：真ん中より手前なら最後の端、先なら最初の端
      const mid = (lo + hi) / 2;
      if (Math.abs(a - mid) > 0.01 * S) {
        const f = flippedOrigin(c, { x, y });
        const to = pts[a < mid ? pts.length - 1 : 0];
        if (!f || !near(to, f.origin.x, f.origin.y)) bad.push(`${name}・起点 ${what}：反転の行き先が違う`);
      }
    }
  }
  if (left.size) bad.push(`正解に無い列が ${left.size} 本ある`);
  return bad;
}

const N = Number(process.argv[2] ?? 1000), SEED = Number(process.argv[3] ?? 1);
const tally: Tally = { chains: 0, stops: 0, labels: 0, origins: 0, worst: 0, lastDigit: 0, over: [] };
let wrong = 0;
for (let k = 0; k < N; k++) {
  const d = makeDrawing(rng(SEED * 100000 + k));
  const bad = await compare(d, tally);
  if (!bad.length) continue;
  wrong++;
  if (wrong > 10) continue;
  // 寸法を 1 本ずつ外しても同じように違うなら、外した図面で続ける
  let small = d;
  for (let again = true; again;) {
    again = false;
    for (let i = 0; !again && i < small.rows.length; i++) for (let j = 0; !again && j < small.rows[i].dims.length; j++) {
      const next: Drawing = { scales: small.scales, rows: small.rows.map((row, q) => (q === i ? { ...row, dims: row.dims.filter((_, w) => w !== j) } : row)).filter((row) => row.dims.length) };
      if ((await compare(next)).length) { small = next; again = true; }
    }
  }
  console.log(`NG: 図面 ${k}：${bad.length} か所。小さくした図面：${(await compare(small))[0]}`);
  for (const row of small.rows) console.log(`      ${JSON.stringify({ 向き: row.deg, 縮尺: small.scales[row.group], 通る点: row.base, 寸法: row.dims.map((x) => [x.a, x.b, x.text, x.loose ? '線と数字' : '寸法図形']) })}`);
}
if (wrong) console.log(`NG: 図面 ${N} 枚のうち ${wrong} 枚で、累進が正解と違う`);
else console.log(`OK: 図面 ${N} 枚の累進が、別に計算した正解と同じ`);
console.log(`調べた数：列 ${tally.chains}・端 ${tally.stops}・起点 ${tally.origins}・値 ${tally.labels}、値の差の最大 ${tally.worst.toFixed(4)}mm。四捨五入の境目で、最後の桁が正解と 1 つ違う値 ${tally.lastDigit}`);
if (tally.over.length) console.log(`0.05mm を超えたもの（起点を寸法線から離れた所に置いたときだけ）：${tally.over.length} 個。${tally.over.slice(0, 5).join('、')}`);
if (tally.chains < N) { console.log('NG: 列が少なすぎて、確かめたことにならない'); wrong++; }
process.exit(wrong ? 1 : 0);
