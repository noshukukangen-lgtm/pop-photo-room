// wave.js — 写真の「再生」：上下にふわふわ揺れながら近づいたり遠ざかったり、または上下に揺れるだけ
//   写真ごとに動きを選べる（3種類）：
//     ・止まる
//     ・近づく・遠ざかる：上下に揺れながら、ふだんは「一番遠いとき」の距離で待っていて、順番に「一番近いとき」まで寄ってきて、また戻る
//       （動き始めたときの自分の位置から、その写真の方へ向かう線の上を行ったり来たりする）
//       一度に寄ってくるのは「同時に寄ってくる枚数」まで（最初は3枚）。ほかの写真は後ろで揺れながら待つ
//       次にどの写真が来るか・いつ来るかは毎回ランダム（同じ写真が続けて来にくいようにしてある）
//     ・上下だけ：今の場所のまま、上下にふわふわ揺れるだけ
//   選び方：
//     ・写真ごと：写真をつまんで離すと、写真の下に「動き：○○」の小さなボタンが5秒出る。指で触る（または光線で押す）たびに
//       止まる → 近づく・遠ざかる → 上下だけ → 止まる … と切り替わる
//     ・全部まとめて：調整パネル「再生」のページの「全部 近づく」「全部 上下」「全部 止める」
//   ・写真ごとにタイミングを少しずつずらして、みんな一緒には動かない
//   ・上下の揺れは「揺れの速さ」「揺れの高さ」を使う（「写真が歩いてくる」と同じ設定）
//   ・動き始めは今の場所からなめらかに、止めると元の場所・向きへスーッと戻る（壁・床に貼っていた写真も元どおり）
//   ・動いている写真をつまんでも止まらない。つまんで動かして離すと、離した場所を新しい場所にして、同じ動きを続ける
//   ・手招きする・両手で押すと、その写真は止まって、今の場所が新しい場所になる
//   ・動いている場所は保存しない（元の場所を保存したまま）。動きは覚えない（次に開いたときは全部止まっている）
import * as THREE from 'three';

const A = window.APP;
const { photos, scene, camera, renderer, settings } = A;

const RAMP = 1.2;                // 動き出すまでの時間（秒）
const BACK = 0.8;                // 止めたとき、元の場所へ戻るまでの時間（秒）
const CHIP_SEC = 5;              // 写真の下のボタンが出ている時間（秒）

let clock = 0, count = 0, nextLaunch = 0, lastPick = null;
const items = new Map();         // 写真 → { mode, home: {p, q, pinned}, cam, dir, bobPhase, t0, from, cycle }
const returning = new Map();     // 写真 → { it, from, fromQ, t }
const MODES = ['off', 'move', 'bob'];
const NAMES = { off: '動き：止まる', move: '動き：近づく・遠ざかる', bob: '動き：上下だけ' };

const ease = x => x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
const near = () => Math.min(settings.waveNear ?? 0.6, settings.waveFar ?? 2.0);
const far = () => Math.max(settings.waveNear ?? 0.6, settings.waveFar ?? 2.0);
const modeOf = m => (items.get(m) || {}).mode || 'off';

function eligible(m){
  const u = m.userData;
  return photos.includes(m) && m.parent === scene && !u.splat && !u.inParade && !u.beckon;
}

// 写真の動きを決める
function setMode(m, mode){
  const cur = items.get(m);
  if (cur && cur.mode === mode) return;
  if (mode === 'off'){
    if (!cur) return;
    items.delete(m);
    returning.set(m, { it: cur, from: m.position.clone(), fromQ: m.quaternion.clone(), t: 0 });
    return;
  }
  if (!eligible(m)) return;
  const u = m.userData;
  // 戻っている途中・ほかの動きからの切り替えなら、元の場所はそのまま引き継ぐ
  const prev = cur || (returning.get(m) || {}).it;
  returning.delete(m);
  const home = prev ? prev.home : { p: m.position.clone(), q: (u.baseQ || m.quaternion).clone(), pinned: !!u.pinned };
  const cam = new THREE.Vector3(); camera.getWorldPosition(cam);
  const fwd = new THREE.Vector3(); camera.getWorldDirection(fwd); fwd.y = 0;
  if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, -1);
  fwd.normalize();
  const dir = new THREE.Vector3(home.p.x - cam.x, 0, home.p.z - cam.z);
  if (dir.lengthSq() < 0.01) dir.copy(fwd); else dir.normalize();
  const k = count++;
  items.set(m, { mode, home, cam, dir, bobPhase: k * 1.7, t0: clock, from: m.position.clone(),
                 cycle: null });          // cycle：寄ってきている途中なら、寄り始めた時刻。待っている間は null
  u.waveHome = home;               // 保存（storage.js）は動いている場所ではなく、この元の場所を使う
  u.pinned = mode === 'move' ? false : home.pinned;   // 近づく・遠ざかる間はこっちを向く（止めたら元に戻す）
}

// つまんで動かして離したとき：離した場所・向きを新しい「元の場所」にして、そこから動きを続ける
function rehome(m, it){
  const u = m.userData;
  it.held = false;
  it.home = { p: m.position.clone(), q: m.quaternion.clone(), pinned: !!u.pinned };
  u.waveHome = it.home;
  camera.getWorldPosition(it.cam);
  const dir = new THREE.Vector3(it.home.p.x - it.cam.x, 0, it.home.p.z - it.cam.z);
  if (dir.lengthSq() > 0.01) it.dir.copy(dir.normalize());
  it.from = m.position.clone(); it.t0 = clock; it.cycle = null;
  if (it.mode === 'move') u.pinned = false;
}

function finish(m, it){
  const u = m.userData;
  m.position.copy(it.home.p);
  m.quaternion.copy(it.home.q);
  u.pinned = it.home.pinned;
  delete u.waveHome;
  m.updateMatrixWorld(true);
}

// この写真を止める（つまんだ・手招き・両手で押したとき）。今いる場所がそのまま新しい場所になる
A.waveDrop = m => {
  if (items.has(m)){ items.delete(m); delete m.userData.waveHome; }
  if (returning.has(m)){ returning.delete(m); delete m.userData.waveHome; }
};
// 全部まとめて（調整パネル「再生」のページ）
A.waveAll = mode => {
  let n = 0;
  for (const m of photos){
    if (mode !== 'off' && !eligible(m)) continue;
    setMode(m, mode); n++;
  }
  if (mode !== 'off' && !n) A.note && A.note('動かせる写真がありません');
};
A.waveCount = () => items.size;

// 次に寄ってくる写真をランダムに選ぶ（寄ってきている枚数が上限より少ないとき）
function launch(T){
  const max = Math.max(1, Math.round(settings.waveMax || 3));
  let active = 0;
  const waiting = [];
  for (const [m, it] of items){
    if (it.mode !== 'move' || it.held) continue;   // つまんでいる写真は数えない・選ばない
    if (it.cycle !== null) active++;
    else if (clock - it.t0 > RAMP) waiting.push(m);   // 待つ場所に着いてから
  }
  if (active >= max || !waiting.length || clock < nextLaunch) return;
  let pool = waiting.length > 1 ? waiting.filter(m => m !== lastPick) : waiting;
  const m = pool[Math.floor(Math.random() * pool.length)];
  items.get(m).cycle = clock;
  lastPick = m;
  // 次が来るまでの間：必ず時間差をつける（1往復の時間 ÷ 枚数 の 0.75〜1.25倍。8秒・3枚なら約2〜3.3秒ごと）
  //   これで3枚が一度に来ず、少しずつずれて順番に寄ってくる。間隔のゆらぎでランダムな感じは残す
  nextLaunch = clock + T / max * (0.75 + Math.random() * 0.5);
}

// ===== 写真の下の小さなボタン（つまんで離したときに出る） =====
const CW = 512, CH = 112, W = 0.2, H = W * CH / CW;
const cv = document.createElement('canvas'); cv.width = CW; cv.height = CH;
const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
const chip = new THREE.Mesh(new THREE.PlaneGeometry(W, H),
  new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
chip.renderOrder = 999;
chip.visible = false;
scene.add(chip);
let chipFor = null, chipUntil = 0, chipArmed = true, chipHot = false;
function drawChip(){
  const g = cv.getContext('2d');
  g.clearRect(0, 0, CW, CH);
  g.fillStyle = chipHot ? 'rgba(61,139,255,0.95)' : 'rgba(30,40,58,0.9)';
  g.beginPath(); g.roundRect(4, 4, CW - 8, CH - 8, 48); g.fill();
  g.strokeStyle = 'rgba(0,0,0,0.6)'; g.lineWidth = 4; g.stroke();
  g.fillStyle = '#fff'; g.font = 'bold 44px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(NAMES[chipFor ? modeOf(chipFor) : 'off'], CW / 2, CH / 2 + 2);
  tex.needsUpdate = true;
}
function cycle(){
  if (!chipFor) return;
  const next = MODES[(MODES.indexOf(modeOf(chipFor)) + 1) % MODES.length];
  setMode(chipFor, next);
  chipUntil = clock + CHIP_SEC;
  drawChip();
}
function showChip(m){
  chipFor = m; chipUntil = clock + CHIP_SEC; chip.visible = true; chipHot = false;
  drawChip();
}
// 光線（コントローラー・つまむ）でも押せるようにする
const chipPanel = {
  mesh: chip, small: true,
  click: () => cycle(),
  hover: () => { if (!chipHot){ chipHot = true; drawChip(); } chipUntil = Math.max(chipUntil, clock + 1.5); return 'chip'; },
  draw: drawChip,
  close: () => { chip.visible = false; chipFor = null; },
};
if (A.uiPanels) A.uiPanels.push(chipPanel);

const cp = new THREE.Vector3(), cam = new THREE.Vector3(), lp = new THREE.Vector3();
function placeChip(){
  const m = chipFor, g = m.geometry.parameters, L = m.userData.layout;
  const bottom = Math.max(-g.height / 2, L && L.bottom !== undefined ? L.bottom : -g.height / 2);
  // いま動いている場所の下（動いていなければ置いた場所の下）
  cp.set(L && L.cx ? L.cx : 0, bottom, 0);
  m.localToWorld(cp);
  cp.y -= 0.05;
  camera.getWorldPosition(cam);
  chip.position.copy(cp);
  chip.lookAt(cam);
}
function touchChip(){
  if (!A.handJoint) return;
  let near_ = 9;
  for (let i = 0; i < 2; i++){
    const tip = A.handJoint(i, 'index-finger-tip');
    if (!tip) continue;
    chip.worldToLocal(lp.copy(tip));
    if (Math.abs(lp.x) < W / 2 + 0.01 && Math.abs(lp.y) < H / 2 + 0.01) near_ = Math.min(near_, Math.abs(lp.z));
  }
  const hot = near_ < 0.05;
  if (hot !== chipHot){ chipHot = hot; drawChip(); }
  if (chipArmed && near_ < 0.015){ chipArmed = false; cycle(); }
  else if (!chipArmed && near_ > 0.04) chipArmed = true;
}

// つまんで離した写真を見つける（前のフレームではつままれていて、今は部屋に戻った写真）
const heldBefore = new Set();
function watchRelease(){
  for (const m of photos){
    const held = m.parent !== scene && !m.userData.splat;
    if (held) heldBefore.add(m);
    else if (heldBefore.has(m)){ heldBefore.delete(m); if (eligible(m)) showChip(m); }
  }
  for (const m of heldBefore) if (!photos.includes(m)) heldBefore.delete(m);
}

const pos = new THREE.Vector3();
A.frameHooks.push(dt => {
  if (!dt || dt > 0.1) dt = 1 / 72;
  clock += dt;

  // 止めたあと、元の場所へ戻る
  for (const [m, r] of returning){
    if (!photos.includes(m) || m.parent !== scene){ returning.delete(m); delete m.userData.waveHome; continue; }
    r.t += dt / BACK;
    const k = ease(Math.min(1, r.t));
    m.position.lerpVectors(r.from, r.it.home.p, k);
    m.quaternion.slerpQuaternions(r.fromQ, r.it.home.q, k);
    if (r.t >= 1){ finish(m, r.it); returning.delete(m); }
  }

  if (renderer.xr.isPresenting){
    const T = Math.max(1, settings.waveSec || 8);
    const n = near(), f = far();
    const bobAmp = settings.bobAmp ?? 0.05, bobSpd = settings.bobSpd ?? 1.5;
    launch(T);
    for (const [m, it] of items){
      if (!photos.includes(m)){ items.delete(m); continue; }
      if (m.userData.beckon){ A.waveDrop(m); continue; }   // 手招きされたら止める
      if (m.parent !== scene){ it.held = true; continue; }  // つまんでいる間は手についていく（止めない）
      if (it.held) rehome(m, it);                           // 離したら、離した場所を新しい場所にして動きを続ける
      const t = clock - it.t0;
      const ramp = ease(Math.min(1, t / RAMP));
      if (it.mode === 'move'){
        // 待っている間は一番遠い所。寄ってくるときは 遠い → 近い → 遠い を1往復の時間で
        let d = f;
        if (it.cycle !== null){
          const p = (clock - it.cycle) / T;
          if (p >= 1) it.cycle = null;
          else d = f - (f - n) * (0.5 - 0.5 * Math.cos(2 * Math.PI * p));
        }
        pos.set(it.cam.x + it.dir.x * d, it.home.p.y, it.cam.z + it.dir.z * d);
      } else pos.copy(it.home.p);
      if (bobSpd > 0) pos.y += bobAmp * Math.sin(2 * Math.PI * bobSpd * t + it.bobPhase);
      m.position.lerpVectors(it.from, pos, ramp);
    }
    watchRelease();
  }

  // 写真の下のボタン
  if (chip.visible){
    if (!chipFor || !photos.includes(chipFor) || chipFor.parent !== scene || clock > chipUntil || !renderer.xr.isPresenting) chipPanel.close();
    else { placeChip(); touchChip(); }
  }
});

// VRを出たら、すぐ元の場所に戻して全部止める
renderer.xr.addEventListener('sessionend', () => {
  for (const [m, it] of items) if (photos.includes(m)) finish(m, it);
  for (const [m, r] of returning) if (photos.includes(m)) finish(m, r.it);
  items.clear(); returning.clear(); heldBefore.clear();
  chipPanel.close();
});
