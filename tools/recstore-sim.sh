#!/bin/bash
# 計測の記録を端末に残す仕組みを、iPhone シミュレータの中の本物のファイルで確かめる（.github/workflows/recstore-sim.yml が動かす）。
# 先に VITE_RECSIM=on の Web を入れた App.app をシミュレータ向けに作っておくこと。
# 出力：recsim/ に結果の JSON と画面の写し
set -uo pipefail
BUNDLE=io.github.takejiyuuri.mitehakaru
APP=${SIM_APP:-build/derived/Build/Products/Debug-iphonesimulator/App.app}
OUT=${SIM_OUT:-recsim}
KILLS=${SIM_KILLS:-40}
mkdir -p "$OUT"
UDID=$(xcrun simctl list devices available -j | python3 -c '
import json, sys
best = None
for rt, devs in json.load(sys.stdin)["devices"].items():
    if "iOS" not in rt: continue
    ver = [int(x) for x in rt.rsplit("iOS-", 1)[-1].split("-") if x.isdigit()]
    for d in devs:
        if d["name"].startswith("iPhone") and (best is None or ver > best[0]): best = (ver, d["udid"], d["name"], rt)
print(best[1]); print(best[2:], file=sys.stderr)')
# 画面の見え方だけを見る iPad mini（なければ見ない）
PAD=$(xcrun simctl list devices available -j | python3 -c '
import json, sys
d = [x["udid"] for rt, v in json.load(sys.stdin)["devices"].items() if "iOS" in rt for x in v if x["name"].startswith("iPad mini")]
print(d[-1] if d else "")')
[ -z "$UDID" ] && { echo "シミュレータが見つかりません"; exit 1; }
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b
xcrun simctl install "$UDID" "$APP"
DATA=$(xcrun simctl get_app_container "$UDID" "$BUNDLE" data)
DOCS="$DATA/Documents"; REC="$DATA/Library/MeasureRecords"
mkdir -p "$DOCS"

launch() { printf '%s' "$1" > "$DOCS/recsim-mode.txt"; xcrun simctl launch "$UDID" "$BUNDLE" | awk '{print $NF}'; }
stop() { kill -9 "$1" 2>/dev/null; sleep 0.3; }
# 結果のファイルができるまで待つ（$2 秒まで）
result() { for _ in $(seq "$2"); do [ -s "$DOCS/recsim-$1.json" ] && return 0; sleep 1; done; echo "== $1 の結果が来ません"; xcrun simctl io "$UDID" screenshot "$OUT/_$1.png"; return 1; }

echo "== env"
P=$(launch env); result env 180; stop "$P"

echo "== ui"
P=$(launch ui1); result ui1 90; sleep 1; xcrun simctl io "$UDID" screenshot "$OUT/ui1.png"; stop "$P"
P=$(launch ui2); result ui2 90; sleep 1; xcrun simctl io "$UDID" screenshot "$OUT/ui2.png"; stop "$P"

P=$(launch look); result look-view 90 && xcrun simctl io "$UDID" screenshot "$OUT/look-view.png"; result look-info 30 && xcrun simctl io "$UDID" screenshot "$OUT/look-info.png"; result look 60; sleep 1; xcrun simctl io "$UDID" screenshot "$OUT/look-list.png"; stop "$P"

echo "== share"
P=$(launch share); result share 180; xcrun simctl io "$UDID" screenshot "$OUT/share.png"; stop "$P"

echo "== kill x $KILLS"
N0=0
for i in $(seq "$KILLS"); do
  P=$(launch kill)
  # 書き始める（起動の記録が 1 行増える）まで待ち、そこから 0〜0.9 秒後に強制終了
  for _ in $(seq 100); do N=$(wc -l < "$DOCS/recsim-launches.txt" 2>/dev/null || echo 0); [ "$N" -gt "$N0" ] && break; sleep 0.1; done
  N0=$N
  sleep "0.$((RANDOM % 10))$((RANDOM % 10))"
  kill -9 "$P"
  # 止めた瞬間のファイル（途中で切れているか）を数えておく
  for f in "$REC"/e5*.json; do python3 - "$f" "$i" >> "$OUT/kill-files.txt" <<'PY'
import json, sys
t = open(sys.argv[1], encoding='utf-8', errors='replace').read()
try:
    h, b = t.split('\n', 1); h = json.loads(h[7:]); torn = len(b) != h['len']
except Exception: torn = True
print(sys.argv[2], sys.argv[1][-6:], 'torn' if torn else 'whole', len(t))
PY
  done
  sleep 0.4
done
P=$(launch kill); sleep 3; stop "$P"
cp "$DOCS/recsim-launches.txt" "$OUT/"

echo "== killdel x $KILLS"
N0=0
for i in $(seq "$KILLS"); do
  P=$(launch killdel)
  for _ in $(seq 100); do N=$(wc -l < "$DOCS/recsim-dellaunches.txt" 2>/dev/null || echo 0); [ "$N" -gt "$N0" ] && break; sleep 0.1; done
  N0=$N
  sleep "0.$((RANDOM % 10))$((RANDOM % 10))"
  kill -9 "$P"; sleep 0.4
done
P=$(launch killdel); sleep 3; stop "$P"
cp "$DOCS/recsim-dellaunches.txt" "$OUT/"

echo "== denied"
chmod a-w "$REC" "$REC"/*
P=$(launch denied); result denied-wait 60
chmod u+w "$REC" "$REC"/*
result denied 60; stop "$P"

cp "$DOCS"/recsim-*.json "$OUT/"
xcrun simctl shutdown "$UDID" || true

if [ -n "$PAD" ]; then
  echo "== iPad mini"
  xcrun simctl boot "$PAD" 2>/dev/null || true
  xcrun simctl bootstatus "$PAD" -b
  xcrun simctl install "$PAD" "$APP"
  D2="$(xcrun simctl get_app_container "$PAD" "$BUNDLE" data)/Documents"; mkdir -p "$D2"
  printf look > "$D2/recsim-mode.txt"; xcrun simctl launch "$PAD" "$BUNDLE" > /dev/null
  for _ in $(seq 180); do [ -s "$D2/recsim-look-view.json" ] && break; sleep 1; done
  sleep 1; xcrun simctl io "$PAD" screenshot "$OUT/pad-view.png"
  for _ in $(seq 30); do [ -s "$D2/recsim-look-info.json" ] && break; sleep 1; done
  xcrun simctl io "$PAD" screenshot "$OUT/pad-info.png"
  for _ in $(seq 60); do [ -s "$D2/recsim-look.json" ] && break; sleep 1; done
  sleep 1; xcrun simctl io "$PAD" screenshot "$OUT/pad-list.png"
  cp "$D2/recsim-look.json" "$OUT/recsim-padlook.json"
  xcrun simctl shutdown "$PAD" || true
fi
python3 - "$OUT" <<'PY'
import json, os, sys
o = sys.argv[1]
def j(n):
    try: return json.load(open(f'{o}/recsim-{n}.json'))
    except Exception as e: return {'error': str(e)}
bad = 0
def check(name, ok, info=''):
    global bad
    bad += not ok
    print('ok:' if ok else 'NG:', name, '' if ok else info)
e = j('env'); print(json.dumps(e, ensure_ascii=False, indent=1))
check('端末の仕組みの指紋が使え、自前の計算と同じ', e.get('subtle') is True and e.get('端末と自前で同じ') is True, e)
check('50・200・1000 件とも、書いて読むと同じ', all(e.get(f'{n}件', {}).get('同じ中身') for n in (50, 200, 1000)))
check('見出しだけの部分読みができる', e.get('部分読み') is True)
check('図面ごとに消すと、一覧に出ず、残るのは消した印だけ（値・名前・点は残らない）', e.get('消したあとの一覧') == 0 and e.get('消す前に値があるファイル') == 6 and e.get('消したあとに残った値') == 0 and e.get('消した印') == [50, 50, 200, 200, 1000, 1000], e)
a, b = j('ui1'), j('ui2'); print(json.dumps([a, b], ensure_ascii=False))
check('画面で 3 件記録し、強制終了して起動し直しても、同じ図面で 3 件戻る', len(a.get('records', [])) == 3 and a['records'] == b.get('records') and '3 件を戻しました' in b.get('hint', ''), b)
for n, who in (('look', 'iPhone'), ('padlook', 'iPad mini')):
    if n == 'padlook' and not os.path.exists(f'{o}/recsim-padlook.json'):
        print('（iPad mini のシミュレータがないので、見え方は見ていない）'); continue
    k = j(n); print(json.dumps(k, ensure_ascii=False))
    ok = lambda b: not b['cut'] and b['bar'][3] <= b['toolbar'][1] + 1 and all(q[2] - q[0] >= 44 and q[3] - q[1] >= 44 for q in b['btns'])
    check(f'{who}：帯で 3 件を順に見られ、帯が切れず、下のボタンに重ならず、ボタンは 44 以上', k.get('nos') == ['1', '2', '3'] and all(ok(b) for b in k['bars']), k)
    g, u = k.get('gone', {}), k.get('gone', {}).get('undo', [0, 0, 0, 0])
    check(f'{who}：帯のゴミ箱で見ている記録だけが消え、「元に戻す」が 44 以上で出て、帯とほかのボタンは動かず、戻すと元どおり', g.get('left') == [1, 2] and g.get('text') == '消しました' and u[2] - u[0] >= 44 and u[3] - u[1] >= 44 and (u[2] <= g['prev'][0] or u[3] <= g['prev'][1]) and g.get('same') is True and k.get('undone') is True, [g, k.get('undone')])
    c = k.get('copied', {}); print(who, 'コピー', c)
    check(f'{who}：コピーのボタンは、写せたときだけ「✓ コピーしました」になり、位置と大きさが変わらない', c.get('same') is True and c.get('done') is ('コピーしました' in c.get('told', '')) and 'コピー' in c.get('told', ''), c)
    check(f'{who}：図面情報の縮尺の行・たたんだ見出し・背景の切り替えは、押す高さが 44 以上', len(k.get('hits', [])) >= 5 and all(h == 0 or h >= 44 for h in k['hits']), k.get('hits'))
    check(f'{who}：「前の範囲」で元の場所と倍率へぴったり戻る', k.get('fit') == '前の範囲' and k.get('back') is True and k.get('after') == '全体', k)
s = j('share'); print(json.dumps(s, ensure_ascii=False, indent=1))
for n in ('1MB', '100MB'):
    k = s.get(n, {})
    check(f'共有：図面 {n} と記録 3 件を iPhone の中のファイルに書き、読み戻しても 1 バイトも変わらない', k.get('sent') == 'done' and k.get('大きさが同じ') is True and k.get('図面が同じ') is True and k.get('記録が同じ') is True and k.get('名前') == '1階平面図 改_図面と記録3件.zip', k)
check('共有：渡し終えたファイルを片付ける', s.get('片付け') == 0, s)
b = s.get('受け取った記録', {})
check('受け取った記録は別の置き場に入り、二度受け取っても増えない', b.get('入れた') == 3 and b.get('二度目') == 0 and b.get('件数') == 3 and b.get('計測の記録に混ざらない') == 'none', b)
check('iOS の共有の画面を出して、失敗が返らない（中身は写しと実機で見る）', s.get('共有の画面') == '出たまま', s.get('共有の画面'))
L = [json.loads(x) for x in open(f'{o}/recsim-launches.txt') if x.strip()]
torn = sum('torn' in x for x in open(f'{o}/kill-files.txt'))
rec = sum(x['recovered'] for x in L)
print(f'強制終了 {len(L) - 1} 回／止めた瞬間に途中で切れていたファイル {torn}／1 つ前へ戻した起動 {rec}／最後の回数 {L[-1]["seq"]}')
check('強制終了のあと、毎回 200 件そろって読める', all(x['kind'] == 'ok' and x['count'] == 200 and x['dropped'] == 0 for x in L[1:]), [x for x in L[1:] if x['kind'] != 'ok' or x['count'] != 200][:5])
check('書き終えたものは 1 回も失わない', all(x['seq'] >= x['acked'] for x in L[1:]), [x for x in L if x['seq'] < x['acked']][:5])
D = [json.loads(x) for x in open(f'{o}/recsim-dellaunches.txt') if x.strip()]
print(f'消しながらの強制終了 {len(D) - 1} 回／1 つ前へ戻した起動 {sum(x["recovered"] for x in D)}／最後に消し終えた番号 {D[-1]["acked"]}')
check('消し続けて強制終了しても、毎回 200 件そろう', all(x['kind'] == 'ok' and x['nos'][0] == 200 and x['nos'][2] - x['nos'][1] == 199 for x in D[1:]), D[-5:])
check('消し終えた記録は 1 回も戻らない', len(D) > 30 and D[-1]['acked'] > 100 and all(x['nos'][1] > x['acked'] for x in D[1:]), [x for x in D[1:] if x['nos'] and x['nos'][1] <= x['acked']][:5])
check('起動したあと、2 つのファイルのどちらにも消した記録が残っていない', all(x['stale'] == 0 for x in D), [x for x in D if x['stale']][:5])
d = j('denied'); print(json.dumps(d, ensure_ascii=False))
check('書けないときは失敗と分かり、前の 200 件が残り、書けるようになれば入る（保存の仕組みだけの確認で 201 件。画面の上限 50 件とは別）', d.get('書けないとき') == 'failed' and d.get('前の記録') == 200 and d.get('戻したあと') == 'saved' and d.get('件数') == 201, d)
print('NG', bad) if bad else print('全部 OK')
sys.exit(1 if bad else 0)
PY
