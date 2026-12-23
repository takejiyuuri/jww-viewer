// 動画撮影用ビルドだけに、自動手順（scenario.js）を入れる：dist に写し、index.html から読み込む。
// 使い方：NODE_ENV=development npx vite build && node tools/appstore-video/inject.mjs [dist]
//   VIDEO_SCENARIO=scenario-steps.js：コマ撮り版の手順を入れる（既定は scenario.js）
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = process.argv[2] ?? path.join(here, '..', '..', 'dist');
const html = path.join(dist, 'index.html');
copyFileSync(path.join(here, process.env.VIDEO_SCENARIO ?? 'scenario.js'), path.join(dist, 'video-scenario.js'));
const src = readFileSync(html, 'utf8');
if (!src.includes('video-scenario.js')) {
  writeFileSync(html, src.replace('</body>', '<script src="./video-scenario.js"></script>\n</body>'));
}
const js = readFileSync(path.join(dist, 'assets', readFileSync(html, 'utf8').match(/assets\/(index-[^"]+\.js)/)[1]), 'utf8');
if (!js.includes('__jww')) {
  console.error('ビルドに window.__jww がありません。NODE_ENV=development でビルドしてください');
  process.exit(1);
}
console.log(`動画撮影用の自動手順を ${dist} に入れました`);
