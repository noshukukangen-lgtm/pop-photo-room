// poke.js — 素手の両手で写真を「えいっ」と押すと、その勢いでスーッと動いて、だんだん止まる
//   ・両手（手のひら、または指先）が写真の前から表面に、ほぼ同時（0.35秒以内）に当たったときだけ動く
//     両手の速さ・向きの平均で写真に勢いをつける。強く押せば遠くまで、そっと押せばちょっとだけ
//   ・片手や指1本で突いただけでは動かない。ゆっくり触っただけ（つまもうとして近づけたときなど）も動かない
//   ・切り抜きが ON のときは、人物の所を押したときだけ動く（切り抜いて見えない背景の所は素通り）
//   ・壁・床・天井に貼った写真は、その面に沿ってだけ滑る（壁の向こうに行かない）
//   ・床に立たせた全身の写真は、床の上を水平にだけ滑る
//   ・宙に浮いている写真が滑って壁・床などに近づいたら、そこでピタッと吸い付いて止まる（壁の向こうに消えない）
//   ・滑っている写真をつまむと、その場で止まる
//   ・動きは毎フレーム計算するので、Questの画面の速さ（72〜120回/秒）でなめらかに動く。減り方も一定でスーッと止まる
//   調整パネル「手・表示」の「両手で押して動かす」で ON / OFF
import * as THREE from 'three';

const A = window.APP;
const { photos, scene } = A;

const MIN_SPEED = 0.30;   // これより遅い手の動き（m/秒）では押したことにしない
const GAIN = 1.1;         // 指の速さの何倍で写真を動かすか
const MAX_V = 2.5;        // 写真の速さの上限（m/秒）
const FRICTION = 2.6;     // 減り方（大きいほど早く止まる）。1m/秒で弾くと約40cm滑る
const STOP_V = 0.01;
const COOL = 0.25;        // 同じ写真を続けて押せるまでの間（秒）
const WIN = 0.08;         // 指の速さを測る時間の幅（秒）。短すぎると手ぶれ、長すぎると反応が鈍い

const on = () => (A.settings.poke || 'on') === 'on';

// 指先の位置の記録（手ごと）
const trail = [[], []];
const tipV = [new THREE.Vector3(), new THREE.Vector3()];
const prevLocal = [new Map(), new Map()];   // 手ごと：写真 → 前のフレームの指先（写真から見た位置）
const moving = new Map();                   // 写真 → { v: 速さ(ワールド), plane: 滑る面の向き or null, flat: 水平だけ }
const lastPoke = new WeakMap();
let now = 0;

const tmp = new THREE.Vector3(), loc = new THREE.Vector3(), nrm = new THREE.Vector3(), q = new THREE.Quaternion();

function tipVelocity(i, p, out){
  const tr = trail[i];
  tr.push({ t: now, x: p.x, y: p.y, z: p.z });
  while (tr.length > 2 && now - tr[1].t > WIN) tr.shift();
  if (tr.length < 2) return out.set(0, 0, 0);
  const a = tr[0], b = tr[tr.length - 1], dt = b.t - a.t;
  return dt > 1e-3 ? out.set((b.x - a.x) / dt, (b.y - a.y) / dt, (b.z - a.z) / dt) : out.set(0, 0, 0);
}

// 写真の表面の高さ（板の網の、いちばん近い点）
function surfaceZ(m, ux, uy){
  const g = m.geometry, P = g.parameters, pos = g.attributes.position;
  const sx = P.widthSegments, sy = P.heightSegments;
  const ix = Math.round(ux * sx), iy = Math.round((1 - uy) * sy);
  return pos.getZ(iy * (sx + 1) + ix);
}

// 人物の所か（切り抜き OFF なら写真のどこでも）
function solid(m, ux, uy){
  const u = m.userData;
  const cut = m.material && m.material.uniforms && m.material.uniforms.uCut && m.material.uniforms.uCut.value > 0.5;
  if (!cut || !u.M) return true;
  const x = Math.min(u.gw - 1, Math.max(0, Math.round(ux * (u.gw - 1))));
  const y = Math.min(u.gh - 1, Math.max(0, Math.round((1 - uy) * (u.gh - 1))));
  return u.M[y * u.gw + x] >= (A.settings.thresh || 0.5);
}

function standing(m){
  const L = m.userData.layout;
  if (!L || !L.fullBody) return false;
  m.updateMatrixWorld();
  const feet = m.localToWorld(tmp.set(L.cx, L.bottom, 0));
  return Math.abs(feet.y - A.groundY()) < 0.06;
}

function startSlide(m, v){
  A.waveDrop && A.waveDrop(m);
  const u = m.userData;
  const vel = v.clone().multiplyScalar(GAIN);
  let plane = null, flat = false;
  if (u.pinned){
    // 貼った面（＝写真の面）に沿ってだけ
    m.getWorldQuaternion(q);
    plane = new THREE.Vector3(0, 0, 1).applyQuaternion(q).normalize();
    vel.addScaledVector(plane, -vel.dot(plane));
  } else if (standing(m)){
    flat = true; vel.y = 0;
  }
  if (vel.length() > MAX_V) vel.setLength(MAX_V);
  if (vel.length() < STOP_V * 3) return;
  moving.set(m, { v: vel, plane, flat });
  A.autoArranged = false;
}

// 手の当たり判定に使う点：手のひら（中指の付け根）と、人差し指・中指・薬指の先
const POINTS = ['middle-finger-phalanx-proximal', 'index-finger-tip', 'middle-finger-tip', 'ring-finger-tip'];
const PAIR = 0.35;                  // 両手がこの時間（秒）の中で同じ写真に当たったら「両手で押した」
const hits = [null, null];          // 手ごと：最後に写真に当たった { m, t, v }

// 片方の手が写真に当たったかを調べて、当たっていれば hits[i] に記録する（これだけでは写真は動かない）
function checkHit(i, pts){
  const fast = tipV[i].length() >= MIN_SPEED;
  const seen = new Set();
  for (const m of photos){
    const u = m.userData;
    if (m.parent !== scene || u.splat || u.inParade || u.beckon || !m.visible) continue;
    if (!m.geometry || !m.geometry.parameters || !m.geometry.parameters.widthSegments) continue;
    if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
    tmp.copy(m.geometry.boundingSphere.center).applyMatrix4(m.matrixWorld);
    if (tmp.distanceTo(pts[0]) > m.geometry.boundingSphere.radius * m.scale.x + 0.3) continue;
    seen.add(m);
    const P = m.geometry.parameters, s = m.scale.x || 1;
    const prevs = prevLocal[i].get(m) || [];
    const now_ = pts.map(p => m.worldToLocal(p.clone()));
    prevLocal[i].set(m, now_);
    if (!fast) continue;
    m.getWorldQuaternion(q);
    nrm.set(0, 0, 1).applyQuaternion(q);
    if (-tipV[i].dot(nrm) < 0.05) continue;          // 写真の方へ向かっていない
    if (lastPoke.has(m) && now - lastPoke.get(m) < COOL) continue;
    for (let k = 0; k < now_.length; k++){
      const lc = now_[k], prev = prevs[k];
      if (!prev) continue;
      const ux = lc.x / P.width + 0.5, uy = lc.y / P.height + 0.5;
      if (ux < 0 || ux > 1 || uy < 0 || uy > 1) continue;
      const z = surfaceZ(m, ux, uy);
      const touchNow = lc.z <= z + 0.008 / s && lc.z > z - 0.15 / s;
      const wasFront = prev.z > z + 0.008 / s;
      if (!touchNow || !wasFront || !solid(m, ux, uy)) continue;
      hits[i] = { m, t: now, v: tipV[i].clone() };
      break;
    }
  }
  for (const m of prevLocal[i].keys()) if (!seen.has(m)) prevLocal[i].delete(m);
}

// 両手が同じ写真にほぼ同時に当たったら、両手の速さの平均で滑らせる
function checkPair(){
  const a = hits[0], b = hits[1];
  for (const h of [0, 1]) if (hits[h] && now - hits[h].t > PAIR) hits[h] = null;
  if (!a || !b || a.m !== b.m || Math.abs(a.t - b.t) > PAIR) return;
  hits[0] = hits[1] = null;
  lastPoke.set(a.m, now);
  startSlide(a.m, a.v.add(b.v).multiplyScalar(0.5));
}

function slide(dt){
  for (const [m, st] of moving){
    if (!photos.includes(m) || m.parent !== scene || m.userData.beckon){ moving.delete(m); continue; }   // 消された・つままれた → 止める
    m.position.addScaledVector(st.v, dt);
    st.v.multiplyScalar(Math.exp(-FRICTION * dt));
    m.updateMatrixWorld(true);
    // 宙に浮いている写真が壁・床・天井に近づいたら、吸い付いて止まる
    if (!st.plane && !st.flat && A.findSnap){
      const s = A.findSnap(m);
      if (s && s.type === 'flat' && s.p && s.p.normal && st.v.dot(s.p.normal) < 0){
        A.applySnap(m, s);
        moving.delete(m);
        continue;
      }
    }
    keepInside(m, st);
    if (st.v.length() < STOP_V) moving.delete(m);
  }
}

// 部屋の壁・床・天井（Questがスキャンした面）の向こうへ抜けないようにする。
//   向こうへ行こうとする分の勢いだけ消して、面に沿っては滑り続ける
const wc = new THREE.Vector3(), wl = new THREE.Vector3();
function keepInside(m, st){
  const planes = A.planes || [];
  m.getWorldPosition(wc);
  for (const p of planes){
    if (!['wall', 'floor', 'ceiling'].includes(p.label) || !p.inv) continue;
    wl.copy(wc).applyMatrix4(p.inv);
    if (wl.x < p.minX - 0.3 || wl.x > p.maxX + 0.3 || wl.z < p.minZ - 0.3 || wl.z > p.maxZ + 0.3) continue;
    const d = wc.clone().sub(p.point).dot(p.normal);
    if (d < 0.005 && d > -0.5){
      const vn = st.v.dot(p.normal);
      if (vn < 0) st.v.addScaledVector(p.normal, -vn);
      m.position.addScaledVector(p.normal, 0.01 - d);
      m.updateMatrixWorld(true);
    }
  }
}

A.frameHooks.push(dt => {
  if (!dt || dt > 0.1) dt = 1 / 72;
  now += dt;
  slide(dt);
  if (!A.renderer.xr.isPresenting || !on() || !A.handJoint){ trail[0].length = trail[1].length = 0; return; }
  for (let i = 0; i < 2; i++){
    const pts = POINTS.map(n => A.handJoint(i, n));
    if (pts.some(p => !p)){ trail[i].length = 0; prevLocal[i].clear(); hits[i] = null; continue; }
    tipVelocity(i, pts[0], tipV[i]);          // 手の速さは手のひらで測る
    checkHit(i, pts.map(p => p.clone()));
  }
  checkPair();
});
A.stopSlides = () => moving.clear();
