// wave.js — 写真の「再生」：上下にふわふわ揺れながら近づいたり遠ざかったり、または上下に揺れるだけ
//   写真ごとに動きを選べる（3種類）：
//     ・止まる
//     ・近づく・遠ざかる：上下に揺れながら、ふだんは「一番遠いとき」の距離で待っていて、順番に「一番近いとき」まで寄ってきて、また戻る
//       （動き始めたときの自分の位置から、その写真の方へ向かう線の上を行ったり来たりする）
//       一度に寄ってくるのは「同時に寄ってくる枚数」まで（最初は3枚）。ほかの写真は後ろで揺れながら待つ
//       次にどの写真が来るか・いつ来るかは毎回ランダム（同じ写真が続けて来にくいようにしてある）
//     ・上下だけ：今の場所のまま、上下にふわふわ揺れるだけ
//   選び方：
//     ・写真ごと：写真を片手でつまんでいる間、もう片方の手の指先に選択肢が出る。その指を親指とくっつけると決まる
//         中指＝近づく・遠ざかる　薬指＝上下だけ　小指＝止まる（今の動きは青く光る）
//       （人差し指は「両手で大きさを変える」に使うので選択肢にしない）。離すと、選んだ動きで動き出す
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
  const held = photos.includes(m) && m.parent !== scene;   // つまんでいる最中
  if (mode === 'off'){
    if (!cur) return;
    items.delete(m);
    if (held){ delete m.userData.waveHome; return; }       // つまんでいる最中に止めたら、離した場所にそのまま置く
    returning.set(m, { it: cur, from: m.position.clone(), fromQ: m.quaternion.clone(), t: 0 });
    return;
  }
  if (held){
    if (cur){ cur.mode = mode; cur.held = true; return; }
    const u = m.userData;
    items.set(m, { mode, home: { p: new THREE.Vector3(), q: new THREE.Quaternion(), pinned: false }, cam: new THREE.Vector3(),
                   dir: new THREE.Vector3(0, 0, -1), bobPhase: (count++) * 1.7, t0: clock, from: new THREE.Vector3(), cycle: null, held: true });
    return;                                                  // 離したとき（rehome）に、離した場所を元の場所にして動き出す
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

// ===== 指の選択肢（片手で写真をつまんでいる間、もう片方の手の指先に出る） =====
const FINGERS = [
  { f: 'middle', mode: 'move', text: '近づく・遠ざかる' },
  { f: 'ring',   mode: 'bob',  text: '上下だけ' },
  { f: 'pinky',  mode: 'off',  text: '止まる' },
];
const LW = 320, LH = 84, LWm = 0.075, LHm = LWm * LH / LW;
const labels = FINGERS.map(x => {
  const cv = document.createElement('canvas'); cv.width = LW; cv.height = LH;
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(LWm, LHm),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
  mesh.renderOrder = 999; mesh.visible = false; scene.add(mesh);
  return { ...x, cv, tex, mesh, state: '' };
});
function drawLabel(l, cur, touching){
  const st = (cur ? 'c' : '') + (touching ? 't' : '');
  if (l.state === st) return;
  l.state = st;
  const g = l.cv.getContext('2d');
  g.clearRect(0, 0, LW, LH);
  g.fillStyle = touching ? 'rgba(255,211,107,0.95)' : cur ? 'rgba(61,139,255,0.95)' : 'rgba(30,40,58,0.88)';
  g.beginPath(); g.roundRect(3, 3, LW - 6, LH - 6, 36); g.fill();
  g.strokeStyle = 'rgba(0,0,0,0.6)'; g.lineWidth = 4; g.stroke();
  g.fillStyle = touching ? '#222' : '#fff'; g.font = 'bold 38px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(l.text, LW / 2, LH / 2 + 2);
  l.tex.needsUpdate = true;
}
const armed = [true, true];
const eyeP = new THREE.Vector3(), tdir = new THREE.Vector3();
function hideLabels(){ for (const l of labels) l.mesh.visible = false; }
function fingerMenu(){
  if (!A.heldBy || !A.handJoint){ hideLabels(); return; }
  // 片方の手でつまんでいて、もう片方の手が素手のとき
  let held = null, free = -1;
  for (let i = 0; i < 2; i++){
    const m = A.heldBy(i);
    if (m && photos.includes(m) && !m.userData.splat && !A.heldBy(1 - i)){ held = m; free = 1 - i; }
  }
  const thumb = free >= 0 ? A.handJoint(free, 'thumb-tip') : null;
  if (!held || !thumb){ hideLabels(); return; }
  camera.getWorldPosition(eyeP);
  const cur = modeOf(held);
  const idx = A.handJoint(free, 'index-finger-tip');
  let pick = null;
  for (const l of labels){
    const tip = A.handJoint(free, l.f + '-finger-tip'), dip = A.handJoint(free, l.f + '-finger-phalanx-distal');
    if (!tip){ l.mesh.visible = false; continue; }
    // ラベルは指先の少し先（指の向きに 3cm）に、こっちを向けて出す
    tdir.copy(tip).sub(dip || tip);
    if (tdir.lengthSq() < 1e-8) tdir.set(0, 1, 0); else tdir.normalize();
    l.mesh.position.copy(tip).addScaledVector(tdir, 0.03);
    l.mesh.lookAt(eyeP);
    l.mesh.visible = true;
    const d = tip.distanceTo(thumb);
    const touching = d < 0.02 && !(idx && idx.distanceTo(thumb) < 0.02);   // 人差し指と一緒にくっついたら数えない
    drawLabel(l, l.mode === cur, touching);
    if (touching) pick = l;
  }
  if (pick && armed[free]){ armed[free] = false; setMode(held, pick.mode); for (const l of labels) l.state = ''; }
  else if (!pick){
    // 親指がどの指からも 4cm 以上離れたら、次を選べるようにする
    const far = labels.every(l => { const t = A.handJoint(free, l.f + '-finger-tip'); return !t || t.distanceTo(thumb) > 0.04; });
    if (far) armed[free] = true;
  }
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
  }
  if (renderer.xr.isPresenting) fingerMenu(); else hideLabels();

});

// VRを出たら、すぐ元の場所に戻して全部止める
renderer.xr.addEventListener('sessionend', () => {
  for (const [m, it] of items) if (photos.includes(m)) finish(m, it);
  for (const [m, r] of returning) if (photos.includes(m)) finish(m, r.it);
  items.clear(); returning.clear();
  hideLabels();
});
