// follow.js — 写真が見ている人の方をゆっくり向く
//   ・回るのは横方向（縦の軸まわり）だけ。傾けて置いた写真は回らない
//   ・壁・床・天井に貼り付けた写真は回らない（つかみ直すと解除）
//   ・置いた向き（baseQ）は別に覚えておき、保存にはそちらを使う
import * as THREE from 'three';

const A = window.APP;
const { photos, settings, camera, renderer } = A;

const camP = new THREE.Vector3(), pos = new THREE.Vector3(), up = new THREE.Vector3(), fwd = new THREE.Vector3();
const qYaw = new THREE.Quaternion(), Y = new THREE.Vector3(0, 1, 0);
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const EASE = 0.12;   // 1フレームでどれくらい追いつくか（小さいほどゆっくり）

// 壁・床・天井に貼り付けたら、回らないようにする
const origSnap = A.applySnap;
A.applySnap = (m, s) => {
  origSnap(m, s);
  m.userData.pinned = s.type === 'flat';
};

function update(){
  const f = settings.follow || 0;
  camera.getWorldPosition(camP);
  for (const m of photos){
    const u = m.userData;
    if (m.parent !== A.scene){            // つかんでいる間は何もしない
      u.baseQ = null; u.pinned = false; u.noTurn = false; u.yawOff = 0;
      continue;
    }
    if (u.inParade){ u.baseQ = null; u.yawOff = 0; continue; }   // 歩いている写真の向きは「写真が歩いてくる」が決める
    // ほかの処理（並べ直し・吸い付き・復元）で向きが変わったら、それを新しい「置いた向き」にする
    if (!u.baseQ || !u.lastQ || m.quaternion.angleTo(u.lastQ) > 1e-4){
      u.baseQ = m.quaternion.clone();
      u.yawOff = 0;
    }
    let target = 0;
    up.set(0, 1, 0).applyQuaternion(u.baseQ);
    if (f > 0 && !u.pinned && !u.noTurn && up.y > 0.9){
      fwd.set(0, 0, 1).applyQuaternion(u.baseQ);
      const baseYaw = Math.atan2(fwd.x, fwd.z);
      m.getWorldPosition(pos);
      const camYaw = Math.atan2(camP.x - pos.x, camP.z - pos.z);
      target = wrap(camYaw - baseYaw) * f;
    }
    const next = u.yawOff + wrap(target - u.yawOff) * EASE;
    if (Math.abs(next - u.yawOff) > 1e-5){
      u.yawOff = next;
      qYaw.setFromAxisAngle(Y, u.yawOff);
      m.quaternion.copy(qYaw).multiply(u.baseQ);
    }
    u.lastQ = m.quaternion.clone();
  }
}

// 毎フレーム、描く直前に向きを更新する
const origRender = renderer.render.bind(renderer);
renderer.render = (scene, cam) => { update(); origRender(scene, cam); };

// =====================================================================
// 写真が歩いてくる（調整パネル「動画・動き」→「写真が歩いてくる」）
//   ・部屋の写真が全員、1つの輪になった道を順番に歩く。向こうから近づいてきて、自分の正面 1m で止まり、
//     上下に揺れてから、横を通り抜けて後ろへ回り、また向こうから戻ってくる（ずっとくり返す）
//   ・誰かが正面で止まっている間は、列の全員が止まって待つ（じっくり見られるように）
//   ・道の場所は、始めたときに立っていた場所と向きで決めて覚えておく。自分が動き回っても道は動かない
//   ・歩く速さ・前で止まる時間・揺れの速さ・揺れの高さは調整パネルで変えられる
//   ・「歩くのを一時停止」で列の歩きだけ止められる（正面の人の揺れは止まらない。止まる時間も数えない）
//   ・OFF にする・VRを出ると、全員元の場所に戻る
//   ・歩いている写真をつかんでも、列からは抜けない。つかんでいる間は手で動かせて、離すと列の自分の場所へ
//     すっと戻って歩き続ける。つかんで変えた大きさ・高さ（上下にずらした分）・傾き・左右の向き（歩く方向からのずれ）は、
//     そのあとも覚えて歩く。
//     歩いている間は、離しても壁・床に吸い付かない
//   ・正面で止まっている写真をつかんで動かすと、離した場所が新しい「止まる場所」になり、次の写真からもそこで止まる。
//     止まる場所は「写真が歩いてくる」を OFF にするかVRを出るまで覚えておく（並べ直しても変わらない）
//   ・向き：歩いている間は進む方向を向く（近づいてきても、こっちを見るために振り向かない）。正面で止まったときは
//     歩き始めた立ち位置の方を向いたまま（自分が近づいたり横に動いたりしても、追いかけて向かない）。
//     向きを変えるときは、くるっと急に回らずに少しずつ回る（「こっちを向く」の設定は使わない）
// =====================================================================
const STOP_DIST = 1.0;         // 自分の前で止まる距離（m）
const SPACING = 1.2;           // 列の間隔（m）
const TURN = 4;                // 向きを変える速さ（大きいほど速く回る。4 でおよそ0.5秒で向き直る）
const dir = new THREE.Vector3(), fwdQ = new THREE.Vector3(), qTmp = new THREE.Quaternion();
let parade = null, xrStart = 0, anchor = null;   // anchor：道の場所（始めたときの立ち位置と向き）。OFF にするかVRを出るまで変えない
const pHead = new THREE.Vector3(), pFwd = new THREE.Vector3(), pPt = new THREE.Vector3();

// 道（自分から見て x＝右、z＝前）。最初の点が「止まる場所」。k で道全体を大きくする（写真が多いとき）
//   止まる場所（sx, sz）は、止まっている写真を手で動かすと変わる。すれ違う所・近づいてくる所も一緒に動く
function makeLoop(k, sx = 0, sz = STOP_DIST){
  const P = (x, z) => new THREE.Vector3(x, 0, z);
  let r = Math.hypot(sx, sz);
  const nx = r > 0.05 ? sx / r : 0, nz = r > 0.05 ? sz / r : 1;   // 自分から止まる場所へ向かう向き
  return new THREE.CatmullRomCurve3([
    P(sx, sz),                                     // 止まる場所（はじめは正面 1m）
    P(sx + nz * 0.7 - nx * 0.85, sz - nx * 0.7 - nz * 0.85),   // 右横をすれ違う
    P(1.0 * k, -1.3 * k),      // 右うしろ
    P(0, -2.4 * k),            // うしろ
    P(-2.2 * k, -0.8 * k),     // 左
    P(-2.4 * k, 2.0 * k),      // 左前
    P(-1.0 * k, 3.6 * k),      // 遠く
    P(0, 3.2 * k),             // 正面の遠く
    P(sx + nx * 1.0, sz + nz * 1.0),               // 止まる場所へまっすぐ近づいてくる
  ], true, 'centripetal');
}
function members(){
  return photos.filter(m => m.parent === A.scene && m.userData.layout);
}
function startParade(){
  const list = members();
  if (!list.length) return;
  if (!anchor){
    camera.getWorldPosition(pHead);
    camera.getWorldDirection(pFwd);
    pFwd.y = 0;
    if (pFwd.lengthSq() < 1e-4) pFwd.set(0, 0, -1);
    pFwd.normalize();
    anchor = { head: pHead.clone(), fwd: pFwd.clone(), right: new THREE.Vector3().crossVectors(pFwd, Y).normalize(),
               sx: 0, sz: STOP_DIST };   // sx・sz：止まる場所
  }
  pHead.copy(anchor.head);
  const { curve, k } = loopFor(list.length);
  const len = curve.getLength();
  const gap = len / list.length;
  parade = {
    head: anchor.head, fwd: anchor.fwd, right: anchor.right, curve, len, k,
    dist: 0, stopUntil: 0, stopping: null, last: performance.now(),
    list: list.map((m, i) => {
      const L = m.userData.layout, s = m.userData.userScale || L.s;
      // 1人目は最初から正面で止まる。ほかの人は道の後ろの方に並ぶ
      //   dy：つかんで上下にずらした分。held：いま手でつかまれているか
      return { m, off: (len - i * gap) % len, s, dy: 0, held: false, orig: { p: m.position.clone(), q: m.quaternion.clone(), sc: m.scale.clone() } };
    }),
  };
  // 最初の1人は正面で止まって揺れるところから
  if (settings.stopSec > 0){ parade.stopping = parade.list[0]; parade.stopUntil = performance.now() + settings.stopSec * 1000; }
}
function endParade(restore){
  if (!parade) return;
  for (const e of parade.list) e.m.userData.inParade = false;
  if (restore) for (const e of parade.list){
    if (!photos.includes(e.m) || e.m.parent !== A.scene) continue;
    e.m.position.copy(e.orig.p); e.m.quaternion.copy(e.orig.q); e.m.scale.copy(e.orig.sc);
    e.m.userData.baseQ = null;
  }
  parade = null;
}
// 写真の枚数に合わせた道（足りなければ大きくする）
function loopFor(n){
  let curve = makeLoop(1, anchor.sx, anchor.sz), k = 1;
  const need = n * SPACING;
  if (curve.getLength() < need){ k = need / curve.getLength(); curve = makeLoop(k, anchor.sx, anchor.sz); }
  return { curve, k };
}
// 止まる場所を (sx, sz) に移す。道を作り直し、みんなの道の上での位置（何割進んだか）はそのまま
function moveStop(sx, sz){
  anchor.sx = sx; anchor.sz = sz;
  const curve = makeLoop(parade.k, sx, sz);
  const f = curve.getLength() / parade.len;
  parade.curve = curve;
  parade.len *= f;
  parade.dist *= f;
  for (const e of parade.list) e.off *= f;
}
const posOf = (e, d) => (((d + e.off) % parade.len) + parade.len) % parade.len;
function updateParade(){
  const on = settings.parade === 'on' && renderer.xr.isPresenting && !(A.isSwitchingRoom && A.isSwitchingRoom());
  if (!on){
    if (parade) endParade(true);
    if (settings.parade !== 'on' || !renderer.xr.isPresenting) anchor = null;
    return;
  }
  if (!parade){
    if (performance.now() - xrStart > 2000) startParade();   // VRに入ってすぐの並べ直しが終わってから
    return;
  }
  // つかまれた・消された写真は列から抜ける（つかんだ写真は、離した場所にそのまま残る）
  //   消された写真だけ列から抜ける。つかまれている写真は列に残し、手で動かしている間は動かさない
  parade.list = parade.list.filter(e => {
    const keep = photos.includes(e.m);
    if (!keep) e.m.userData.inParade = false;
    return keep;
  });
  if (parade.stopping && !parade.list.includes(parade.stopping)){ parade.stopping = null; parade.stopUntil = 0; }
  if (!parade.list.length){ parade = null; return; }
  const now = performance.now();
  const dt = Math.min(0.1, (now - parade.last) / 1000);
  parade.last = now;
  const paused = settings.paradePause === 'on';
  if (paused) parade.stopUntil += dt * 1000;                  // 一時停止中は、止まる時間も数えない
  else if (now >= parade.stopUntil){
    if (parade.stopping){ parade.stopping = null; parade.dist += 0.02; }   // 止まっていた人を少し動かしてから歩き出す
    const prev = parade.dist;
    parade.dist += settings.walkSpd * dt;
    // 誰かが「止まる場所」を通り過ぎたら、ちょうどそこで止める
    if (settings.stopSec > 0){
      for (const e of parade.list){
        const a = posOf(e, prev), b = posOf(e, parade.dist);
        if (b < a){                                  // 一周して道の始まり（＝止まる場所）を越えた
          parade.dist -= b;
          parade.stopping = e;
          parade.stopUntil = now + settings.stopSec * 1000;
          break;
        }
      }
    }
  }
  camera.getWorldPosition(pHead);
  const t = now / 1000;
  for (const e of parade.list){
    const L = e.m.userData.layout;
    if (e.m.parent !== A.scene){                      // つかまれている間は手にまかせる
      if (!e.held) e.atStop = e === parade.stopping;   // 正面で止まっているときにつかんだか
      e.held = true;
      continue;
    }
    if (e.held){
      // 正面で止まっている写真を動かしたら、そこを新しい「止まる場所」にする（次の写真からもそこで止まる）
      if (e.atStop){
        fwdQ.set(1, 0, 0).applyQuaternion(e.m.quaternion);   // 写真の真ん中から人の位置へずらした分を戻す
        pPt.copy(e.m.position).addScaledVector(fwdQ, e.m.scale.x * L.cx).sub(parade.head);
        moveStop(pPt.dot(parade.right), pPt.dot(parade.fwd));
        e.atStop = false;
      }
      // 離した：つかんで変えた大きさと高さを覚えて、今いる場所から列の自分の場所へすっと戻る
      e.held = false;
      e.s = e.m.scale.x;
      e.orig.sc.setScalar(e.s);                       // 歩くのをやめたときも、変えた大きさのまま元の場所に戻す
      e.dy = e.m.position.y - baseY(e, L);
      e.from = e.m.position.clone();
      e.blend = 1;
      fwdQ.set(0, 0, 1).applyQuaternion(e.m.quaternion);
      e.yaw = Math.atan2(fwdQ.x, fwdQ.z);             // 今の向きから少しずつ進む方向へ向き直る
      // 手で傾けた分（左右・前後の傾き）を覚えておく。向き（左右に回る分）だけは歩く方向にまかせる
      qTmp.setFromAxisAngle(Y, e.yaw).invert();
      e.tilt = qTmp.multiply(e.m.quaternion).clone();
      e.relYaw = e.yaw;                               // 手で回した向き（左右）も、歩く方向からのずれとして覚える（下で計算）
    }
    const u = posOf(e, parade.dist) / parade.len;
    const lp = parade.curve.getPointAt(u);
    pPt.copy(parade.head).addScaledVector(parade.right, lp.x).addScaledVector(parade.fwd, lp.z);
    // 全身は毎回いまの床の高さで立たせる（歩いている途中で床を認識し直しても沈まない）。つかんでずらした高さを足す
    let y = baseY(e, L) + e.dy;
    if (e === parade.stopping){
      // 揺れは足元から上にだけ（下に揺れると床に沈むため）。0 → 揺れの高さ → 0 をくり返す
      if (settings.bobSpd > 0) y += settings.bobAmp * (1 - Math.cos(t * Math.PI * 2 * settings.bobSpd)) / 2;
    } else if (!parade.stopping && !paused) {
      y += 0.015 * Math.abs(Math.sin(t * Math.PI * 1.8));      // 歩いているときの小さな弾み
    }
    // 向き：正面で止まっている人はこっちを向く。それ以外（歩いている・一時停止中）は進む方向を向く
    if (e === parade.stopping){
      dir.set(parade.head.x - pPt.x, 0, parade.head.z - pPt.z);   // 歩き始めた立ち位置の方。自分が近づいても追いかけて向かない
    } else {
      const tg = parade.curve.getTangentAt(u);
      dir.set(0, 0, 0).addScaledVector(parade.right, tg.x).addScaledVector(parade.fwd, tg.z);
    }
    if (dir.lengthSq() > 1e-6){
      let goal = Math.atan2(dir.x, dir.z);
      if (e.relYaw !== undefined){                    // 離した直後：そのときの向きと、本来向く方向とのずれを覚える
        e.yawOff = wrap(e.relYaw - goal);
        e.yaw = e.relYaw;
        e.relYaw = undefined;
      }
      goal += e.yawOff || 0;                          // 手で回した分だけ、いつもずらして向く
      if (e.yaw === undefined) e.yaw = goal;
      else e.yaw += wrap(goal - e.yaw) * (1 - Math.exp(-dt * TURN));
    }
    e.m.userData.inParade = true;
    e.m.scale.setScalar(e.s);
    e.m.position.set(pPt.x, y, pPt.z);
    e.m.quaternion.setFromAxisAngle(Y, e.yaw || 0);
    if (e.tilt) e.m.quaternion.multiply(e.tilt);      // つかんで傾けた分をそのまま保つ
    e.m.translateX(-e.s * L.cx);
    if (e.blend > 0){                                  // 離した場所から列の場所へ、0.4秒ほどでなめらかに戻る
      e.blend = Math.max(0, e.blend - dt / 0.4);
      const k = e.blend * e.blend * (3 - 2 * e.blend);
      e.m.position.lerp(e.from, k);
    }
  }
}
// 列での基本の高さ（ずらす前）：全身は床に立たせ、上半身は頭のてっぺんが歩き始めた目の高さより少し上
function baseY(e, L){
  return L.fullBody ? A.groundY() - e.s * L.bottom : parade.head.y + 0.15 - e.s * L.top;
}
renderer.xr.addEventListener('sessionstart', () => { xrStart = performance.now(); });
renderer.xr.addEventListener('sessionend', () => { endParade(true); anchor = null; });
// 並べ直したときは、並べ直した場所を新しい「元の場所」にして歩き直す（道の場所は変えない）
//   歩いている途中で写真を足したときも、「並べ直す」を押せば列に入る
const origArrangeP = A.arrangeAround;
A.arrangeAround = (...args) => { const was = !!parade; endParade(was); origArrangeP(...args); };
// OFF にしたときに全員元に戻るよう、設定を変えたらすぐ確かめる
const origRender2 = renderer.render;
renderer.render = (scene, cam) => { updateParade(); origRender2(scene, cam); };
