// vrseek.js — VR180 のシークバー（一時停止したときだけ出る）
//
//   ・VR180 を自分で一時停止したときだけ、目の前に大きなシークバーが出る。再生すると消える（ふだんは邪魔にならない）
//       止め方：手のひらを顔に向けて出るボタンの「⏸」を、もう片方の人差し指で触る
//               コントローラーなら、何も指さずに A（右手）か X（左手）
//   ・バーは太く、黄色で目立つようにしてある。今の時間と全体の長さも大きく出す
//   ・バーの動かし方
//       素手：バーを人差し指で直接触って、そのまま横になぞる（指についてくる）
//             または、光線でバーを指してつまみ、つまんだまま手を横に動かす
//       コントローラー：バーを指してトリガーを引いたまま、横に動かす
//     動かしている間は、その場面の絵がすぐ見える。指を離すとそこから
//   ・下のボタン：−1分 / −10秒 / ▶ 再生 / +10秒 / +1分
//   ・いちばん下のボタン：傾き・向き・大きさ・距離感を元に戻す（10秒以内にもう一度押すと取り消し：video.js）
//   ・プレイリストをつづけて再生しているときは、上に「前の動画」「次の動画」も出る（vrlist.js）
//   ・歯車でメニューを閉じるとバーも消える（止めたまま）。もう一度「⏸」ボタンで再生
import * as THREE from 'three';
const A = window.APP;
const { scene, renderer } = A;
const camera = A.camera;

const PW = 1800, PH = 730;
const W = 0.9;                                    // 横 90cm
const cv = document.createElement('canvas'); cv.width = PW; cv.height = PH;
const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
const mesh = new THREE.Mesh(new THREE.PlaneGeometry(W, W * PH / PW),
  new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
mesh.renderOrder = 1001;
mesh.visible = false;
scene.add(mesh);

// バーの位置（キャンバスのピクセル）
const BX0 = 110, BX1 = PW - 110, BY = 250;        // 線の左端・右端・高さ
const HIT_Y0 = 170, HIT_Y1 = 340;                 // ここをつまむ・触るとバーを動かす（見た目より広め）
const BTN_Y0 = 400, BTN_Y1 = 560;
const BTNS = [
  { id: 'b60', text: '−1分', d: -60 },
  { id: 'b10', text: '−10秒', d: -10 },
  { id: 'play', text: '▶  再生', play: true },
  { id: 'f10', text: '+10秒', d: 10 },
  { id: 'f60', text: '+1分', d: 60 },
];
(() => {
  const gap = 24, w = (PW - 80 - gap * (BTNS.length - 1)) / BTNS.length;
  BTNS.forEach((b, k) => {
    const ww = b.play ? w * 1.0 : w;
    b.x0 = 40 + k * (w + gap); b.x1 = b.x0 + ww;
  });
})();

const RB = { x0: 480, x1: PW - 480, y0: 588, y1: 696 };       // 元に戻すボタン
const LIST_BTNS = [{ id: 'lprev', text: '⏮ 前へ', x0: 430, x1: 650 }, { id: 'lnext', text: '次へ ⏭', x0: 670, x1: 890 }];
const LB_Y0 = 40, LB_Y1 = 146;
const listOn = () => !!(A.vrList && A.vrList.playing());
const panelObj = { mesh, hoverIds: [null, null], dragTop: 0, ph: PH };
let userPaused = false;
let dragT = null;              // なぞっている間の時間（秒）
let lastSeek = 0;
const video = () => (A.vr180Video ? A.vr180Video() : null);

const fmt = t => {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
};
function rr(g, x, y, w, h, r){
  g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}

function draw(){
  const v = video();
  const g = cv.getContext('2d');
  g.clearRect(0, 0, PW, PH);
  g.fillStyle = 'rgba(12,14,20,0.92)'; rr(g, 0, 0, PW, PH, 48); g.fill();
  g.strokeStyle = '#ffd23f'; g.lineWidth = 8; rr(g, 4, 4, PW - 8, PH - 8, 46); g.stroke();
  const dur = v && isFinite(v.duration) ? v.duration : 0;
  const t = dragT != null ? dragT : (v ? v.currentTime : 0);
  // 時間
  g.textBaseline = 'middle';
  g.fillStyle = '#ffd23f'; g.font = 'bold 44px sans-serif'; g.textAlign = 'left';
  g.fillText('⏸ 一時停止中', 60, 92);
  g.fillStyle = '#fff'; g.font = 'bold 96px sans-serif'; g.textAlign = 'right';
  g.fillText(`${fmt(t)} / ${fmt(dur)}`, PW - 60, 100);
  if (listOn()) for (const b of LIST_BTNS){
    const on = (panelObj.hoverIds || []).includes(b.id) || pokeHot === b.id;
    g.fillStyle = on ? '#4a5a78' : '#2a3448'; rr(g, b.x0, LB_Y0, b.x1 - b.x0, LB_Y1 - LB_Y0, 24); g.fill();
    g.fillStyle = '#fff'; g.font = 'bold 48px sans-serif'; g.textAlign = 'center';
    g.fillText(b.text, (b.x0 + b.x1) / 2, (LB_Y0 + LB_Y1) / 2 + 4);
  }
  // バー
  const f = dur ? Math.min(1, Math.max(0, t / dur)) : 0;
  const x = BX0 + (BX1 - BX0) * f;
  const hot = (panelObj.hoverIds || []).includes('bar') || dragT != null;
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(255,255,255,0.28)'; g.lineWidth = hot ? 56 : 46;
  g.beginPath(); g.moveTo(BX0, BY); g.lineTo(BX1, BY); g.stroke();
  g.strokeStyle = '#ffd23f';
  g.beginPath(); g.moveTo(BX0, BY); g.lineTo(Math.max(BX0 + 1, x), BY); g.stroke();
  // 1分ごとの目盛り（長い動画で場所の見当がつくように）
  if (dur > 90){
    const step = dur > 1800 ? 300 : 60;
    g.fillStyle = 'rgba(0,0,0,0.45)';
    for (let s = step; s < dur; s += step){ const xx = BX0 + (BX1 - BX0) * s / dur; g.fillRect(xx - 3, BY - 20, 6, 40); }
  }
  // つまみ
  g.fillStyle = '#fff'; g.beginPath(); g.arc(x, BY, hot ? 58 : 50, 0, Math.PI * 2); g.fill();
  g.strokeStyle = '#ffd23f'; g.lineWidth = 12; g.stroke();
  // ボタン
  for (const b of BTNS){
    const on = (panelObj.hoverIds || []).includes(b.id) || pokeHot === b.id;
    g.fillStyle = b.play ? (on ? '#ffe27a' : '#ffd23f') : (on ? '#4a5a78' : '#2a3448');
    rr(g, b.x0, BTN_Y0, b.x1 - b.x0, BTN_Y1 - BTN_Y0, 28); g.fill();
    g.fillStyle = b.play ? '#111' : '#fff'; g.font = 'bold 64px sans-serif'; g.textAlign = 'center';
    g.fillText(b.text, (b.x0 + b.x1) / 2, (BTN_Y0 + BTN_Y1) / 2 + 4);
  }
  // 傾き・向き・大きさを元に戻す
  const un = !!(A.vr180CanUndo && A.vr180CanUndo()), ron = (panelObj.hoverIds || []).includes('reset') || pokeHot === 'reset';
  g.fillStyle = ron ? '#4a5a78' : '#2a3448'; rr(g, RB.x0, RB.y0, RB.x1 - RB.x0, RB.y1 - RB.y0, 28); g.fill();
  g.fillStyle = un ? '#ffd23f' : '#fff'; g.font = 'bold 48px sans-serif'; g.textAlign = 'center';
  g.fillText(un ? '↶ リセットを取り消す' : '⟲ 傾き・向き・大きさをリセット', (RB.x0 + RB.x1) / 2, (RB.y0 + RB.y1) / 2 + 4);
  tex.needsUpdate = true;
}

// uv（0〜1）→ キャンバスのピクセル
const px = uv => [uv.x * PW, (1 - uv.y) * PH];
function at(uv){
  const [x, y] = px(uv);
  if (y >= HIT_Y0 && y <= HIT_Y1 && x >= BX0 - 70 && x <= BX1 + 70) return 'bar';
  if (y >= BTN_Y0 && y <= BTN_Y1) for (const b of BTNS) if (x >= b.x0 && x <= b.x1) return b.id;
  if (x >= RB.x0 && x <= RB.x1 && y >= RB.y0 && y <= RB.y1) return 'reset';
  if (listOn() && y >= LB_Y0 && y <= LB_Y1) for (const b of LIST_BTNS) if (x >= b.x0 && x <= b.x1) return b.id;
  return null;
}
function timeAtX(x){
  const v = video();
  const dur = v && isFinite(v.duration) ? v.duration : 0;
  return dur * Math.min(1, Math.max(0, (x - BX0) / (BX1 - BX0)));
}
// なぞっている間：絵はすぐ変える（ただし重くならないよう 0.15秒に1回まで）
function seekTo(t, final){
  const v = video();
  if (!v) return;
  dragT = final ? null : t;
  const now = performance.now();
  if (final || now - lastSeek > 150){
    lastSeek = now;
    try { if (!final && v.fastSeek) v.fastSeek(t); else v.currentTime = t; } catch (e) {}
  }
  draw();
}
function press(id){
  const v = video();
  if (!v) return;
  if (id === 'reset'){ A.resetVR180 && A.resetVR180(); draw(); return; }
  if (id === 'lprev' || id === 'lnext'){ userPaused = false; close(); if (id === 'lnext') A.vrList.next(); else A.vrList.prev(); return; }
  const b = BTNS.find(q => q.id === id);
  if (!b) return;
  if (b.play){ resume(); return; }
  const dur = isFinite(v.duration) ? v.duration : 0;
  seekTo(Math.min(Math.max(0, dur - 0.1), Math.max(0, v.currentTime + b.d)), true);
}

// 目の前に出す：少し下・70cm先。顔に向ける
const eye = new THREE.Vector3(), fwd = new THREE.Vector3();
function place(){
  camera.getWorldPosition(eye);
  camera.getWorldDirection(fwd);
  fwd.y = 0;
  if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, -1);
  fwd.normalize();
  mesh.position.copy(eye).addScaledVector(fwd, 0.7);
  mesh.position.y = eye.y - 0.28;
  mesh.lookAt(eye);
}
function show(){ place(); mesh.visible = true; draw(); }
function close(){ mesh.visible = false; dragT = null; if (A.saveVR180Pos) A.saveVR180Pos(); }

function pause(){
  const v = video();
  if (!v) return false;
  v.pause();
  userPaused = true;
  show();
  A.note && A.note('VR180を一時停止しました（バーをなぞると好きな場所に動かせます）');
  return true;
}
function resume(){
  const v = video();
  if (!v) return false;
  if (dragT != null){ const t = dragT; seekTo(t, true); }
  userPaused = false;
  close();
  v.muted = false;
  v.play().catch(() => { v.muted = true; v.play().catch(() => {}); });
  return true;
}
A.vr180Toggle = () => {
  const v = video();
  if (!v) return false;
  return v.paused ? resume() : pause();
};
A.vr180Paused = () => { const v = video(); return !!(v && v.paused && userPaused); };

Object.assign(panelObj, {
  click: uv => { const id = at(uv); if (id && id !== 'bar') press(id); },
  hover: uv => at(uv),
  // バーをつまんだまま横に動かす（xr.js が呼ぶ）
  dragArea: uv => at(uv) === 'bar',
  dragMove: uv => seekTo(timeAtX(px(uv)[0]), false),
  dragEnd: () => { if (dragT != null) seekTo(dragT, true); },
  draw, close,
});
A.uiPanels.push(panelObj);

// ---------- 素手：人差し指でバーやボタンを直接触る ----------
const tipL = new THREE.Vector3();
const poke = [{ on: false, id: null }, { on: false, id: null }];
let pokeHot = null;
const PW_M = W, PH_M = W * PH / PW;
function updatePoke(){
  if (!mesh.visible || !A.handJoint) return;
  let hotNow = null;
  for (let i = 0; i < 2; i++){
    const tip = A.handJoint(i, 'index-finger-tip');
    const st = poke[i];
    if (!tip){ if (st.on && st.id === 'bar') seekTo(dragT != null ? dragT : 0, true); st.on = false; st.id = null; continue; }
    tipL.copy(tip);
    mesh.worldToLocal(tipL);
    const uv = { x: tipL.x / PW_M + 0.5, y: tipL.y / PH_M + 0.5 };
    const inside = uv.x > -0.02 && uv.x < 1.02 && uv.y > -0.02 && uv.y < 1.02;
    const id = inside ? at(uv) : null;
    if (inside && Math.abs(tipL.z) < 0.06 && id) hotNow = id;
    const touching = inside && tipL.z < 0.012 && tipL.z > -0.05;     // 面に触れた（少し押し込んでもよい）
    if (!st.on && touching && id){
      st.on = true; st.id = id;
      if (id === 'bar') seekTo(timeAtX(px(uv)[0]), false);
      else press(id);
    } else if (st.on){
      if (st.id === 'bar'){
        if (tipL.z < 0.03 && tipL.z > -0.08) seekTo(timeAtX(px(uv)[0]), false);   // なぞっている間はついてくる
        else { st.on = false; st.id = null; if (dragT != null) seekTo(dragT, true); }
      } else if (tipL.z > 0.025){ st.on = false; st.id = null; }       // 指を離したら、次に押せるように
    }
  }
  if (hotNow !== pokeHot){ pokeHot = hotNow; draw(); }
}

// 時間の表示を動かす（止まっていても、読み込みが終わると絵が変わるので 0.25秒ごとに描き直す）
let acc = 0, lastV = null;
A.frameHooks.push(dt => {
  const v = video();
  if (v !== lastV){ lastV = v; userPaused = false; if (mesh.visible) close(); }      // 動画が入れ替わった
  if (mesh.visible && (!v || !renderer.xr.isPresenting)){ close(); userPaused = false; return; }
  if (!mesh.visible) return;
  updatePoke();
  acc += dt || 0.016;
  if (acc > 0.25){ acc = 0; draw(); }
});
// VRを出たらバーはしまう（止めたことは忘れる）
renderer.xr.addEventListener('sessionend', () => { close(); userPaused = false; });
