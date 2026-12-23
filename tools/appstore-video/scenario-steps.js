// App Store のプレビュー動画用の自動手順・コマ撮り版（撮影用のビルドにだけ入れる。TestFlight・App Store の版には入らない）。
// 流れは scenario.js と同じ。シミュレータの録画は 1 秒に数コマしか残らずカクカクするので、1/30 秒ずつ進めて 1 コマずつ画面を写す。
// 止まっている間は 1 コマだけ写し、長さ（1/30 秒を 1 とする）を shot-log.txt の frames に書く。写すのは外側が受け持つ：
//   - シミュレータ：Documents/shot-request.txt に F00001 のような名前か FINISHED を書き、
//     外側（run-steps.sh）が写し終えて同じ名前を Documents/shot-done.txt に書くまで待つ
//   - ブラウザ：window.__shotHost(name) を呼ぶ（local-test.mjs が用意する）
// 指の位置は、画面の上に重ねた白い丸で見せる（シミュレータの録画には指が映らないため）。
// 字幕の時刻合わせのため、各場面の時刻（指の丸が最初に出た時を 0 とする）を shot-log.txt に書く。
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const $ = (id) => document.getElementById(id);

  // ---- 外側とのやりとり ----
  const cap = () => window.Capacitor;
  const fsCall = (method, opts) => {
    const c = cap();
    const p = c?.Plugins?.Filesystem;
    if (p && typeof p[method] === 'function') return p[method](opts);
    if (typeof c?.registerPlugin === 'function') return c.registerPlugin('Filesystem')[method](opts);
    return c.nativePromise('Filesystem', method, opts);
  };
  const fsWrite = (path, data) => fsCall('writeFile', { path, data, directory: 'DOCUMENTS', encoding: 'utf8' });
  const fsRead = async (path) => {
    try { return (await fsCall('readFile', { path, directory: 'DOCUMENTS', encoding: 'utf8' })).data; } catch { return null; }
  };
  const logLines = [];
  const log = async (text) => {
    logLines.push(`${new Date().toISOString()} ${text}`);
    if (window.__shotHost) { console.log('[video]', text); return; }
    try { await fsWrite('shot-log.txt', logLines.join('\n')); } catch { /* 記録できなくても続ける */ }
  };
  const signal = async (name) => {
    if (!/^F\d/.test(name)) await log(`signal ${name}`);
    if (window.__shotHost) return window.__shotHost(name);
    await fsWrite('shot-request.txt', name);
    for (let i = 0; i < 2000; i++) {
      if ((await fsRead('shot-done.txt')) === name) return;
      await sleep(30);
    }
    throw new Error(`合図が返ってきません: ${name}`);
  };
  // ---- コマ撮り ----
  const FPS = 30;
  const frames = [];
  let clock = 0; // これまでに写した長さ（コマ）
  const marks = {};
  const mark = (k) => { marks[k] = Math.round((clock / FPS) * 1000) / 1000; };
  /** 画面が描き終わるのを待って 1 コマ写す。sec はそのコマを見せる長さ（なければ 1/30 秒） */
  const shot = async (sec = 1 / FPS, settle = 220) => {
    await frame(); await frame(); await sleep(settle);
    const n = Math.max(1, Math.round(sec * FPS));
    frames.push(n); clock += n;
    await signal(`F${String(frames.length).padStart(5, '0')}`);
  };

  // ---- 指の丸（濃さと大きさは 1 コマずつ決める） ----
  let finger;
  const makeFinger = () => {
    finger = document.createElement('div');
    Object.assign(finger.style, {
      position: 'fixed', left: '0px', top: '0px', width: '46px', height: '46px', margin: '-23px 0 0 -23px', borderRadius: '50%',
      background: 'rgba(255,255,255,0.38)', border: '2px solid rgba(255,255,255,0.9)', boxShadow: '0 2px 10px rgba(0,0,0,0.45)',
      pointerEvents: 'none', zIndex: 2147483647, opacity: '0', transform: 'scale(1)',
    });
    document.body.appendChild(finger);
  };
  const fingerAt = (x, y) => { finger.style.left = `${x}px`; finger.style.top = `${y}px`; };
  const look = (opacity, press) => {
    finger.style.opacity = String(opacity);
    finger.style.transform = `scale(${1 - 0.18 * press})`;
    finger.style.background = `rgba(255,255,255,${0.38 + 0.17 * press})`;
  };
  const fingerIn = async () => { for (const o of [0.35, 0.7]) { look(o, 0); await shot(1 / FPS, 60); } look(1, 0); await shot(0.24, 60); };
  const fingerDown = async () => { look(1, 0.5); await shot(1 / FPS, 60); look(1, 1); await shot(0.1, 60); };
  const fingerOut = async () => { look(1, 0.4); await shot(1 / FPS); look(1, 0); await shot(0.1, 60); for (const o of [0.65, 0.3]) { look(o, 0); await shot(1 / FPS, 60); } look(0, 0); };

  // ---- 図面の操作 ----
  const app = () => window.__jww;
  const toS = (x, y) => {
    const a = app();
    return { x: ((x - a.view.cx) * a.view.zoom) / a.dpr + a.cssW / 2, y: a.cssH / 2 - ((y - a.view.cy) * a.view.zoom) / a.dpr };
  };
  const ptr = (type, x, y) => $('stage').dispatchEvent(new PointerEvent(type, {
    pointerId: 9, pointerType: 'touch', isPrimary: true, bubbles: true, clientX: x, clientY: y,
    pressure: type === 'pointerup' ? 0 : 0.5, button: 0, buttons: type === 'pointerup' ? 0 : 1,
  }));
  const ease = (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
  const center = (id) => { const r = $(id).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
  const waitFor = async (fn, ms = 30000) => {
    const t = Date.now();
    while (!fn()) { if (Date.now() - t > ms) throw new Error('待ちきれませんでした'); await sleep(100); }
  };

  /** 指の丸を見せてからボタンを押す。settle は押したあと画面が落ち着くまでの待ち（写さない） */
  const tapButton = async (id, hold, settle = 500) => {
    const c = center(id);
    fingerAt(c.x, c.y); await fingerIn(); await fingerDown();
    $(id).click(); await sleep(settle);
    await fingerOut(); await shot(hold);
  };
  /** 図面の上をタップする（指を下ろしてから離すまでは写さない＝長押しにしない） */
  const tapStage = async (s, hold) => {
    fingerAt(s.x, s.y); await fingerIn(); await fingerDown();
    ptr('pointerdown', s.x, s.y); await sleep(60); ptr('pointerup', s.x, s.y); await sleep(500);
    await fingerOut(); await shot(hold);
  };
  /** 起点の丸をつまんで、1/30 秒ずつ動かして離す */
  const dragOrigin = async (from, to, sec) => {
    fingerAt(from.x, from.y); await fingerIn(); await fingerDown();
    ptr('pointerdown', from.x, from.y); await sleep(180);
    const n = Math.round(sec * FPS);
    for (let i = 1; i <= n; i++) {
      const k = ease(i / n);
      const x = from.x + (to.x - from.x) * k;
      const y = from.y + (to.y - from.y) * k;
      ptr('pointermove', x, y); fingerAt(x, y);
      await shot();
    }
    await shot(0.45, 500);
    ptr('pointerup', to.x, to.y); await sleep(500);
    await fingerOut();
  };
  /** 表示範囲をなめらかに動かす */
  const animateView = async (target, sec) => {
    const a = app();
    const v0 = { ...a.view };
    const n = Math.round(sec * FPS);
    for (let i = 1; i <= n; i++) {
      const k = ease(i / n);
      a.view.zoom = Math.exp(Math.log(v0.zoom) + (Math.log(target.zoom) - Math.log(v0.zoom)) * k);
      a.view.cx = v0.cx + (target.cx - v0.cx) * k;
      a.view.cy = v0.cy + (target.cy - v0.cy) * k;
      a.requestDraw(true);
      await shot();
    }
  };

  // 見本の図面（public/ruishin-sample.jww、縮尺 1/100）の座標。図面上の mm ＝ 実寸 mm ÷ 100
  const DIM_Y = -13; // 下の連続寸法の寸法線

  async function run() {
    await waitFor(() => app() && !$('welcome').classList.contains('hidden'), 180000); // シミュレータの立ち上がりが遅いことがあるので、最初だけ長めに待つ
    makeFinger();
    await sleep(1500);
    mark('open');
    await shot(1.2);
    // 1. 見本の図面を開く
    { const c = center('btn-sample'); fingerAt(c.x, c.y); await fingerIn(); await fingerDown(); }
    $('btn-sample').click();
    await waitFor(() => $('title').textContent.endsWith('.jww'), 120000);
    look(0, 0);
    await sleep(6000); // 開いている間の表示が消えて、お知らせも消えるまで（写さない）
    mark('opened');
    await shot(1.5);
    // 2. 「累進」→「累進表示」
    mark('ruishinTab');
    await tapButton('btn-tool-ruishin', 0.6);
    mark('ruishinOn');
    await tapButton('btn-ruishin-on', 1.7);
    const a = app();
    const full = { ...a.view };
    // 3. 下の列が見える大きさに寄せる（横は図面の幅いっぱい、縦はパネルと上の帯のあいだに収める）
    mark('zoom');
    const top = $('title').getBoundingClientRect().bottom + 10;
    const panelTop = $('ruishin-panel').getBoundingClientRect().top - 10;
    const pxPerMm = Math.min(a.cssW / 92, (panelTop - top) / 112);
    const zoom = pxPerMm * a.dpr;
    const midY = (top + panelTop) / 2;
    const target = { zoom, cx: 40.95, cy: 30 - ((a.cssH / 2 - midY) * a.dpr) / zoom };
    await animateView(target, 0.9);
    await shot(0.4);
    await log(`note ${document.querySelector('#ruishin-body .note')?.textContent ?? ''}`);
    // 4. 下の列をタップして選ぶ
    mark('select');
    { const s = toS(30, DIM_Y); await tapStage({ x: s.x, y: s.y - 4 }, 0.5); }
    await log(`title ${$('ruishin-title').textContent}`);
    // 5. 起点を左端から通り芯の交点（4550 の位置）へ
    mark('drag1');
    {
      const chain = a.chains.filter((c) => c.uy === 0).sort((p, q) => p.offset - q.offset)[0];
      const o = a.origins.get(chain.id);
      await dragOrigin(toS(o.x, DIM_Y), toS(45.5 + 0.2, -0.15), 1.1);
      await log(`origin1 ${JSON.stringify(a.origins.get(chain.id))}`);
    }
    mark('drag1End');
    await shot(1.6);
    // 6. もう一度、別の交点へ
    mark('drag2');
    {
      const chain = a.chains.filter((c) => c.uy === 0).sort((p, q) => p.offset - q.offset)[0];
      const o = a.origins.get(chain.id);
      await dragOrigin(toS(o.x, DIM_Y), toS(18.2 + 0.3, 18.2 - 0.3), 1.0);
      await log(`origin2 ${JSON.stringify(a.origins.get(chain.id))}`);
    }
    await shot(1.5);
    // 7. 1.6.0：起点を、ボタン 1 つで反対の端へ（もう一度押すと、もう片方の端へ）
    mark('flip1');
    await tapButton('btn-ruishin-flip', 1.6);
    await log(`flip1 ${JSON.stringify([...a.origins.values()].map((o) => [o.x, o.y]))}`);
    mark('flip2');
    await tapButton('btn-ruishin-flip', 1.4);
    await log(`flip2 ${JSON.stringify([...a.origins.values()].map((o) => [o.x, o.y]))}`);
    // 8. 全体に戻す
    mark('full');
    await animateView(full, 0.85);
    await shot(2.8);
    mark('end');
    await log(`marks ${JSON.stringify(marks)}`);
    await log(`frames ${JSON.stringify(frames)}`);
    await signal('FINISHED');
  }

  run().catch(async (e) => {
    await log(`error ${e?.message ?? e}`);
    try { await signal('ERROR'); } catch { /* 外側がいなくても止まる */ }
  });
})();
