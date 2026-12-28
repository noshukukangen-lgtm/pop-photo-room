// beckon.js — 写真を見ながら素手で手招きすると、その写真が目の前 30cm までスーッと寄ってくる
//   ・手招きの見分け方：手を顔の前（視界の中）に上げて、指（人差し指・中指・薬指）を続けて2回曲げ伸ばしする
//     日本式（手のひらを下にして指をパタパタ）でも、手のひらを上にして指をクイクイでも、どちらでもよい
//   ・手招きに数えない動き（勝手に来ないように）：
//     3本のうち1本でも曲がりが浅い（つまむ）・握ったまま止まる・腕ごと大きく動かしている・手を下ろしている・
//     写真を持っている間と離した直後・パネルのボタンを指している間と直後・写真が飛んでいる間
//     1枚呼んだあとは、いったん手招きをやめるまで次を数えない（招き続けて2枚目・3枚目が来ないように）
//   ・どのくらい厳しく見るかは、調整パネル「手・表示」の「手招きの反応」（控えめ＝3回招く・ふつう・敏感）
//   ・呼ぶ写真：顔を向けている方向、または目から手招きしている手の方向にある写真（線から 12° 以内。「手招きの反応」で変わる）。すでに 50cm より近い写真は呼ばない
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
//   up / min：これだけ曲げて、この角度を超えたら「曲げた」　down / open：これだけ伸ばして、この角度を下回ったら「伸ばした」（3本の平均）
//   each：1本ずつでも、これより曲がっていること　n：曲げる回数　low：目からどれだけ下の手まで見るか　view：視線から手までの角度
//   move：招いている間に手首が動いてよい距離　hold：曲げたまま止まってよい時間　gap：次に曲げるまでの時間　ang：写真を探す範囲
const LEVELS = {
  low:  { up: 34, min: 58, down: 24, open: 66, each: 46, n: 3, low: 0.45, view: 50, move: 0.15, hold: 0.7, gap: 0.9, ang: 8 },
  mid:  { up: 28, min: 54, down: 20, open: 70, each: 40, n: 2, low: 0.50, view: 60, move: 0.20, hold: 0.8, gap: 1.1, ang: 12 },
  high: { up: 24, min: 52, down: 18, open: 72, each: 0,  n: 2, low: 0.70, view: 85, move: 0.50, hold: 2.0, gap: 2.0, ang: 20 },
};
const lv = () => LEVELS[A.settings.beckonSense] || LEVELS.mid;
const LOST = 0.35;             // 手を見失っても、この時間までは数えたのを忘れない（一瞬の見失いで最初からにならないように）
const AFTER = 0.6;             // 写真を離した・パネルのボタンから外れたあと、数え始めるまでの時間
const REST = 0.8;              // 1枚呼んだあと、これだけ指が止まったら次を数える

const on = () => (A.settings.beckon || 'on') === 'on';

let now = 0;
const hs = [0, 1].map(() => ({ curled: false, closes: [], ext: null, seen: -9, busy: -9, since: 0, fmin: null, at: new THREE.Vector3() }));
let mute = 0;                  // この時刻までは数えない（呼んだあと）
const flights = new Map();     // 写真 → { p0, q0, p1, q1, t, dur }

const eye = new THREE.Vector3(), fwd = new THREE.Vector3(), tmp = new THREE.Vector3(), c = new THREE.Vector3();

// 指の曲がり具合（度）：手の甲の骨の向きと、付け根から指先への向きの角度。人差し指・中指・薬指の平均
//   伸ばしている：0〜25°くらい、手招きで曲げた：70〜150°くらい。手の大きさに関係なく測れる
const va = new THREE.Vector3(), vb = new THREE.Vector3();
const fc = [0, 0, 0];          // 1本ずつの曲がり
function curlOf(i){
  let sum = 0, n = 0;
  for (const f of ['index', 'middle', 'ring']){
    const mc = A.handJoint(i, f + '-finger-metacarpal'), pp = A.handJoint(i, f + '-finger-phalanx-proximal'),
          tip = A.handJoint(i, f + '-finger-tip');
    if (!mc || !pp || !tip) continue;
    va.subVectors(pp, mc); vb.subVectors(tip, pp);
    if (va.lengthSq() < 1e-8 || vb.lengthSq() < 1e-8) continue;
    fc[n] = va.angleTo(vb) * 180 / Math.PI;
    sum += fc[n]; n++;
  }
  return n === 3 ? sum / n : null;
}

const rel = new THREE.Vector3();        // 目から見た手首の位置
function handRaised(i, L){
  const w = A.handJoint(i, 'wrist');
  if (!w) return false;
  camera.getWorldPosition(eye);
  camera.getWorldDirection(fwd);
  rel.copy(w).sub(eye);
  if (!(rel.y > -L.low && rel.dot(fwd) > 0.08)) return false;
  // 手が視界の中にあるか（中指の付け根で見る）
  const k = A.handJoint(i, 'middle-finger-phalanx-proximal') || w;
  return tmp.copy(k).sub(eye).angleTo(fwd) < L.view * Math.PI / 180;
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
    let best = null, bs = { a: lv().ang * Math.PI / 180, dist: Infinity };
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
  A.handUp = handRaised(0, LEVELS.high) || handRaised(1, LEVELS.high) || flights.size > 0;     // 手を上げている間は、動画の入れ替えを待たせる（vidpool.js）
  const L = lv();
  const reset = st => { st.closes.length = 0; st.curled = false; st.ext = null; st.fmin = null; };
  for (let i = 0; i < 2; i++){
    const st = hs[i];
    // 写真をつまんでいる（どちらの手でも）・パネルのボタンを指している間と、その直後は数えない
    if (A.heldBy && (A.heldBy(0) || A.heldBy(1)) || A.pointing && A.pointing(i)) st.busy = now;
    if (now - st.busy < AFTER || flights.size){ reset(st); if (flights.size) mute = Math.max(mute, now + REST); continue; }
    const cu = curlOf(i);
    if (cu === null || !handRaised(i, L)){
      if (now - st.seen > LOST) reset(st);
      continue;
    }
    st.seen = now;
    if (st.ext === null) st.ext = cu;
    if (!st.fmin) st.fmin = [...fc];
    // 腕ごと動かしている（手を振る・物に手を伸ばす）なら、数え直す
    if (st.closes.length && rel.distanceTo(st.at) > L.move) st.closes.length = 0;
    if (!st.curled){
      st.ext = Math.min(st.ext, cu);                    // いちばん伸びたところ
      for (let k = 0; k < 3; k++) st.fmin[k] = Math.min(st.fmin[k], fc[k]);
      // 3本とも曲がったか（つまむ・指差しは、ほかの指の曲がり方がそろわない）
      const all = fc.every((v, k) => v > L.each && v - st.fmin[k] > L.up * 0.5);
      // つまむ動きは、人差し指だけが深く曲がる（薬指の曲げた量が、人差し指の6割に届かない）
      const pinch = fc[2] - st.fmin[2] < (fc[0] - st.fmin[0]) * 0.6;
      if (cu > st.ext + L.up && cu > L.min && !pinch && (all || !L.each)){
        st.curled = true; st.ext = cu; st.since = now;
        if (now < mute) mute = Math.max(mute, now + REST);            // 呼んだあとも招き続けている
        else {
          if (!st.closes.length) st.at.copy(rel);
          st.closes.push(now);
        }
      }
    } else {
      st.ext = Math.max(st.ext, cu);                    // いちばん曲がったところ
      if (now - st.since > L.hold) st.closes.length = 0;              // 握ったまま
      if (cu < st.ext - L.down && cu < L.open){ st.curled = false; st.ext = cu; st.fmin = [...fc]; st.since = now; }
    }
    // 間があいたら数え直す
    if (!st.curled && st.closes.length && now - st.closes[st.closes.length - 1] > L.gap) st.closes.length = 0;
    if (st.closes.length >= L.n && !st.curled){
      for (const s of hs) reset(s);                     // 両手で招いても、呼ぶのは1枚だけ
      mute = now + REST;
      const m = lookedPhoto(i);
      if (m){ call(m); A.note && A.note('手招き：写真を呼びました'); }
      else A.note && A.note('呼びたい写真の方を向いてから手招きしてください');
    }
  }
});
