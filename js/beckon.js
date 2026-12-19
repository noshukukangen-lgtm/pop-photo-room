// beckon.js — 写真を見ながら素手で手招きすると、その写真が目の前 30cm までスーッと寄ってくる
//   ・手招きの見分け方：手を胸より上・顔より前に上げて、指（人差し指・中指・薬指）を2回曲げ伸ばしする（1.6秒以内）
//     日本式（手のひらを下にして指をパタパタ）でも、手のひらを上にして指をクイクイでも、どちらでもよい
//     人差し指・中指・薬指の3本とも曲げたときだけ数える（人差し指だけ曲げる「つまむ」動きは手招きにならない）
//   ・呼ぶ写真：顔を向けている方向にいちばん近い写真（視線から 20° 以内）。すでに 50cm より近い写真は呼ばない
//   ・寄ってくる場所：目の前。写真のいちばん手前の所が目から 30cm（調整パネルで 15cm〜1m に変えられる）になるように止まる
//     人物の写真なら、いちばん大きい顔がちょうど目の高さ・正面に来る。写真はこっちを向いてまっすぐ立つ
//   ・動き：最初はゆっくり動き出し、途中で速くなって、最後はふわっと減速して止まる（遠いほど少し長くかかる。最大1.6秒）
//   ・壁や床に貼ってあった写真も、はがれて寄ってくる。寄ってくる途中でつまむと、その場で止まる
//   調整パネル「手・表示」の「手招きで呼ぶ」で ON / OFF
import * as THREE from 'three';

const A = window.APP;
const { photos, scene, camera, renderer } = A;

const gap = () => A.settings.beckonDist || 0.30;   // 目から写真のいちばん手前までの距離（調整パネル「手招きで来る距離」）
const OPEN = 40, CLOSE = 65;   // 指の曲がり（度）：これより小さいと「伸ばした」、大きいと「曲げた」
const WINDOW = 1.6;            // この時間の中で2回曲げたら手招き
const ANGLE = 20 * Math.PI / 180;

const on = () => (A.settings.beckon || 'on') === 'on';

let now = 0;
const hs = [0, 1].map(() => ({ curled: false, closes: [], cool: 0 }));
const flights = new Map();     // 写真 → { p0, q0, p1, q1, t, dur }

const eye = new THREE.Vector3(), fwd = new THREE.Vector3(), tmp = new THREE.Vector3(), c = new THREE.Vector3();

// 指の曲がり具合（度）：手の甲の骨の向きと、付け根から指先への向きの角度。人差し指・中指・薬指の平均
//   伸ばしている：0〜25°くらい、手招きで曲げた：70〜150°くらい。手の大きさに関係なく測れる
const va = new THREE.Vector3(), vb = new THREE.Vector3();
function curlOf(i){
  let sum = 0, n = 0;
  for (const f of ['index', 'middle', 'ring']){
    const mc = A.handJoint(i, f + '-finger-metacarpal'), pp = A.handJoint(i, f + '-finger-phalanx-proximal'),
          tip = A.handJoint(i, f + '-finger-tip');
    if (!mc || !pp || !tip) continue;
    va.subVectors(pp, mc); vb.subVectors(tip, pp);
    if (va.lengthSq() < 1e-8 || vb.lengthSq() < 1e-8) continue;
    sum += va.angleTo(vb) * 180 / Math.PI; n++;
  }
  return n === 3 ? sum / n : null;
}

function handRaised(i){
  const w = A.handJoint(i, 'wrist');
  if (!w) return false;
  camera.getWorldPosition(eye);
  camera.getWorldDirection(fwd);
  return w.y > eye.y - 0.7 && tmp.copy(w).sub(eye).dot(fwd) > 0.08;
}

// 顔を向けている方向にいちばん近い写真
function lookedPhoto(){
  camera.getWorldPosition(eye);
  camera.getWorldDirection(fwd);
  let best = null, ba = ANGLE;
  for (const m of photos){
    const u = m.userData;
    if (m.parent !== scene || !m.visible || u.splat || u.inParade) continue;
    if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
    c.copy(m.geometry.boundingSphere.center).applyMatrix4(m.matrixWorld);
    const d = c.distanceTo(eye);
    if (d < 0.5) continue;
    // 大きい写真は、写真の端の方を見ていても当たるようにする
    const r = m.geometry.boundingSphere.radius * m.scale.x;
    const a = Math.max(0, fwd.angleTo(tmp.copy(c).sub(eye)) - Math.atan2(r * 0.6, d));
    if (a < ba){ ba = a; best = m; }
  }
  return best;
}

// 目の前に来たときの位置と向き
function targetOf(m){
  const u = m.userData, g = m.geometry.parameters, s = m.scale.x || 1;
  camera.getWorldPosition(eye);
  camera.getWorldDirection(fwd);
  fwd.y = 0;
  if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, -1);
  fwd.normalize();
  // こっちを向いて、まっすぐ立つ
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(-fwd.x, -fwd.z));
  // 目の高さ・正面に合わせる点（写真の中）：いちばん大きい顔 → 人物の頭のあたり → 写真の真ん中
  const fp = new THREE.Vector3();
  const heads = u.heads && u.heads.length ? u.heads : null;
  if (heads){
    let h = heads[0];
    for (const x of heads) if (x.rx * x.ry > h.rx * h.ry) h = x;
    fp.set((h.cx - 0.5) * g.width, (0.5 - h.cy) * g.height, 0);
  } else if (u.layout && u.layout.top !== undefined && u.layout.bottom !== undefined && u.layout.top - u.layout.bottom > 0.05){
    fp.set(u.layout.cx || 0, u.layout.top - 0.1 / s, 0);
  }
  // 写真のいちばん手前（飛び出している所）が、目から決めた距離になるように
  if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
  const front = Math.max(0, m.geometry.boundingBox.max.z) * s;
  const p = eye.clone().addScaledVector(fwd, gap() + front);
  p.sub(fp.multiplyScalar(s).applyQuaternion(q));
  return { p, q };
}

function call(m){
  const { p, q } = targetOf(m);
  const dist = m.position.distanceTo(p);
  flights.set(m, { p0: m.position.clone(), q0: m.quaternion.clone(), p1: p, q1: q, t: 0, dur: Math.min(1.6, 0.6 + dist * 0.2) });
  m.userData.pinned = false;     // 壁・床からはがす
  m.userData.beckon = true;      // 指で押して滑っている途中なら、そちらは止める（poke.js）
  A.autoArranged = false;
}

const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

function fly(dt){
  for (const [m, f] of flights){
    if (!photos.includes(m) || m.parent !== scene){ m.userData.beckon = false; flights.delete(m); continue; }   // 消された・つままれた
    f.t += dt / f.dur;
    const k = ease(Math.min(1, f.t));
    m.position.lerpVectors(f.p0, f.p1, k);
    m.quaternion.slerpQuaternions(f.q0, f.q1, k);
    m.updateMatrixWorld(true);
    if (f.t >= 1){ m.userData.beckon = false; flights.delete(m); }
  }
}

A.frameHooks.push(dt => {
  if (!dt || dt > 0.1) dt = 1 / 72;
  now += dt;
  fly(dt);
  if (!renderer.xr.isPresenting || !on() || !A.handJoint) return;
  for (let i = 0; i < 2; i++){
    const st = hs[i];
    const cu = curlOf(i);
    if (cu === null || !handRaised(i)){ st.closes.length = 0; st.curled = false; continue; }
    if (!st.curled && cu > CLOSE){ st.curled = true; st.closes.push(now); }
    else if (st.curled && cu < OPEN) st.curled = false;
    while (st.closes.length && now - st.closes[0] > WINDOW) st.closes.shift();
    if (st.closes.length >= 2 && !st.curled && now > st.cool){
      st.closes.length = 0;
      st.cool = now + 1.0;
      const m = lookedPhoto();
      if (m){ call(m); A.note && A.note('手招き：写真を呼びました'); }
      else A.note && A.note('呼びたい写真の方を向いてから手招きしてください');
    }
  }
});
