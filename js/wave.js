// wave.js — 「再生」：部屋の写真が上下にふわふわ揺れながら、決めた範囲で近づいたり遠ざかったりをくり返す
//   ・調整パネル「再生」のページで ▶ 再生 / ■ 止める
//   ・動く向き：再生したときの自分の位置から、それぞれの写真の方へ向かう線の上を行ったり来たりする
//     （一番近いとき〜一番遠いときの距離は、調整パネルで変えられる。1往復の時間も変えられる）
//   ・写真ごとに少しずつタイミングをずらして、みんな一緒には動かない（波のように順番に寄ってくる）
//   ・上下の揺れは「写真が歩いてくる」と同じ「揺れの速さ」「揺れの高さ」を使う
//   ・始めるときは今の場所からなめらかに動き出し、止めると元の場所・向きへスーッと戻る（壁・床に貼っていた写真も元どおり貼り直す）
//   ・再生中に写真をつまむ・手招きする・両手で押すと、その写真だけ再生から外れて、普通の写真に戻る
//   ・再生中に動いている場所は保存しない（元の場所を保存したまま）
//   ・再生中かどうかは覚えない（次に開いたときは止まっている）
import * as THREE from 'three';

const A = window.APP;
const { photos, scene, camera, renderer, settings } = A;

settings.wave = 'off';           // 開いたときは必ず止まった状態から

const RAMP = 1.2;                // 動き出すまでの時間（秒）
const BACK = 0.8;                // 止めたとき、元の場所へ戻るまでの時間（秒）
const PHASE = 0.35;              // 写真どうしのタイミングのずれ（1往復のうち、全体で何割ずらすか）

let playing = false, t = 0;
const cam0 = new THREE.Vector3();
const items = new Map();         // 写真 → { home: {p, q, pinned}, dir, phase, bobPhase }
const returning = new Map();     // 写真 → { from: p, t }

const ease = x => x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
const near = () => Math.min(settings.waveNear ?? 0.6, settings.waveFar ?? 2.0);
const far = () => Math.max(settings.waveNear ?? 0.6, settings.waveFar ?? 2.0);

function eligible(m){
  const u = m.userData;
  return m.parent === scene && m.visible && !u.splat && !u.inParade && !u.beckon;
}

function start(){
  playing = true; t = 0;
  camera.getWorldPosition(cam0);
  const fwd = new THREE.Vector3();
  camera.getWorldDirection(fwd); fwd.y = 0;
  if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, -1);
  fwd.normalize();
  const list = photos.filter(eligible);
  list.forEach((m, i) => {
    const u = m.userData;
    returning.delete(m);
    const dir = new THREE.Vector3(m.position.x - cam0.x, 0, m.position.z - cam0.z);
    if (dir.lengthSq() < 0.01) dir.copy(fwd); else dir.normalize();
    items.set(m, {
      home: { p: m.position.clone(), q: (u.baseQ || m.quaternion).clone(), pinned: !!u.pinned },
      dir, phase: (i / Math.max(1, list.length)) * PHASE * Math.PI * 2, bobPhase: i * 1.7,
    });
    u.waveHome = items.get(m).home;   // 保存（storage.js）は動いている場所ではなく、この元の場所を使う
    u.pinned = false;                 // 再生中はこっちを向くようにする（止めたら元に戻す）
  });
  if (!list.length) A.note && A.note('再生できる写真がありません');
}

function finish(m, it){
  const u = m.userData;
  m.position.copy(it.home.p);
  m.quaternion.copy(it.home.q);
  u.pinned = it.home.pinned;
  delete u.waveHome;
  m.updateMatrixWorld(true);
}

function stop(){
  playing = false;
  for (const [m, it] of items){
    if (!photos.includes(m) || m.parent !== scene){ delete m.userData.waveHome; continue; }
    returning.set(m, { it, from: m.position.clone(), fromQ: m.quaternion.clone(), t: 0 });
  }
  items.clear();
}

// この写真だけ再生から外す（つまんだ・手招き・両手で押したとき）。今いる場所がそのまま新しい場所になる
A.waveDrop = m => {
  const it = items.get(m);
  if (it){ items.delete(m); m.userData.pinned = false; delete m.userData.waveHome; }
  const r = returning.get(m);
  if (r){ returning.delete(m); delete m.userData.waveHome; }
};

const pos = new THREE.Vector3();
A.frameHooks.push(dt => {
  if (!dt || dt > 0.1) dt = 1 / 72;
  const want = settings.wave === 'on' && renderer.xr.isPresenting;
  if (want && !playing) start();
  else if (!want && playing) stop();

  // 止めたあと、元の場所へ戻る
  for (const [m, r] of returning){
    if (!photos.includes(m) || m.parent !== scene){ returning.delete(m); delete m.userData.waveHome; continue; }
    r.t += dt / BACK;
    const k = ease(Math.min(1, r.t));
    m.position.lerpVectors(r.from, r.it.home.p, k);
    m.quaternion.slerpQuaternions(r.fromQ, r.it.home.q, k);
    if (r.t >= 1){ finish(m, r.it); returning.delete(m); }
  }
  if (!playing) return;

  t += dt;
  const T = Math.max(1, settings.waveSec || 8);
  const n = near(), f = far();
  const ramp = ease(Math.min(1, t / RAMP));
  const bobAmp = settings.bobAmp ?? 0.05, bobSpd = settings.bobSpd ?? 1.5;
  for (const [m, it] of items){
    if (!photos.includes(m)){ items.delete(m); continue; }
    if (m.parent !== scene || m.userData.beckon){ A.waveDrop(m); continue; }   // つままれた・手招きされた
    const d = n + (f - n) * (0.5 - 0.5 * Math.cos(2 * Math.PI * t / T + it.phase));
    pos.set(cam0.x + it.dir.x * d, it.home.p.y, cam0.z + it.dir.z * d);
    if (bobSpd > 0) pos.y += bobAmp * Math.sin(2 * Math.PI * bobSpd * t + it.bobPhase);
    m.position.lerpVectors(it.home.p, pos, ramp);
  }
});

// VRを出たら、すぐ元の場所に戻す
renderer.xr.addEventListener('sessionend', () => {
  for (const [m, it] of items) if (photos.includes(m)) finish(m, it);
  for (const [m, r] of returning) if (photos.includes(m)) finish(m, r.it);
  items.clear(); returning.clear(); playing = false;
  if (settings.wave === 'on'){ settings.wave = 'off'; A.drawPanel && A.drawPanel(); }
});
