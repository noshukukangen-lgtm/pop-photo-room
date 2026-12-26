// library.js — VRの中の「動画ライブラリ」パネル
//   これまでに読み込んだ動画が並ぶ。押すと自分の正面に出る／もう一度押すとしまう（ライブラリには残る）
//   右上の × を2回押すと、ライブラリからも消す。「ファイルから追加」で、VRの中から新しい動画を選べる
//   動画は「登録した日」ごとのフォルダに分かれる（写真ライブラリと同じ使い方）。下のフォルダのボタンで日を選ぶと、その日の動画だけが並ぶ
//   VR180 は「VR180ライブラリ」に分ける（パネルは同じ物を使い、scope で中身を切り替える。選んでいたフォルダも別々に覚える）
//     新しい日が上、その日の中は登録した順。前から入っていた動画も、登録したときの日時でその日のフォルダに入る
import * as THREE from 'three';

const A = window.APP;
const { scene, renderer } = A;

const PW = 1024, HEAD = 110, TW = 316, TH = 300, GAP = 12, COLS = 3, ROWS = 2, ROW_H = TH + GAP;
const VIEW_H = ROWS * ROW_H;                         // 一覧が見える高さ（2段分。中はスクロールで動かす）
const FOOT_Y = HEAD + VIEW_H + 6, FOOT_H = 84;
let PH = FOOT_Y + FOOT_H + 70;                        // VR180ライブラリは、つづけて再生のボタンの分だけ高い（setSize）
const KIND = { dv: '立体', loop: 'ループ', vr180: 'VR180' };

const cv = document.createElement('canvas'); cv.width = PW; cv.height = PH;
const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
const W = 0.62;
const mesh = new THREE.Mesh(new THREE.PlaneGeometry(W, W * PH / PW),
  new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
mesh.renderOrder = 999;
mesh.visible = false;
scene.add(mesh);

// queue：選んだけれどまだ読み込んでいない動画（選んだ順）。busy：いま読み込んでいる動画
// all：ライブラリの全部の動画。folders：[すべて, 新しい日 … 古い日, 日付不明]。items：いま一覧に並べている動画
//   scope：'video'＝ふつうの動画（ループ・立体）、'vr180'＝VR180。everything：両方あわせた全部、all：いまの scope の動画
let scope = 'video', everything = [];
const inScope = it => (it.kind === 'vr180') === (scope === 'vr180');
let all = [], folders = [], mode = 'videos';
let items = [], placed = new Set(), busy = null, queue = [], msg = '', armDel = { id: null, t: 0 };
const bitmaps = new Map();
const panelObj = { mesh, hoverIds: [null, null], dragTop: HEAD / PH, ph: PH };   // dragTop：上から何割までをつかむと移動できるか
// ふつうの動画とVR180で、パネルの高さを変える
function setSize(){
  PH = FOOT_Y + FOOT_H * (scope === 'vr180' ? 2 : 1) + 70;
  cv.height = PH; tex.dispose();
  mesh.geometry.dispose(); mesh.geometry = new THREE.PlaneGeometry(W, W * PH / PW);
  panelObj.dragTop = HEAD / PH; panelObj.ph = PH;
}
let editing = false;                                  // VR180：リストに入れる動画を選んでいる間
let drawPending = false;
const sc = A.makeScroller({ top: HEAD, viewH: VIEW_H, rowH: ROW_H, cols: COLS, count: () => mode === 'folders' ? folders.length : items.length,
  onChange: () => { drawPending = true; } });
A.frameHooks.push(() => { if (drawPending && mesh.visible){ drawPending = false; draw(); } });   // スクロール中は1フレームに1回だけ描く

function rr(g, x, y, w, h, r){
  g.beginPath();
  g.moveTo(x+r, y); g.arcTo(x+w, y, x+w, y+h, r); g.arcTo(x+w, y+h, x, y+h, r);
  g.arcTo(x, y+h, x, y, r); g.arcTo(x, y, x+w, y, r); g.closePath();
}
const shortName = n => {
  n = (n || '').replace(/\.[^.]+$/, '').replace(/_(loop_3d|loop|full|3d|vr180_packed|vr180)$/i, '');
  return n.length > 13 ? n.slice(0, 12) + '…' : (n || '（名前なし）');
};


// ---------- 登録した日ごとのフォルダ ----------
const pad2 = n => String(n).padStart(2, '0');
// 登録した日時。残っていなければ、id（v＋登録した時刻）から読む。どちらもなければ「日付不明」（動画を消したり動かしたりはしない）
function timeOf(it){
  if (it.time > 1.5e12) return it.time;
  const m = /^v(\d{13})_/.exec(it.id || '');
  return m ? Number(m[1]) : 0;
}
function dayKey(t){
  if (!t) return 'unknown';
  const d = new Date(t);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function dayLabel(key){
  if (key === 'all') return scope === 'vr180' ? 'すべてのVR180' : 'すべての動画';
  if (key === 'unknown') return '日付不明';
  const [y, mo, d] = key.split('-').map(Number);
  return `${mo}月${d}日（${'日月火水木金土'[new Date(y, mo - 1, d).getDay()]}）`;
}
const yearOf = key => /^\d{4}-/.test(key) && Number(key.slice(0, 4)) !== new Date().getFullYear() ? key.slice(0, 4) + '年・' : '';
const folderKey = () => scope === 'vr180' ? 'popVR180LibFolder' : 'popVideoLibFolder';
const readFolder = () => { try { return localStorage.getItem(folderKey()) || 'all'; } catch (e) { return 'all'; } };
let folder = readFolder();
function setFolder(key){
  folder = key;
  try { localStorage.setItem(folderKey(), key); } catch (e) {}
}
const curFolder = () => folders.find(f => f.key === folder) || null;
// 一覧を作り直す（フォルダ分け・並べる順）
function rebuild(){
  const days = new Map();
  for (const it of [...all].sort((a, b) => timeOf(a) - timeOf(b))){
    const k = dayKey(timeOf(it));
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(it);
  }
  const keys = [...days.keys()].filter(k => k !== 'unknown').sort().reverse();
  if (days.has('unknown')) keys.push('unknown');
  const list = keys.map(k => ({ key: k, items: days.get(k) }));
  folders = [{ key: 'all', items: list.flatMap(f => f.items) }, ...list];
  if (!curFolder()){                                     // 選んでいた日の動画が全部なくなったとき
    if (mesh.visible && mode === 'videos') msg = `${dayLabel(folder)}の動画がなくなったので、${dayLabel('all')}を出しています`;
    setFolder('all');
  }
  items = curFolder().items;
}
function openFolders(){
  mode = 'folders'; msg = ''; sc.stop();
  const k = Math.max(0, folders.findIndex(f => f.key === folder));    // 今のフォルダが見える位置から始める
  sc.y = 0; sc.set(Math.floor(k / COLS) * ROW_H);
  draw();
}
function showVideos(key){
  if (key) setFolder(key);
  mode = 'videos'; msg = ''; items = curFolder().items; sc.stop(); sc.y = 0;
  draw();
}
// 文字が幅に収まるまで小さくする
function fitFont(g, text, maxW, size, bold = false){
  for (let s = size;; s -= 2){
    g.font = `${bold ? 'bold ' : ''}${s}px sans-serif`;
    if (g.measureText(text).width <= maxW || s <= 16) return;
  }
}
function folderIcon(g, x, y, w, h, color){
  g.fillStyle = color;
  rr(g, x, y, w * 0.45, h * 0.3, 4); g.fill();
  rr(g, x, y + h * 0.18, w, h * 0.82, 5); g.fill();
}

function buttons(){
  const list = [];
  sc.set(sc.y);                                       // 動画が減ったときに、行き過ぎを戻す
  const r0 = Math.max(0, Math.floor(sc.y / ROW_H)), r1 = Math.floor((sc.y + VIEW_H) / ROW_H);
  if (mode === 'folders') folders.slice(r0 * COLS, (r1 + 1) * COLS).forEach((f, j) => {
    const k = r0 * COLS + j, x0 = 24 + (k % COLS) * (TW + GAP), y0 = HEAD + Math.floor(k / COLS) * ROW_H - sc.y;
    list.push({ id: 'fold-' + f.key, x0, x1: x0 + TW, y0, y1: y0 + TH, fold: true, grid: true, f, act: () => showVideos(f.key) });
  });
  else items.slice(r0 * COLS, (r1 + 1) * COLS).forEach((it, j) => {
    const k = r0 * COLS + j;
    const x0 = 24 + (k % COLS) * (TW + GAP), y0 = HEAD + Math.floor(k / COLS) * ROW_H - sc.y;
    // × は先に（タイルより優先）
    list.push({ id: 'del-' + it.id, x0: x0 + TW - 70, x1: x0 + TW - 6, y0: y0 + 6, y1: y0 + 62, del: true, grid: true, it,
      act: () => {
        if (armDel.id === it.id && performance.now() - armDel.t < 3000){
          armDel = { id: null, t: 0 };
          A.videoLib.remove(it.id).then(refresh).catch(e => { msg = '消せませんでした：' + (e.message || e); draw(); });
        } else { armDel = { id: it.id, t: performance.now() }; setTimeout(draw, 3100); }
        draw();
      } });
    list.push({ id: 'tile-' + it.id, x0, x1: x0 + TW, y0, y1: y0 + TH, tile: true, grid: true, it, act: () => toggle(it) });
  });
  const fy0 = FOOT_Y + 8, fy1 = FOOT_Y + FOOT_H - 8;
  // ▲▼：1段ずつ動かす（つまんで上下に動かす・スティックでもスクロールできる）
  list.push({ id: 'up', x0: 24, x1: 124, y0: fy0, y1: fy1, text: '▲', act: () => sc.by(-ROW_H) });
  list.push({ id: 'down', x0: 134, x1: 234, y0: fy0, y1: fy1, text: '▼', act: () => sc.by(ROW_H) });
  list.push(mode === 'folders'
    ? { id: 'back', x0: 246, x1: 546, y0: fy0, y1: fy1, text: '動画に戻る', act: () => showVideos() }
    : { id: 'folder', x0: 246, x1: 546, y0: fy0, y1: fy1, text: dayLabel(folder), icon: true, act: openFolders });
  list.push({ id: 'file', x0: 558, x1: 858, y0: fy0, y1: fy1, text: 'ファイルから追加', act: addFromVR });
  list.push({ id: 'close', x0: 870, x1: 1000, y0: fy0, y1: fy1, text: '閉じる', act: close });
  if (scope === 'vr180' && A.vrList){
    const L = A.vrList, y0 = fy0 + FOOT_H, y1 = fy1 + FOOT_H, n = L.ids().length;
    const add = (id, x0, x1, text, act, main) => list.push({ id, x0, x1, y0, y1, text, act, main });
    if (editing){
      add('ldone', 24, 400, '選び終わる', () => { editing = false; draw(); }, true);
      add('lclear', 412, 700, 'リストを空にする', () => { L.clear(); draw(); });
      if (n) add('lplay', 712, 1000, '▶ つづけて再生', playList);
    } else if (L.playing()){
      add('lprev', 24, 250, '⏮ 前へ', () => L.prev());
      add('lnext', 262, 488, '次へ ⏭', () => L.next());
      add('lstop', 500, 1000, 'つづけて再生をやめる', () => L.stop());
    } else {
      add('ledit', 24, 400, n ? `リストを直す（${n} 本）` : 'リストを作る', () => { editing = true; msg = ''; if (mode === 'folders') showVideos(); else draw(); });
      if (n || items.length) add('lplay', 412, 1000, n ? `▶ リストをつづけて再生（${n} 本）` : `▶ 全部つづけて再生（${items.length} 本）`, playList, true);
    }
  }
  return list;
}
// リストがあればリストを、なければ今のフォルダの動画を、つづけて再生する。見るのに邪魔なのでパネルは閉じる
function playList(){
  const ids = A.vrList.ids();
  queue = queue.filter(id => !everything.some(o => o.id === id && o.kind === 'vr180'));
  A.vrList.start(ids.length ? ids : items.map(it => it.id));
  close();
}

function tileStatus(it, on){
  if (busy === it.id) return ['読み込み中…', '#fc8'];
  const q = queue.indexOf(it.id);
  if (q >= 0) return [`順番待ち（${q + 1}）`, '#fd6'];
  const pl = it.kind === 'vr180' && A.vrList && A.vrList.playing();
  if (pl && pl.id === it.id) return [pl.loading ? '読み込み中…' : `▶ ${pl.i + 1} / ${pl.n} 本目`, '#7cf'];
  if (on) return ['● 出ています', '#7cf'];
  if (it.kind === 'vr180' && it.pos > 5) return [`続き ${Math.floor(it.pos / 60)}:${pad2(Math.floor(it.pos % 60))}`, '#ffd36b'];   // 前に見ていた所
  return ['しまってあります', '#99a'];
}

// 見本の絵を枠に収めて描く
function drawThumb(g, it, ax, ay, aw = TW - 20, ah = 200){
  g.fillStyle = '#111'; rr(g, ax, ay, aw, ah, 12); g.fill();
  const bm = it && bitmaps.get(it.id);
  if (bm){
    const k = Math.min(aw / bm.width, ah / bm.height), w = bm.width * k, h = bm.height * k;
    g.drawImage(bm, ax + (aw - w) / 2, ay + (ah - h) / 2, w, h);
  } else if (it){
    g.fillStyle = '#667'; g.font = '26px sans-serif'; g.textAlign = 'center';
    g.fillText('見本を作成中…', ax + aw / 2, ay + ah / 2);
  }
}

function draw(){
  const g = cv.getContext('2d');
  g.clearRect(0, 0, PW, PH);
  g.fillStyle = 'rgba(18,22,30,0.94)'; rr(g, 0, 0, PW, PH, 40); g.fill();
  g.textBaseline = 'middle';
  g.fillStyle = '#fff'; g.font = 'bold 50px sans-serif'; g.textAlign = 'left';
  if (scope === 'vr180') g.font = 'bold 42px sans-serif';      // 真ん中の「ここをつかんで移動」に重ならないように
  g.fillText(scope === 'vr180' ? 'VR180ライブラリ' : '動画ライブラリ', 36, HEAD / 2 + 4);
  g.fillStyle = '#8ab'; g.font = '30px sans-serif'; g.textAlign = 'right';
  const waiting = all.filter(it => it.id === busy || queue.includes(it.id)).length;
  g.fillText(mode === 'folders' ? `${folders.length - 1} フォルダ・${all.length} 本` : waiting ? `${items.length} 本・読み込み待ち ${waiting}` : `${items.length} 本`, PW - 32, HEAD / 2 + 4);
  const hov = panelObj.hoverIds || [];
  if (A.drawGrabber) A.drawGrabber(g, PW, HEAD, hov.includes('drag'));   // 上の帯をつかむと移動できる
  const bs = buttons();
  if (!all.length){
    g.fillStyle = '#ccd'; g.font = '34px sans-serif'; g.textAlign = 'center';
    g.fillText(scope === 'vr180' ? 'まだVR180の動画がありません' : 'まだ動画がありません', PW / 2, HEAD + 220);
    g.font = '28px sans-serif';
    g.fillText('下の「ファイルから追加」か、VRを出た画面で動画を選んでください', PW / 2, HEAD + 280);
  }
  // 一覧は見える範囲だけに描く。タイルを先に描いて、その上に × を描く
  g.save();
  g.beginPath(); g.rect(0, HEAD, PW, VIEW_H); g.clip();
  for (const b of bs.filter(b => b.fold)){
    const f = b.f, out = f.items.filter(it => placed.has(it.id)).length;
    g.fillStyle = f.key === folder ? '#1f4a7a' : '#2a3242';
    rr(g, b.x0, b.y0, TW, TH, 20); g.fill();
    drawThumb(g, f.key === 'all' ? folders[1] && folders[1].items[0] : f.items[0], b.x0 + 10, b.y0 + 10);
    folderIcon(g, b.x0 + 20, b.y0 + 20, 48, 37, 'rgba(255,205,90,0.95)');
    g.textAlign = 'left'; g.fillStyle = '#fff';
    fitFont(g, dayLabel(f.key), TW - 28, 32, true);
    g.fillText(dayLabel(f.key), b.x0 + 14, b.y0 + 236);
    g.font = '26px sans-serif'; g.fillStyle = out ? '#7cf' : '#99a';
    g.fillText(`${yearOf(f.key)}${f.items.length} 本` + (out ? `・出ている ${out}` : ''), b.x0 + 14, b.y0 + 274);
    if (hov.includes(b.id)){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, TW, TH, 20); g.stroke(); }
  }
  for (const b of [...bs.filter(b => b.tile), ...bs.filter(b => b.del)]){
    const hot = hov.includes(b.id);
    if (b.tile){
      const it = b.it, on = placed.has(it.id), [st, col] = tileStatus(it, on);
      const waitingHere = busy === it.id || queue.includes(it.id);
      g.fillStyle = waitingHere ? '#4a4226' : on ? '#1f4a7a' : '#2a3242';
      rr(g, b.x0, b.y0, TW, TH, 20); g.fill();
      // 見本の絵
      drawThumb(g, it, b.x0 + 10, b.y0 + 10);
      // リストの何番目か
      const no = scope === 'vr180' && A.vrList ? A.vrList.no(it.id) : 0;
      if (no || (editing && scope === 'vr180')){
        g.beginPath(); g.arc(b.x0 + 46, b.y0 + 46, 32, 0, Math.PI * 2);
        g.fillStyle = no ? '#ffd23f' : 'rgba(0,0,0,0.55)'; g.fill();
        g.strokeStyle = no ? '#fff' : '#ffd23f'; g.lineWidth = 4; g.stroke();
        if (no){ g.fillStyle = '#111'; g.font = 'bold 36px sans-serif'; g.textAlign = 'center'; g.fillText(no, b.x0 + 46, b.y0 + 48); }
      }
      g.textAlign = 'left'; g.fillStyle = '#fff'; g.font = '30px sans-serif';
      g.fillText(shortName(it.name), b.x0 + 14, b.y0 + 236);
      g.font = 'bold 26px sans-serif';
      g.fillStyle = col;
      g.fillText(scope === 'vr180' ? st : `${KIND[it.kind] || ''}　${st}`, b.x0 + 14, b.y0 + 274);
      if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, TW, TH, 20); g.stroke(); }
      continue;
    }
    const armed = armDel.id === b.it.id && performance.now() - armDel.t < 3000;
    g.fillStyle = hot || armed ? '#e04858' : 'rgba(60,20,28,0.85)';
    rr(g, armed ? b.x0 - 150 : b.x0, b.y0, armed ? b.x1 - b.x0 + 150 : b.x1 - b.x0, b.y1 - b.y0, 14); g.fill();
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.font = 'bold 30px sans-serif';
    g.fillText(armed ? 'もう一度で消す' : '×', armed ? (b.x0 - 150 + b.x1) / 2 : (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2 + 2);
  }
  g.restore();
  // スクロールの位置（右はしの細い棒）
  const mx = sc.max();
  if (mx > 0){
    const all = VIEW_H + mx, bh = Math.max(40, VIEW_H * VIEW_H / all), by = HEAD + (VIEW_H - bh) * sc.y / mx;
    g.fillStyle = 'rgba(255,255,255,0.12)'; rr(g, PW - 18, HEAD, 10, VIEW_H, 5); g.fill();
    g.fillStyle = 'rgba(160,200,255,0.8)'; rr(g, PW - 18, by, 10, bh, 5); g.fill();
  }
  for (const b of bs.filter(b => !b.grid)){
    const hot = hov.includes(b.id);
    g.fillStyle = hot ? '#3d8bff' : b.main ? '#2f6fd6' : b.icon ? '#34466a' : '#2d3a4f';
    rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.fill();
    if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.stroke(); }
    const cy = (b.y0 + b.y1) / 2, ic = b.icon ? 62 : 0;
    if (b.icon) folderIcon(g, b.x0 + 18, cy - 17, 44, 34, '#ffcd5a');
    g.fillStyle = '#fff'; g.textAlign = 'center';
    fitFont(g, b.text, b.x1 - b.x0 - 22 - ic, 34, true);
    g.fillText(b.text, (b.x0 + ic + b.x1) / 2, cy + 2);
  }
  g.textAlign = 'center'; g.fillStyle = msg ? '#fc8' : '#89a';
  const hint = msg || (mode === 'folders' ? '登録した日ごとのフォルダです。押すとその日の動画だけが並びます'
    : scope === 'vr180' && editing ? '見たい順に押すと番号がつきます・もう一度押すと外れます（フォルダをまたいでもOK）'
    : scope === 'vr180' ? '押すと見られます（一度に1本。別のを押すと入れ替わり）・もう一度押すとしまう・× を2回で消す'
    : 'つまんで上下でスクロール・押すと正面に出す（続けて選べます）・× を2回で消す');
  fitFont(g, hint, PW - 40, 26);
  g.fillText(hint, PW / 2, PH - 36);
  tex.needsUpdate = true;
}

function at(uv){
  const px = uv.x * PW, py = (1 - uv.y) * PH;
  return buttons().find(b => px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1 && (!b.grid || sc.inView(py))) || null;
}

// 押したら、読み込みを待たずにすぐ次を選べる。読み込みは選んだ順に1本ずつ、後ろで進める
//   順番待ちの動画をもう一度押すと、取り消し。出ている動画を押すと、しまう
function toggle(it){
  msg = '';
  if (editing && scope === 'vr180'){ A.vrList.toggle(it.id); draw(); return; }
  const q = queue.indexOf(it.id);
  if (q >= 0){ queue.splice(q, 1); draw(); return; }
  if (busy === it.id) return;
  if (placed.has(it.id)){ A.videoLib.unplace(it.id); placed = A.videoLib.placed(); draw(); return; }
  if (it.kind === 'vr180') queue = queue.filter(id => !everything.some(o => o.id === id && o.kind === 'vr180'));   // VR180 は一度に1本なので、待っているのは最後に選んだ物だけ
  if (it.kind === 'vr180' && A.vrList) A.vrList.stop();
  queue.push(it.id);
  draw();
  runQueue();
}
async function runQueue(){
  if (busy) return;
  while (queue.length){
    busy = queue.shift();
    draw();
    try { await A.videoLib.place(busy); }
    catch (e) { msg = '出せませんでした：' + (e && e.message ? e.message : e); }
    busy = null;
    placed = A.videoLib.placed();
    draw();
  }
}

let thumbing = false;
async function refresh(){
  try { everything = await A.videoLib.list(); } catch (e) { everything = []; msg = 'ライブラリを読めませんでした'; }
  placed = A.videoLib.placed();
  if (A.vrList && everything.length) A.vrList.prune(id => everything.some(it => it.id === id));
  all = everything.filter(inScope);
  queue = queue.filter(id => everything.some(it => it.id === id));
  rebuild();
  for (const it of all) if (it.thumb && !bitmaps.has(it.id)){
    try { bitmaps.set(it.id, await createImageBitmap(it.thumb)); } catch (e) {}
  }
  draw();
  // 見本の絵がない動画（前の版で入れたもの）は、1本ずつ作る
  if (thumbing) return;
  thumbing = true;
  const sc0 = scope;
  try {
    for (const it of folders[0].items) if (!it.thumb && !bitmaps.has(it.id) && mesh.visible && scope === sc0){
      try {
        const b = await A.videoLib.makeThumbFor(it.id);
        if (b) bitmaps.set(it.id, await createImageBitmap(b));
      } catch (e) {}
      draw();
    }
  } finally { thumbing = false; }
  if (scope !== sc0 && mesh.visible) refresh();        // 途中でもう片方のライブラリに切り替えたとき
}

function close(){ mesh.visible = false; msg = ''; editing = false; sc.stop(); }

Object.assign(panelObj, {
  click: uv => { const b = at(uv); if (b) b.act(); },
  hover: uv => { const b = at(uv); return b ? b.id : null; },
  scrollArea: uv => sc.inView((1 - uv.y) * PH) && uv.x * PW < PW - 8,
  scrollPx: px => sc.by(px),
  flingPx: v => sc.fling(v),
  scrollStop: () => sc.stop(),
  draw, close,
});
A.uiPanels.push(panelObj);

function open(like, sc1){
  editing = false;
  if (scope !== sc1){ scope = sc1; setSize(); folder = readFolder(); if (everything.length){ all = everything.filter(inScope); rebuild(); } }
  if (!(A.placeMenu && A.placeMenu(mesh))) A.showPanelAt(mesh, like);
  msg = ''; mode = 'videos'; sc.y = 0;
  refresh();
}
A.openLibrary = like => open(like, 'video');
A.openVR180Library = like => open(like, 'vr180');
A.libraryRedraw = () => { if (mesh.visible){ placed = A.videoLib.placed(); draw(); } };
A.libraryChanged = () => { if (mesh.visible) refresh(); };

// 出ている・しまってあるの表示を、ほかの操作（つかんで消すなど）に合わせる
setInterval(() => {
  if (!mesh.visible) return;
  const p = A.videoLib.placed();
  if (p.size !== placed.size || [...p].some(id => !placed.has(id))){ placed = p; scope === 'vr180' ? refresh() : draw(); }   // VR180 は「続き」の時間も読み直す
}, 1000);

// VRを出たらパネルは閉じる
renderer.xr.addEventListener('sessionend', close);

// =====================================================================
// 「ファイルから追加」：VRの中ではファイルを選ぶ画面が出せないので、いったんVRを出て選び、ボタン1つでVRに戻る
//   選んだ動画は、VRを出る直前に見ていた正面に置かれる
// =====================================================================
const ov = document.createElement('div');
ov.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(8,10,16,0.97);display:none;' +
  'flex-direction:column;align-items:center;justify-content:center;gap:28px;font-family:sans-serif;color:#fff';
const bigBtn = (text, bg) => {
  const b = document.createElement('button');
  b.textContent = text;
  b.style.cssText = `font-size:44px;padding:28px 64px;border:none;border-radius:24px;background:${bg};color:#fff;min-width:520px`;
  return b;
};
const ovMsg = document.createElement('div');
ovMsg.style.cssText = 'font-size:30px;line-height:1.6;text-align:center;max-width:90vw';
const ovPick = bigBtn('動画を選ぶ', '#2d6cdf');
const ovBack = bigBtn('VRに戻る', '#1f9d55');
const ovCancel = bigBtn('やめる', '#444');
ovCancel.style.fontSize = '30px'; ovCancel.style.padding = '18px 40px';
ov.append(ovMsg, ovPick, ovBack, ovCancel);
document.body.appendChild(ov);
let ovLoading = false;
function showOv(text){ ovMsg.textContent = text; ov.style.display = 'flex'; }
function hideOv(){ ov.style.display = 'none'; A.vrReturnPose = null; ovLoading = false; }

const rp = new THREE.Vector3(), rd = new THREE.Vector3();
function addFromVR(){
  // 今見ている正面を覚えておく（選んだ動画をそこに置くため）
  A.camera.getWorldPosition(rp);
  A.camera.getWorldDirection(rd);
  rd.y = 0;
  if (rd.lengthSq() < 1e-4) rd.set(0, 0, -1);
  A.vrReturnPose = { pos: rp.clone(), dir: rd.normalize().clone() };
  showOv('動画を選んでください。読み込みが終わったら「VRに戻る」を押すと、さっき見ていた正面に出ます。');
  const s = renderer.xr.getSession();
  const pick = () => { try { document.getElementById('videos').click(); } catch (e) {} };
  if (s) s.end().then(pick, pick); else pick();   // 選ぶ画面がすぐ出ればそれを使う。出なければ「動画を選ぶ」を押す
}
ovPick.onclick = () => document.getElementById('videos').click();
document.getElementById('videos').addEventListener('change', e => {
  if (ov.style.display !== 'flex' || !(e.target.files || []).length) return;
  ovLoading = true;
  showOv(`${e.target.files.length} 本を読み込んでいます…（終わるまで少し待ってください）`);
});
A.onVideosLoaded = n => {
  if (ov.style.display !== 'flex' || !ovLoading) return;
  ovLoading = false;
  showOv(`${n} 本を読み込みました。「VRに戻る」を押してください。続けて選ぶなら「動画を選ぶ」。`);
};
ovBack.onclick = () => {
  const btn = document.getElementById('ARButton');
  if (ovLoading){ showOv('まだ読み込み中です。終わってから押してください。'); return; }
  ov.style.display = 'none';
  if (btn) btn.click();
};
ovCancel.onclick = hideOv;
// VRに戻ったら、覚えていた正面は使い終わり
renderer.xr.addEventListener('sessionstart', () => { if (ov.style.display !== 'flex'){ A.vrReturnPose = null; ovLoading = false; } });

// =====================================================================
// 動画の一時停止：つかまずに動画を指して A（右手）・X（左手）で、止める／また動かす
//   （つかんでいるときの A・X は、今まで通り切り抜きの切り替え）
// =====================================================================
const pRay = new THREE.Raycaster(), pRot = new THREE.Matrix4(), pPrev = [false, false];
function togglePause(m){
  const v = m.userData.video;
  if (!v) return false;
  if (v.paused){ m.userData.userPaused = false; v.play().catch(() => {}); }
  else { m.userData.userPaused = true; v.pause(); }
  if (v.paused) flashIcon(m, true);      // 止めたときだけ印を出す（動き出したのは見れば分かる）
  return true;
}

// 止めた・動かしたことが分かるように、動画の上に「⏸」「▶」を少しだけ出す
const iconCv = document.createElement('canvas'); iconCv.width = iconCv.height = 128;
const iconTex = new THREE.CanvasTexture(iconCv); iconTex.colorSpace = THREE.SRGBColorSpace;
const icon = new THREE.Sprite(new THREE.SpriteMaterial({ map: iconTex, transparent: true, depthTest: false }));
icon.renderOrder = 1000; icon.scale.setScalar(0.12); icon.visible = false;
scene.add(icon);
let iconT = 0;
const bs = new THREE.Sphere(), camP = new THREE.Vector3();
function flashIcon(m, paused){
  const g = iconCv.getContext('2d');
  g.clearRect(0, 0, 128, 128);
  g.fillStyle = 'rgba(0,0,0,0.55)'; g.beginPath(); g.arc(64, 64, 60, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#fff';
  if (paused){ g.fillRect(40, 34, 16, 60); g.fillRect(72, 34, 16, 60); }
  else { g.beginPath(); g.moveTo(46, 32); g.lineTo(98, 64); g.lineTo(46, 96); g.closePath(); g.fill(); }
  iconTex.needsUpdate = true;
  if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
  bs.copy(m.geometry.boundingSphere).applyMatrix4(m.matrixWorld);
  A.camera.getWorldPosition(camP);
  icon.position.copy(bs.center).lerp(camP, 0.15);          // 動画の真ん中の少し手前
  icon.visible = true; icon.material.opacity = 1; iconT = performance.now();
}

// ---------- 手（コントローラーなし）：動画を軽くつまんですぐ離すと、止める／動かす ----------
//   つまんだまま動かせば、今まで通り動かせる。手の形を読めるように、VRに入るとき手の情報も使わせてもらう
if (navigator.xr && navigator.xr.requestSession){
  const origReq = navigator.xr.requestSession.bind(navigator.xr);
  navigator.xr.requestSession = (mode, init = {}) => {
    init.optionalFeatures = [...new Set([...(init.optionalFeatures || []), 'hand-tracking'])];
    return origReq(mode, init);
  };
}
const tap = [null, null];
[0, 1].forEach(i => {
  const c = renderer.xr.getController(i);
  c.addEventListener('connected', e => {
    const src = e.data;
    c.userData.isHand = !!(src && (src.hand || (src.profiles || []).some(p => /hand/i.test(p))));
  });
  c.addEventListener('disconnected', () => { c.userData.isHand = false; });
  // つかむ処理（xr.js）のあとに呼ばれる
  c.addEventListener('selectstart', () => {
    const m = c.userData.held;
    tap[i] = null;
    if (!c.userData.isHand || !m || !m.userData.video) return;
    m.updateMatrixWorld(true);
    tap[i] = { m, t: performance.now(), mat: m.matrixWorld.clone(), pos: new THREE.Vector3().setFromMatrixPosition(m.matrixWorld) };
  });
  // 離す処理（xr.js）のあとに呼ばれる
  c.addEventListener('selectend', () => {
    const tp = tap[i];
    tap[i] = null;
    if (!tp || A.twoHand || !A.photos.includes(tp.m)) return;
    const m = tp.m;
    m.updateMatrixWorld(true);
    const moved = new THREE.Vector3().setFromMatrixPosition(m.matrixWorld).distanceTo(tp.pos);
    if (performance.now() - tp.t > 350 || moved > 0.03) return;   // 長くつまんだ・動かした → ふつうの移動
    tp.mat.decompose(m.position, m.quaternion, m.scale);          // 壁に吸い付いたりしないよう、元の場所に戻す
    m.updateMatrixWorld(true);
    togglePause(m);
  });
});
// 動画も写真と同じく、離れても・斜めから見てもくっきり見えるようにする
//   （縮小版を毎コマ作って、なめらかに縮める＋斜めでもぼやけにくくする。Questの負担は少し増える）
function sharpen(m){
  const t = m.material.uniforms.map.value;
  if (!t || !t.isVideoTexture || t.userData.sharp) return;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.anisotropy = A.ANISO || 1;
  t.userData.sharp = true;
  t.needsUpdate = true;
}
const prevRender = renderer.render.bind(renderer);
renderer.render = (s, cam) => {
  for (const m of A.photos) if (m.userData.video) sharpen(m);
  if (icon.visible){                                          // 「⏸」「▶」は1秒ほどで消す
    const k = (performance.now() - iconT) / 1000;
    if (k > 1) icon.visible = false; else icon.material.opacity = Math.min(1, 2.5 * (1 - k));
  }
  if (renderer.xr.isPresenting){
    [0, 1].forEach(i => {
      const c = renderer.xr.getController(i), gp = c.userData.gamepad;
      const now = !!(gp && gp.buttons[4] && gp.buttons[4].pressed);
      const edge = now && !pPrev[i];
      pPrev[i] = now;
      if (!edge || c.userData.held) return;
      pRot.extractRotation(c.matrixWorld);
      pRay.ray.origin.setFromMatrixPosition(c.matrixWorld);
      pRay.ray.direction.set(0, 0, -1).applyMatrix4(pRot);
      const hit = pRay.intersectObjects(A.photos, false)[0];
      // 動画を指していれば、その動画を止める／動かす。何も指していないときは、VR180 を止める／動かす（止めるとシークバーが出る）
      const done = hit ? togglePause(hit.object) : !!(A.vr180Toggle && A.vr180Toggle());
      if (done){
        try { const h = gp.hapticActuators; h && h[0] && h[0].pulse(0.4, 40); } catch (e) {}
      }
    });
  }
  prevRender(s, cam);
};
// VRに入り直したとき、ほかの動画は再生し直すが、自分で止めた動画は止めたままにする
renderer.xr.addEventListener('sessionstart', () => {
  for (const m of A.photos) if (m.userData.userPaused && m.userData.video) m.userData.video.pause();
});
