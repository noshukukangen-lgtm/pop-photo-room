// rooms.js — 「部屋」の切り替え
//   写真・動画・立体人物の置き方を、部屋ごとに分けて保存しておき、切り替えて使う（リビング用・寝室用など）
//   ・VRの中：調整パネル →「部屋」ページ →「部屋：○○」の「切り替え・追加」で、部屋の一覧が出る
//     押すとその部屋に切り替え。「新しい部屋」で空の部屋を作ってすぐ切り替え。× を2回でその部屋を消す
//     写真をつかんだまま別の部屋を押すと、その写真を新しい部屋に持っていける
//   ・VRを出た画面：上の「部屋」で選ぶ・新しい部屋・名前を変える・この部屋を消す
//   保存のしくみ（部屋ごとの写真・目印）は storage.js、立体人物は splat.js
import * as THREE from 'three';

const A = window.APP;
const { $, scene, renderer } = A;

// =====================================================================
// VRの中の「部屋」パネル
// =====================================================================
const PW = 1024, HEAD = 110, COLS = 2, ROWS = 3, PER = COLS * ROWS, GAP = 12;
const TW = (PW - 48 - GAP * (COLS - 1)) / COLS, TH = 180;
const FOOT_Y = HEAD + ROWS * (TH + GAP) + 6, FOOT_H = 84, PH = FOOT_Y + FOOT_H + 70;

const cv = document.createElement('canvas'); cv.width = PW; cv.height = PH;
const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
const W = 0.62;
const mesh = new THREE.Mesh(new THREE.PlaneGeometry(W, W * PH / PW),
  new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
mesh.renderOrder = 999;
mesh.visible = false;
scene.add(mesh);

const panelObj = { mesh, hoverIds: [null, null], dragTop: HEAD / PH };
let page = 0, msg = '', busy = null, stats = {}, armDel = { id: null, t: 0 };
const thumbs = new Map();   // 部屋 → { pid, bm }（見本の絵）

function rr(g, x, y, w, h, r){
  g.beginPath();
  g.moveTo(x+r, y); g.arcTo(x+w, y, x+w, y+h, r); g.arcTo(x+w, y+h, x, y+h, r);
  g.arcTo(x, y+h, x, y, r); g.arcTo(x, y, x+w, y, r); g.closePath();
}
const cut = (s, n) => s.length > n ? s.slice(0, n - 1) + '…' : s;
const armed = id => armDel.id === id && performance.now() - armDel.t < 3000;
const heldSomething = () => [0, 1].some(i => renderer.xr.getController(i).userData.held);

// 部屋ごとの枚数（今の部屋は、今出ている数）
function countOf(id){
  if (id === A.curRoom) return { photos: A.photos.length, people: (A.people || []).length };
  return stats[id] || { photos: 0, people: 0 };
}

function buttons(){
  const list = [], rooms = A.rooms;
  const pages = Math.max(1, Math.ceil(rooms.length / PER));
  page = Math.min(page, pages - 1);
  rooms.slice(page * PER, page * PER + PER).forEach((r, k) => {
    const x0 = 24 + (k % COLS) * (TW + GAP), y0 = HEAD + Math.floor(k / COLS) * (TH + GAP);
    if (rooms.length > 1){
      // × は先に（タイルより優先）。2回押すと、その部屋と中の写真を消す
      list.push({ id: 'del-' + r.id, x0: x0 + TW - 72, x1: x0 + TW - 8, y0: y0 + 8, y1: y0 + 64, del: true, r,
        act: () => {
          if (busy) return;
          if (armed(r.id)){
            armDel = { id: null, t: 0 };
            busy = r.id; msg = `「${r.name}」を消しています…`; draw();
            A.deleteRoom(r.id).then(ok => { msg = ok ? `「${r.name}」を消しました` : '消せませんでした'; })
              .finally(() => { busy = null; refresh(); });
          } else { armDel = { id: r.id, t: performance.now() }; setTimeout(draw, 3100); }
          draw();
        } });
    }
    list.push({ id: 'tile-' + r.id, x0, x1: x0 + TW, y0, y1: y0 + TH, tile: true, r, act: () => pick(r) });
  });
  const fy0 = FOOT_Y + 8, fy1 = FOOT_Y + FOOT_H - 8;
  list.push({ id: 'prev', x0: 24, x1: 164, y0: fy0, y1: fy1, text: '◀', act: () => { if (page > 0){ page--; draw(); } } });
  list.push({ id: 'next', x0: 178, x1: 318, y0: fy0, y1: fy1, text: '▶', act: () => { if (page < pages - 1){ page++; draw(); } } });
  list.push({ id: 'new', x0: 332, x1: 716, y0: fy0, y1: fy1, text: '＋ 新しい部屋', act: addNew });
  list.push({ id: 'close', x0: 730, x1: 1000, y0: fy0, y1: fy1, text: '閉じる', act: close });
  return list;
}

function draw(){
  const g = cv.getContext('2d');
  g.clearRect(0, 0, PW, PH);
  g.fillStyle = 'rgba(18,22,30,0.94)'; rr(g, 0, 0, PW, PH, 40); g.fill();
  g.textBaseline = 'middle';
  g.fillStyle = '#fff'; g.font = 'bold 50px sans-serif'; g.textAlign = 'left';
  g.fillText('部屋の切り替え', 36, HEAD / 2 + 4);
  const pages = Math.max(1, Math.ceil(A.rooms.length / PER));
  g.fillStyle = '#8ab'; g.font = '30px sans-serif'; g.textAlign = 'right';
  g.fillText(`${A.rooms.length} 部屋・${page + 1} / ${pages}`, PW - 32, HEAD / 2 + 4);
  const hov = panelObj.hoverIds || [];
  if (A.drawGrabber) A.drawGrabber(g, PW, HEAD, hov.includes('drag'));
  const bs = buttons();
  for (const b of [...bs.filter(b => b.tile), ...bs.filter(b => !b.tile)]){
    const hot = hov.includes(b.id);
    if (b.tile){
      const r = b.r, on = r.id === A.curRoom, c = countOf(r.id);
      g.fillStyle = on ? '#1f4a7a' : '#2a3242';
      rr(g, b.x0, b.y0, TW, TH, 20); g.fill();
      if (on){ g.strokeStyle = '#7cf'; g.lineWidth = 4; rr(g, b.x0 + 2, b.y0 + 2, TW - 4, TH - 4, 18); g.stroke(); }
      // 見本の絵（その部屋の最初の写真）
      const ax = b.x0 + 12, ay = b.y0 + 12, as = TH - 24;
      g.fillStyle = '#111'; rr(g, ax, ay, as, as, 12); g.fill();
      const t = thumbs.get(r.id);
      if (t && t.bm){
        const k = Math.min(as / t.bm.width, as / t.bm.height), w = t.bm.width * k, h = t.bm.height * k;
        g.drawImage(t.bm, ax + (as - w) / 2, ay + (as - h) / 2, w, h);
      } else {
        g.fillStyle = '#556'; g.font = '26px sans-serif'; g.textAlign = 'center';
        g.fillText(c.photos ? '…' : '空', ax + as / 2, ay + as / 2);
      }
      const tx = ax + as + 18;
      g.textAlign = 'left'; g.fillStyle = '#fff'; g.font = 'bold 36px sans-serif';
      g.fillText(cut(r.name, 9), tx, b.y0 + 46);
      g.fillStyle = '#bcd'; g.font = '28px sans-serif';
      g.fillText(`写真・動画 ${c.photos}` + (c.people ? `・人物 ${c.people}` : ''), tx, b.y0 + 100);
      g.font = 'bold 26px sans-serif';
      g.fillStyle = on ? '#7cf' : '#99a';
      g.fillText(busy === r.id ? '切り替え中…' : on ? '● 今の部屋' : '押すと切り替え', tx, b.y0 + 146);
      if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, TW, TH, 20); g.stroke(); }
      continue;
    }
    if (b.del){
      const am = armed(b.r.id), ex = am ? 230 : 0;
      g.fillStyle = hot || am ? '#e04858' : 'rgba(60,20,28,0.85)';
      rr(g, b.x0 - ex, b.y0, b.x1 - b.x0 + ex, b.y1 - b.y0, 14); g.fill();
      g.fillStyle = '#fff'; g.textAlign = 'center'; g.font = 'bold 28px sans-serif';
      g.fillText(am ? 'もう一度で部屋ごと消す' : '×', (b.x0 - ex + b.x1) / 2, (b.y0 + b.y1) / 2 + 2);
      continue;
    }
    g.fillStyle = hot ? '#3d8bff' : '#2d3a4f';
    rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.fill();
    if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.stroke(); }
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.font = 'bold 34px sans-serif';
    g.fillText(b.text, (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2 + 2);
  }
  g.textAlign = 'center'; g.font = '25px sans-serif'; g.fillStyle = msg ? '#fc8' : '#89a';
  g.fillText(msg || (heldSomething()
      ? 'つかんでいる物は、押した部屋に持っていきます'
      : '押すと切り替え・つかんだまま押すと持っていける・名前はVRを出た画面で'),
    PW / 2, FOOT_Y + FOOT_H + 34);
  tex.needsUpdate = true;
}

function at(uv){
  const px = uv.x * PW, py = (1 - uv.y) * PH;
  return buttons().find(b => px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1) || null;
}

async function pick(r){
  if (busy || r.id === A.curRoom) return;
  busy = r.id; msg = ''; draw();
  const ok = await A.switchRoom(r.id);
  busy = null;
  msg = ok ? `「${r.name}」に切り替えました` : '切り替えられませんでした';
  refresh();
}

async function addNew(){
  if (busy) return;
  const id = A.addRoom();
  const r = A.rooms.find(q => q.id === id);
  page = Math.floor((A.rooms.length - 1) / PER);
  busy = id; draw();
  const ok = await A.switchRoom(id);
  busy = null;
  msg = ok ? `空の「${r.name}」を作って切り替えました。写真を置くとこの部屋に入ります` : '切り替えられませんでした';
  refresh();
}

// 枚数と見本の絵を読み直す
async function refresh(){
  try { stats = await A.roomStats(); } catch (e) { stats = {}; }
  for (const r of A.rooms){
    const f = stats[r.id] && stats[r.id].first;
    const t = thumbs.get(r.id);
    if (!f){ if (t && t.bm && t.bm.close) t.bm.close(); thumbs.delete(r.id); continue; }
    if (t && t.pid === f.id) continue;
    try {
      let bm;
      try { bm = await createImageBitmap(f.photo, { resizeWidth: 200, resizeQuality: 'medium' }); }
      catch (e) { bm = await createImageBitmap(f.photo); }
      if (t && t.bm && t.bm.close) t.bm.close();
      thumbs.set(r.id, { pid: f.id, bm });
    } catch (e) {}
  }
  for (const k of [...thumbs.keys()]) if (!A.rooms.some(r => r.id === k)) thumbs.delete(k);
  draw();
  syncHtml();
}

function close(){ mesh.visible = false; msg = ''; armDel = { id: null, t: 0 }; }

Object.assign(panelObj, {
  click: uv => { const b = at(uv); if (b) b.act(); },
  hover: uv => { const b = at(uv); return b ? b.id : null; },
  draw, close,
});
A.uiPanels.push(panelObj);

A.openRooms = like => {
  if (!(A.placeMenu && A.placeMenu(mesh))) A.showPanelAt(mesh, like);
  msg = '';
  page = Math.floor(Math.max(0, A.rooms.findIndex(r => r.id === A.curRoom)) / PER);
  draw();
  refresh();
};

// つかんでいる・いないで、下の説明を変える
let lastHeld = false;
setInterval(() => {
  if (!mesh.visible) return;
  const h = heldSomething();
  if (h !== lastHeld){ lastHeld = h; draw(); }
}, 300);
renderer.xr.addEventListener('sessionend', close);

// =====================================================================
// VRを出た画面の「部屋」：選ぶ・新しい部屋・名前を変える・この部屋を消す
// =====================================================================
const sel = $('roomSel');
function syncHtml(){
  if (!sel) return;
  sel.innerHTML = '';
  for (const r of A.rooms){
    const c = countOf(r.id);
    const op = document.createElement('option');
    op.value = r.id;
    op.textContent = `${r.name}（${c.photos} 枚` + (c.people ? `・人物 ${c.people}` : '') + '）';
    sel.appendChild(op);
  }
  sel.value = A.curRoom;
  sel.disabled = A.isSwitchingRoom && A.isSwitchingRoom();
  const del = $('roomDel');
  if (del) del.disabled = A.rooms.length <= 1;
}
A.onRoomsChanged = () => { syncHtml(); if (mesh.visible) draw(); };

if (sel){
  sel.addEventListener('change', async () => {
    const id = sel.value;
    sel.disabled = true;
    await A.switchRoom(id);
    refresh();
  });
  $('roomNew').onclick = async () => {
    let k = A.rooms.length + 1;
    while (A.rooms.some(r => r.name === '部屋' + k)) k++;
    const name = prompt('新しい部屋の名前（例：リビング、寝室）', '部屋' + k);
    if (name === null) return;
    const id = A.addRoom(name);
    await A.switchRoom(id);
    refresh();
  };
  $('roomRename').onclick = () => {
    const name = prompt('この部屋の新しい名前', A.roomName(A.curRoom));
    if (name !== null && A.renameRoom(A.curRoom, name)) refresh();
  };
  $('roomDel').onclick = async () => {
    if (A.rooms.length <= 1) return;
    const c = countOf(A.curRoom);
    if (!confirm(`「${A.roomName(A.curRoom)}」を消しますか？\nこの部屋に置いた写真・動画 ${c.photos} 枚` +
      (c.people ? `と立体人物 ${c.people} 人` : '') + 'も消えます（動画ライブラリの動画は残ります）。')) return;
    await A.deleteRoom(A.curRoom);
    refresh();
  };
}
// 写真が増えた・減ったときに枚数の表示を合わせる
let lastCount = -1;
setInterval(() => {
  const n = A.photos.length * 1000 + (A.people || []).length;
  if (n !== lastCount){ lastCount = n; syncHtml(); }
}, 1500);
refresh();
