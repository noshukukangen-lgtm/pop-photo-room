// beckon.js — 写真を見ながら素手で手招きすると、その写真が目の前 30cm までスーッと寄ってくる
//   ・手招きの見分け方：手を胸より上・顔より前に上げて、指（人差し指・中指・薬指）を2回曲げ伸ばしする（1.6秒以内）
//     日本式（手のひらを下にして指をパタパタ）でも、手のひらを上にして指をクイクイでも、どちらでもよい
//     人差し指・中指・薬指の3本とも曲げたときだけ数える（人差し指だけ曲げる「つまむ」動きは手招きにならない）
//   ・呼ぶ写真：顔を向けている方向、または目から手招きしている手の方向にある写真（線から 20° 以内）。すでに 50cm より近い写真は呼ばない
//   ・寄ってくる場所：目の前。写真のいちばん手前の所が目から 30cm（調整パネルで 15cm〜1m に変えられる）になるように止まる
//     人物の写真なら、いちばん大きい顔がちょうど目の高さ・正面に来る
//   ・角度：呼ぶ前に自分から見えていた角度のまま来る（傾き・左右の向き・あおむけ加減をリセットしない）。
//     床や天井に寝かせた写真も、そのとき見えていた角度のまま目の前に来る（真横から見た線のようにならない）
//   ・動き：最初はゆっくり動き出し、途中で速くなって、最後はふわっと減速して止まる（遠いほど少し長くかかる。最大1.6秒）
//   ・壁や床に貼ってあった写真も、はがれて寄ってくる。寄ってくる途中でつまむと、その場で止まる
//   調整パネル「手・表示」の「手招きで呼ぶ」で ON / OFF
import * as THREE from 'three';

const A = window.APP;
const { photos, scene, camera, renderer } = A;

const gap = () => A.settings.beckonDist || 0.30;   // 目から写真のいちばん手前までの距離（調整パネル「手招きで来る距離」）
// 指の曲がりは、決まった角度ではなく「直前からどれだけ曲げたか・伸ばしたか」で数える（小さめの手招きや、伸ばしきらない手招きも拾う）
const CURL_UP = 24, CURL_MIN = 52;     // 24°以上曲げて、52°を超えたら「曲げた」（つまむだけなら 3本の平均はここまで曲がらない）
const CURL_DOWN = 18, OPEN_MAX = 72;   // 18°以上伸ばして、72°を下回ったら「伸ばした」
const WINDOW = 2.0;            // この時間の中で2回曲げたら手招き
const LOST = 0.35;             // 手を見失っても、この時間までは数えたのを忘れない（一瞬の見失いで最初からにならないように）
const ANGLE = 20 * Math.PI / 180;

const on = () => (A.settings.beckon || 'on') === 'on';

let now = 0;
const hs = [0, 1].map(() => ({ curled: false, closes: [], cool: 0, ext: null, seen: -9 }));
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

// 呼ぶ写真を選ぶ
//   2本の線で探す：①顔を向けている方向（視線）、②目から手招きしている手の方へ伸ばした線（手を写真に重ねて呼べる）
//   線が写真の上（切り抜きが ON なら人物の所）を通っていれば、その写真（視線を優先）。何枚も通っていれば手前の写真
//   どれも通っていなければ、線からの角度がいちばん小さい写真（写真の端までの角度で測るので、遠くの小さい写真も選べる）
//   ※前は写真を囲む球で測っていたため、近くの大きい写真が広い範囲を横取りして、遠くの写真が呼べないことがあった
const ray = new THREE.Ray(), plane = new THREE.Plane(), hit = new THREE.Vector3(), nrm = new THREE.Vector3(), q = new THREE.Quaternion();
const lp = new THREE.Vector3(), cp = new THREE.Vector3(), dir = new THREE.Vector3();
function scoreFor(m, origin, d){
  const g = m.geometry.parameters, u = m.userData;
  m.getWorldQuaternion(q);
  nrm.set(0, 0, 1).applyQuaternion(q);
  m.getWorldPosition(cp);
  plane.setFromNormalAndCoplanarPoint(nrm, cp);
  ray.set(origin, d);
  let dist = origin.distanceTo(cp);
  if (ray.intersectPlane(plane, hit)){
    m.worldToLocal(lp.copy(hit));
    const ux = lp.x / g.width + 0.5, uy = lp.y / g.height + 0.5;
    if (ux >= 0 && ux <= 1 && uy >= 0 && uy <= 1){
      const cut = m.material && m.material.uniforms && m.material.uniforms.uCut && m.material.uniforms.uCut.value > 0.5;
      let solid = true;
      if (cut && u.M){
        const x = Math.round(ux * (u.gw - 1)), y = Math.round((1 - uy) * (u.gh - 1));
        solid = u.M[y * u.gw + x] >= (A.settings.thresh || 0.5);
      }
      if (solid) return { a: 0, dist: origin.distanceTo(hit) };
    }
    // 写真の面の上で、線にいちばん近い写真の中の点までの角度
    lp.x = Math.max(-g.width / 2, Math.min(g.width / 2, lp.x));
    lp.y = Math.max(-g.height / 2, Math.min(g.height / 2, lp.y)); lp.z = 0;
    m.localToWorld(lp);
    return { a: d.angleTo(dir.copy(lp).sub(origin)), dist };
  }
  return { a: d.angleTo(dir.copy(cp).sub(origin)), dist };
}
function lookedPhoto(i){
  camera.getWorldPosition(eye);
  camera.getWorldDirection(fwd);
  const rays = [fwd.clone()];
  const hand = A.handJoint(i, 'middle-finger-phalanx-proximal');
  if (hand){ const hd = hand.clone().sub(eye); if (hd.lengthSq() > 1e-4) rays.push(hd.normalize()); }
  // 線ごとにいちばん合う写真を探す。視線が写真の上を通っていれば視線を優先、次に手の線、どちらも外れていれば角度の小さい方
  const bests = rays.map(d => {
    let best = null, bs = { a: ANGLE, dist: Infinity };
    for (const m of photos){
      const u = m.userData;
      if (m.parent !== scene || !m.visible || u.splat || u.inParade || u.beckon) continue;
      if (!m.geometry || !m.geometry.parameters || !m.geometry.parameters.width) continue;
      m.getWorldPosition(c);
      if (c.distanceTo(eye) < 0.5) continue;
      const s = scoreFor(m, eye, d);
      if (s.a < bs.a - 1e-6 || (s.a === 0 && bs.a === 0 && s.dist < bs.dist)){ bs = s; best = m; }
    }
    return { m: best, a: bs.a };
  });
  const onPhoto = bests.find(b => b.m && b.a === 0);
  if (onPhoto) return onPhoto.m;
  const b = bests.filter(x => x.m).sort((x, y) => x.a - y.a)[0];
  return b ? b.m : null;
}

// 目の前に来たときの位置と向き
function targetOf(m){
  const u = m.userData, g = m.geometry.parameters, s = m.scale.x || 1;
  camera.getWorldPosition(eye);
  camera.getWorldDirection(fwd);
  fwd.y = 0;
  if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, -1);
  fwd.normalize();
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
  // 角度は、呼ぶ前に自分から見えていたまま：「写真のあった方向」から「正面」へ回した分だけ、写真も一緒に回す
  const d0 = m.localToWorld(fp.clone()).sub(eye), flat = Math.hypot(d0.x, d0.z);
  const turn = flat > 0.05 ? Math.atan2(-fwd.x, -fwd.z) - Math.atan2(-d0.x, -d0.z) : 0;
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), turn).multiply(m.quaternion);
  //   上下は、寝かせた写真（床・天井）だけ合わせる。立っている写真は、見下ろしていても傾けない
  const lie = Math.min(1, Math.max(0, (Math.abs(nrm.set(0, 0, 1).applyQuaternion(m.quaternion).y) - 0.6) / 0.25));
  if (lie > 0){
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x);                     // 自分から見て右
    q.premultiply(new THREE.Quaternion().setFromAxisAngle(right, -Math.atan2(d0.y, flat) * lie));
  }
  // 写真のいちばん手前（飛び出している所・斜めなら手前の端）が、目から決めた距離になるように
  if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
  const bb = m.geometry.boundingBox;
  let front = 0;
  for (let k = 0; k < 8; k++){
    c.set(k & 1 ? bb.max.x : bb.min.x, k & 2 ? bb.max.y : bb.min.y, k & 4 ? bb.max.z : bb.min.z).sub(fp).multiplyScalar(s).applyQuaternion(q);
    front = Math.max(front, -c.dot(fwd));
  }
  const p = eye.clone().addScaledVector(fwd, gap() + front);
  p.sub(fp.multiplyScalar(s).applyQuaternion(q));
  return { p, q };
}

A.beckonTarget = targetOf;      // 確かめ用
function call(m){
  A.waveDrop && A.waveDrop(m);
  const { p, q } = targetOf(m);
  const dist = m.position.distanceTo(p);
  flights.set(m, { p0: m.position.clone(), q0: m.quaternion.clone(), p1: p, q1: q, t: 0, dur: Math.min(1.6, 0.6 + dist * 0.2) });
  if (m.userData.pinned) m.userData.noTurn = true;   // 貼ってあった写真は、はがれて来たあとも「こっちを向く」で角度を変えない（つかむと解除：follow.js）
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
  A.handUp = false;
  if (!renderer.xr.isPresenting || !on() || !A.handJoint) return;
  A.handUp = handRaised(0) || handRaised(1) || flights.size > 0;     // 手を上げている間は、動画の入れ替えを待たせる（vidpool.js）
  for (let i = 0; i < 2; i++){
    const st = hs[i];
    const cu = curlOf(i);
    const holding = !!(A.heldBy && A.heldBy(i));       // 写真をつまんでいる手は数えない
    if (holding || cu === null || !handRaised(i)){
      if (holding || now - st.seen > LOST){ st.closes.length = 0; st.curled = false; st.ext = null; }
      continue;
    }
    st.seen = now;
    if (st.ext === null) st.ext = cu;
    if (!st.curled){
      st.ext = Math.min(st.ext, cu);                    // いちばん伸びたところ
      if (cu > st.ext + CURL_UP && cu > CURL_MIN){ st.curled = true; st.ext = cu; st.closes.push(now); }
    } else {
      st.ext = Math.max(st.ext, cu);                    // いちばん曲がったところ
      if (cu < st.ext - CURL_DOWN && cu < OPEN_MAX){ st.curled = false; st.ext = cu; }
    }
    while (st.closes.length && now - st.closes[0] > WINDOW) st.closes.shift();
    if (st.closes.length >= 2 && !st.curled && now > st.cool){
      for (const s of hs){ s.closes.length = 0; s.cool = now + 1.0; }     // 両手で招いても、呼ぶのは1枚だけ
      const m = lookedPhoto(i);
      if (m){ call(m); A.note && A.note('手招き：写真を呼びました'); }
      else A.note && A.note('呼びたい写真の方を向いてから手招きしてください');
    }
  }
});
