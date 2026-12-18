// lod.js — 遠くの写真だけ、形（板の網）を粗くして軽くする
//   写真の立体は、ふだん長い辺 256 分割の網で作っている（1枚で約10万個の三角形。裏の影も同じ網を描くので約20万個）。
//   遠くの写真では網の1マスが画面の1〜2ピクセルより小さくなり、細かくしても見た目は変わらないので、分割を減らす。
//     ・3.5m より遠い：長い辺 128 分割（三角形 1/4）
//     ・7m より遠い ：長い辺 64 分割（三角形 1/16）
//   距離は写真の大きさで割って測る（大きく伸ばした写真は、そのぶん近くと同じ扱いにする）。
//   色（写真の画像）と切り抜きの縁はテクスチャで決まるので、網を粗くしても変わらない。
//   「段差で切り離す」の効き方も、網の粗さに合わせて直すので、斜めから見たときの縁の見え方も変わらない。
//   行き来でチラつかないように、戻すときは 1割手前まで近づいてから戻す。
//   近づいて「近づいたら高画質」で形を細かくしている写真には触らない。
//   調整パネル「遠くの写真の形を軽く」で ON / OFF を切り替えられる（見比べ用）
import * as THREE from 'three';

const A = window.APP;
const { photos, renderer, camera } = A;

const BASE = 256;
const TIERS = [ { seg: 256, d: 0 }, { seg: 128, d: 3.5 }, { seg: 64, d: 7.0 } ];
const BACK = 0.9;     // 戻すときは、しきい値の 9割まで近づいてから

// 写真ごと：{ tier, geos: { 256: geo, 128: geo, 64: geo } }
const state = new Map();

const eye = new THREE.Vector3(), p = new THREE.Vector3();
// 写真の面の中で自分の目にいちばん近い点までの距離を、写真の大きさ（拡大率）で割ったもの
function relDist(m){
  const g = m.geometry && m.geometry.parameters;
  if (!g || !g.width) return 0;
  camera.getWorldPosition(eye);
  m.worldToLocal(p.copy(eye));
  const cx = Math.max(-g.width / 2, Math.min(g.width / 2, p.x));
  const cy = Math.max(-g.height / 2, Math.min(g.height / 2, p.y));
  return Math.hypot(p.x - cx, p.y - cy, p.z);   // ローカル座標なので、拡大率で割ったのと同じ
}

function makeGeo(m, seg){
  const g = m.geometry.parameters, aspect = g.width / g.height;
  const segX = aspect >= 1 ? seg : Math.max(2, Math.round(seg * aspect));
  const segY = aspect >= 1 ? Math.max(2, Math.round(seg / aspect)) : seg;
  return new THREE.PlaneGeometry(g.width, g.height, segX, segY);
}

// 「段差で切り離す」：網が粗いと段差の傾きが緩く計算されるので、そのぶんしきい値も下げて同じ所で切れるようにする
function fixTear(m, seg){
  const k = seg / BASE;
  for (const mat of [m.material, m.userData.back && m.userData.back.material]){
    if (!mat || !mat.uniforms || !mat.uniforms.uTear) continue;
    const u = mat.userData;
    if (u.tearBase === undefined || k === 1) u.tearBase = mat.uniforms.uTear.value / (u.tearK || 1);
    mat.uniforms.uTear.value = u.tearBase * k;
    u.tearK = k;
  }
}

function setTier(m, st, tier){
  const seg = TIERS[tier].seg;
  if (!st.geos[seg]) st.geos[seg] = makeGeo(m, seg);
  const geo = st.geos[seg];
  m.geometry = geo;
  if (m.userData.back) m.userData.back.geometry = geo;
  A.applyGeometry(m);          // 今の調整（飛び出し量など）で形を作る
  fixTear(m, seg);
  st.tier = tier;
}

function release(st, keep){
  for (const k in st.geos) if (st.geos[k] !== keep) st.geos[k].dispose();
}

function want(st, d){
  let t = 0;
  for (let i = TIERS.length - 1; i > 0; i--){
    const lim = TIERS[i].d * (st.tier >= i ? BACK : 1);
    if (d >= lim){ t = i; break; }
  }
  return t;
}

function tick(){
  // 消された写真：今ついている網は写真と一緒に手放されるので、残りを手放す
  for (const [m, st] of state){
    if (photos.includes(m)) continue;
    release(st, m.geometry);
    state.delete(m);
  }
  const on = renderer.xr.isPresenting && (A.settings.lod || 'on') === 'on';
  let changed = 0;
  for (const m of photos){
    const u = m.userData;
    if (!u || !u.G || !u.back || u.splat || u.video || u.isVideo || u.hiShape) continue;
    let st = state.get(m);
    if (!st){
      if (!on) continue;
      // 元の網（256分割）を覚えておく。ほかの所が形を作り直していたら（顔合わせなど）それに合わせる
      st = { tier: 0, geos: { [BASE]: m.geometry } };
      state.set(m, st);
    }
    if (st.geos[TIERS[st.tier].seg] !== m.geometry){
      // ほかの所（高画質など）が網を替えた：今の網を元の網として覚え直す
      release(st, m.geometry);
      st.geos = { [BASE]: m.geometry }; st.tier = 0; fixTear(m, BASE);
    }
    const t = on ? want(st, relDist(m)) : 0;
    if (t === st.tier) continue;
    setTier(m, st, t);
    // 1回に作り直すのは2枚まで（まとめてやってカクッとしないように）
    if (++changed >= 2) break;
  }
}
setInterval(tick, 300);

// 調整を変えたとき（飛び出し量・段差で切り離すなど）も、粗い網の写真に正しく効くようにする
const applyLook = A.applyLook;
A.applyLook = (...a) => {
  const r = applyLook(...a);
  for (const [m, st] of state){
    const seg = TIERS[st.tier].seg;
    for (const mat of [m.material, m.userData.back && m.userData.back.material]) if (mat && mat.userData) delete mat.userData.tearBase, mat.userData.tearK = 1;
    fixTear(m, seg);
  }
  return r;
};
// VRを出たら元の網に戻す
renderer.xr.addEventListener('sessionend', () => {
  for (const [m, st] of state) if (photos.includes(m) && st.tier !== 0 && !m.userData.hiShape) setTier(m, st, 0);
});
