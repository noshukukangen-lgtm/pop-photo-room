// library.js — VRの中の「動画ライブラリ」パネル
//   これまでに読み込んだ動画が並ぶ。押すと自分の正面に出る／もう一度押すとしまう（ライブラリには残る）
//   右上の × を2回押すと、ライブラリからも消す。「ファイルから追加」で、VRの中から新しい動画を選べる
import * as THREE from 'three';

const A = window.APP;
const { scene, renderer } = A;

const PW = 1024, HEAD = 110, TW = 316, TH = 300, GAP = 12, COLS = 3, ROWS = 2, PER = COLS * ROWS;
const FOOT_Y = HEAD + ROWS * (TH + GAP) + 6, FOOT_H = 84, PH = FOOT_Y + FOOT_H + 70;
const KIND = { dv: '立体', loop: 'ループ', vr180: 'VR180' };

const cv = document.createElement('canvas'); cv.width = PW; cv.height = PH;
const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
const W = 0.62;
const mesh = new THREE.Mesh(new THREE.PlaneGeometry(W, W * PH / PW),
  new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
mesh.renderOrder = 999;
mesh.visible = false;
scene.add(mesh);

let items = [], placed = new Set(), page = 0, busy = null, msg = '', armDel = { id: null, t: 0 };
const bitmaps = new Map();
const panelObj = { mesh, hoverIds: [null, null], dragTop: HEAD / PH };   // dragTop：上から何割までをつかむと移動できるか

function rr(g, x, y, w, h, r){
  g.beginPath();
  g.moveTo(x+r, y); g.arcTo(x+w, y, x+w, y+h, r); g.arcTo(x+w, y+h, x, y+h, r);
  g.arcTo(x, y+h, x, y, r); g.arcTo(x, y, x+w, y, r); g.closePath();
}
const shortName = n => {
  n = (n || '').replace(/\.[^.]+$/, '').replace(/_(loop_3d|loop|full|3d|vr180_packed|vr180)$/i, '');
  return n.length > 13 ? n.slice(0, 12) + '…' : (n || '（名前なし）');
};

function buttons(){
  const list = [];
  const pages = Math.max(1, Math.ceil(items.length / PER));
  page = Math.min(page, pages - 1);
  items.slice(page * PER, page * PER + PER).forEach((it, k) => {
    const x0 = 24 + (k % COLS) * (TW + GAP), y0 = HEAD + Math.floor(k / COLS) * (TH + GAP);
    // × は先に（タイルより優先）
    list.push({ id: 'del-' + it.id, x0: x0 + TW - 70, x1: x0 + TW - 6, y0: y0 + 6, y1: y0 + 62, del: true, it,
      act: () => {
        if (armDel.id === it.id && performance.now() - armDel.t < 3000){
          armDel = { id: null, t: 0 };
          A.videoLib.remove(it.id).then(refresh).catch(e => { msg = '消せませんでした：' + (e.message || e); draw(); });
        } else { armDel = { id: it.id, t: performance.now() }; setTimeout(draw, 3100); }
        draw();
      } });
    list.push({ id: 'tile-' + it.id, x0, x1: x0 + TW, y0, y1: y0 + TH, tile: true, it, act: () => toggle(it) });
  });
  const fy0 = FOOT_Y + 8, fy1 = FOOT_Y + FOOT_H - 8;
  list.push({ id: 'prev', x0: 24, x1: 164, y0: fy0, y1: fy1, text: '◀', act: () => { if (page > 0){ page--; draw(); } } });
  list.push({ id: 'next', x0: 178, x1: 318, y0: fy0, y1: fy1, text: '▶', act: () => { if (page < pages - 1){ page++; draw(); } } });
  list.push({ id: 'file', x0: 332, x1: 716, y0: fy0, y1: fy1, text: 'ファイルから追加', act: addFromVR });
  list.push({ id: 'close', x0: 730, x1: 1000, y0: fy0, y1: fy1, text: '閉じる', act: close });
  return list;
}

function draw(){
  const g = cv.getContext('2d');
  g.clearRect(0, 0, PW, PH);
  g.fillStyle = 'rgba(18,22,30,0.94)'; rr(g, 0, 0, PW, PH, 40); g.fill();
  g.textBaseline = 'middle';
  g.fillStyle = '#fff'; g.font = 'bold 50px sans-serif'; g.textAlign = 'left';
  g.fillText('動画ライブラリ', 36, HEAD / 2 + 4);
  const pages = Math.max(1, Math.ceil(items.length / PER));
  g.fillStyle = '#8ab'; g.font = '30px sans-serif'; g.textAlign = 'right';
  g.fillText(`${items.length} 本・${page + 1} / ${pages}`, PW - 32, HEAD / 2 + 4);
  const hov = panelObj.hoverIds || [];
  if (A.drawGrabber) A.drawGrabber(g, PW, HEAD, hov.includes('drag'));   // 上の帯をつかむと移動できる
  const bs = buttons();
  if (!items.length){
    g.fillStyle = '#ccd'; g.font = '34px sans-serif'; g.textAlign = 'center';
    g.fillText('まだ動画がありません', PW / 2, HEAD + 220);
    g.font = '28px sans-serif';
    g.fillText('下の「ファイルから追加」か、VRを出た画面で動画を選んでください', PW / 2, HEAD + 280);
  }
  // タイルを先に描いて、その上に × を描く
  for (const b of [...bs.filter(b => b.tile), ...bs.filter(b => !b.tile)]){
    const hot = hov.includes(b.id);
    if (b.tile){
      const it = b.it, on = placed.has(it.id);
      g.fillStyle = on ? '#1f4a7a' : '#2a3242';
      rr(g, b.x0, b.y0, TW, TH, 20); g.fill();
      // 見本の絵
      const bm = bitmaps.get(it.id), ax = b.x0 + 10, ay = b.y0 + 10, aw = TW - 20, ah = 200;
      g.fillStyle = '#111'; rr(g, ax, ay, aw, ah, 12); g.fill();
      if (bm){
        const k = Math.min(aw / bm.width, ah / bm.height), w = bm.width * k, h = bm.height * k;
        g.drawImage(bm, ax + (aw - w) / 2, ay + (ah - h) / 2, w, h);
      } else {
        g.fillStyle = '#667'; g.font = '26px sans-serif'; g.textAlign = 'center';
        g.fillText('見本を作成中…', ax + aw / 2, ay + ah / 2);
      }
      g.textAlign = 'left'; g.fillStyle = '#fff'; g.font = '30px sans-serif';
      g.fillText(shortName(it.name), b.x0 + 14, b.y0 + 236);
      g.font = 'bold 26px sans-serif';
      g.fillStyle = on ? '#7cf' : '#99a';
      const st = busy === it.id ? '読み込み中…' : on ? '● 出ています' : 'しまってあります';
      g.fillText(`${KIND[it.kind] || ''}　${st}`, b.x0 + 14, b.y0 + 274);
      if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, TW, TH, 20); g.stroke(); }
      continue;
    }
    if (b.del){
      const armed = armDel.id === b.it.id && performance.now() - armDel.t < 3000;
      g.fillStyle = hot || armed ? '#e04858' : 'rgba(60,20,28,0.85)';
      rr(g, armed ? b.x0 - 150 : b.x0, b.y0, armed ? b.x1 - b.x0 + 150 : b.x1 - b.x0, b.y1 - b.y0, 14); g.fill();
      g.fillStyle = '#fff'; g.textAlign = 'center'; g.font = 'bold 30px sans-serif';
      g.fillText(armed ? 'もう一度で消す' : '×', armed ? (b.x0 - 150 + b.x1) / 2 : (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2 + 2);
      continue;
    }
    g.fillStyle = hot ? '#3d8bff' : '#2d3a4f';
    rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.fill();
    if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.stroke(); }
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.font = 'bold 34px sans-serif';
    g.fillText(b.text, (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2 + 2);
  }
  g.textAlign = 'center'; g.font = '26px sans-serif'; g.fillStyle = msg ? '#fc8' : '#89a';
  g.fillText(msg || '押すと正面に出す／もう一度でしまう・× を2回でライブラリから消す',
             PW / 2, FOOT_Y + FOOT_H + 34);
  tex.needsUpdate = true;
}

function at(uv){
  const px = uv.x * PW, py = (1 - uv.y) * PH;
  return buttons().find(b => px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1) || null;
}

async function toggle(it){
  if (busy) return;
  msg = '';
  if (placed.has(it.id)){ A.videoLib.unplace(it.id); placed = A.videoLib.placed(); draw(); return; }
  busy = it.id; draw();
  try { await A.videoLib.place(it.id); }
  catch (e) { msg = '出せませんでした：' + (e && e.message ? e.message : e); }
  busy = null;
  placed = A.videoLib.placed();
  draw();
}

let thumbing = false;
async function refresh(){
  try { items = await A.videoLib.list(); } catch (e) { items = []; msg = 'ライブラリを読めませんでした'; }
  placed = A.videoLib.placed();
  for (const it of items) if (it.thumb && !bitmaps.has(it.id)){
    try { bitmaps.set(it.id, await createImageBitmap(it.thumb)); } catch (e) {}
  }
  draw();
  // 見本の絵がない動画（前の版で入れたもの）は、1本ずつ作る
  if (thumbing) return;
  thumbing = true;
  try {
    for (const it of items) if (!it.thumb && !bitmaps.has(it.id) && mesh.visible){
      try {
        const b = await A.videoLib.makeThumbFor(it.id);
        if (b) bitmaps.set(it.id, await createImageBitmap(b));
      } catch (e) {}
      draw();
    }
  } finally { thumbing = false; }
}

function close(){ mesh.visible = false; msg = ''; }

Object.assign(panelObj, {
  click: uv => { const b = at(uv); if (b) b.act(); },
  hover: uv => { const b = at(uv); return b ? b.id : null; },
  draw, close,
});
A.uiPanels.push(panelObj);

A.openLibrary = like => {
  if (!(A.placeMenu && A.placeMenu(mesh))) A.showPanelAt(mesh, like);
  msg = '';
  refresh();
};
A.libraryChanged = () => { if (mesh.visible) refresh(); };

// 出ている・しまってあるの表示を、ほかの操作（つかんで消すなど）に合わせる
setInterval(() => {
  if (!mesh.visible) return;
  const p = A.videoLib.placed();
  if (p.size !== placed.size || [...p].some(id => !placed.has(id))){ placed = p; draw(); }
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
      if (hit && togglePause(hit.object)){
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
