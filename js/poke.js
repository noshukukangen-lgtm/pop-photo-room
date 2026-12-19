// poke.js — 素手の人差し指で写真を「ちょん」と押すと、その勢いでスーッと動いて、だんだん止まる
//   ・人差し指の先が、写真の前から表面に当たった瞬間の指の速さ・向きで、写真に勢いをつける
//     強く弾けば遠くまで、そっと押せばちょっとだけ。ゆっくり触っただけ（つまもうとして近づけたときなど）は動かない
//   ・切り抜きが ON のときは、人物の所を押したときだけ動く（切り抜いて見えない背景の所は素通り）
//   ・壁・床・天井に貼った写真は、その面に沿ってだけ滑る（壁の向こうに行かない）
//   ・床に立たせた全身の写真は、床の上を水平にだけ滑る
//   ・宙に浮いている写真が滑って壁・床などに近づいたら、そこでピタッと吸い付いて止まる（壁の向こうに消えない）
//   ・滑っている写真をつまむと、その場で止まる
//   ・動きは毎フレーム計算するので、Questの画面の速さ（72〜120回/秒）でなめらかに動く。減り方も一定でスーッと止まる
//   調整パネル「手・表示」の「指で押して動かす」で ON / OFF
import * as THREE from 'three';

const A = window.APP;
const { photos, scene } = A;

const MIN_SPEED = 0.35;   // これより遅い指の動き（m/秒）では押したことにしない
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

function checkPoke(i, p){
  const fast = tipV[i].length() >= MIN_SPEED;
  const seen = new Set();
  for (const m of photos){
    const u = m.userData;
    if (m.parent !== scene || u.splat || u.inParade || u.beckon || !m.visible) continue;
    if (!m.geometry || !m.geometry.parameters || !m.geometry.parameters.widthSegments) continue;
    // 遠い写真は調べない
    if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
    tmp.copy(m.geometry.boundingSphere.center).applyMatrix4(m.matrixWorld);
    if (tmp.distanceTo(p) > m.geometry.boundingSphere.radius * m.scale.x + 0.15) continue;
    seen.add(m);
    m.worldToLocal(loc.copy(p));
    const P = m.geometry.parameters;
    const ux = loc.x / P.width + 0.5, uy = loc.y / P.height + 0.5;
    const prev = prevLocal[i].get(m);
    prevLocal[i].set(m, loc.clone());
    if (!prev || ux < 0 || ux > 1 || uy < 0 || uy > 1) continue;
    const s = m.scale.x || 1;
    const z = surfaceZ(m, ux, uy);
    const touchNow = loc.z <= z + 0.008 / s && loc.z > z - 0.12 / s;
    const wasFront = prev.z > z + 0.008 / s;
    if (!fast || !touchNow || !wasFront) continue;
    // 写真の方へ向かう動きがあること（横に撫でただけで、たまたま当たったのは除く）
    m.getWorldQuaternion(q);
    nrm.set(0, 0, 1).applyQuaternion(q);
    if (-tipV[i].dot(nrm) < 0.05) continue;
    if (!solid(m, ux, uy)) continue;
    if (lastPoke.has(m) && now - lastPoke.get(m) < COOL) continue;
    lastPoke.set(m, now);
    startSlide(m, tipV[i]);
  }
  for (const m of prevLocal[i].keys()) if (!seen.has(m)) prevLocal[i].delete(m);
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
    const j = A.handJoint(i, 'index-finger-tip');
    if (!j){ trail[i].length = 0; prevLocal[i].clear(); continue; }
    const p = tmp.copy(j).clone();
    tipVelocity(i, p, tipV[i]);
    checkPoke(i, p);
  }
});
A.stopSlides = () => moving.clear();
