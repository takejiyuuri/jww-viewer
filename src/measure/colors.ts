import type { Background } from '../render/theme.ts';

/** 計測の印・線・数字の色。hex が null のものは背景に合わせて白か黒にする */
export interface MeasureColor {
  id: string;
  name: string;
  hex: string | null;
}

export const MEASURE_COLORS: MeasureColor[] = [
  { id: 'green', name: '緑', hex: '#35d07f' },
  { id: 'blue', name: '青', hex: '#3fa9ff' },
  { id: 'red', name: '赤', hex: '#ff4d4d' },
  { id: 'orange', name: '橙', hex: '#ff9500' },
  { id: 'yellow', name: '黄', hex: '#ffd60a' },
  { id: 'purple', name: '紫', hex: '#bf5af2' },
  { id: 'pink', name: '桃', hex: '#ff5fa2' },
  { id: 'mono', name: '白黒', hex: null },
];

export const DEFAULT_MEASURE_COLOR = 'green';

/** 計測を描くときの色一式 */
export interface MeasureInk {
  /** 印の縁・線 */
  stroke: string;
  /** 測線（少し透かす） */
  line: string;
  /** 直交の基準線 */
  guide: string;
  /** 面積の塗り */
  fill: string;
  /** 長さのラベルの文字と地 */
  text: string;
  label: string;
  /** 印の中の塗り */
  dot: string;
  /** 線と印の濃いふち。明るい色が白い背景に埋もれるときだけ付ける（黒い背景と、白背景での黒には無い） */
  edge?: string;
}

/** 白い背景で、線と印に付けるふちの色。白との差は約 15.7（ふちが無いと、いちばん薄い色で 1.5） */
export const LIGHT_EDGE = '#12262a';

function rgba(hex: string, a: number): string {
  const v = parseInt(hex.slice(1), 16);
  return `rgba(${(v >> 16) & 255}, ${(v >> 8) & 255}, ${v & 255}, ${a})`;
}

/** 白い背景の上の色：濃いふちを付け、透かさずに描く。札の地も透かさない */
function edgedInk(hex: string): MeasureInk {
  return {
    stroke: hex,
    line: hex,
    guide: rgba(hex, 0.38),
    fill: rgba(hex, 0.16),
    text: hex,
    label: '#16181f',
    dot: 'rgba(11,12,16,0.65)',
    edge: LIGHT_EDGE,
  };
}

export function measureColor(id: string): MeasureColor {
  return MEASURE_COLORS.find((c) => c.id === id) ?? MEASURE_COLORS[0];
}

export function measureInk(id: string, background: Background): MeasureInk {
  const hex = measureColor(id).hex;
  if (hex && background === 'light') return edgedInk(hex);
  if (hex) {
    return {
      stroke: hex,
      line: rgba(hex, 0.85),
      guide: rgba(hex, 0.38),
      fill: rgba(hex, 0.16),
      text: hex,
      label: 'rgba(11,12,16,0.88)',
      dot: 'rgba(11,12,16,0.65)',
    };
  }
  // 白黒：黒い背景には白、白い背景には黒。ラベルの地は文字と反対の色にする
  return background === 'light'
    ? {
      stroke: '#111318',
      line: 'rgba(17,19,24,0.85)',
      guide: 'rgba(17,19,24,0.38)',
      fill: 'rgba(17,19,24,0.12)',
      text: '#111318',
      label: 'rgba(255,255,255,0.9)',
      dot: 'rgba(255,255,255,0.7)',
    }
    : {
      stroke: '#ffffff',
      line: 'rgba(255,255,255,0.85)',
      guide: 'rgba(255,255,255,0.38)',
      fill: 'rgba(255,255,255,0.14)',
      text: '#ffffff',
      label: 'rgba(11,12,16,0.88)',
      dot: 'rgba(11,12,16,0.65)',
    };
}

/**
 * 記録した計測の札と、札を押して見せる記録の色。選べる計測の色（上の 8 色）にも「前の範囲」の橙にもない青緑にして、
 * いま測っているものと見分ける
 */
export const RECORD_COLOR = '#5eead4';

const RECORD_INK: MeasureInk = {
  stroke: RECORD_COLOR,
  line: rgba(RECORD_COLOR, 0.9),
  guide: rgba(RECORD_COLOR, 0.38),
  fill: rgba(RECORD_COLOR, 0.14),
  text: RECORD_COLOR,
  label: 'rgba(11,12,16,0.9)',
  dot: 'rgba(11,12,16,0.65)',
};
const RECORD_INK_LIGHT = edgedInk(RECORD_COLOR);

/** 札を押して見せている記録の色一式 */
export function recordInk(background: Background): MeasureInk {
  return background === 'light' ? RECORD_INK_LIGHT : RECORD_INK;
}
