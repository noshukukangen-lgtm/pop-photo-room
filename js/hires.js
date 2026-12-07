// hires.js — 近づいた写真だけ、元の細かさで表示する
//   ふだんは写真を長い辺 2048 で表示する（たくさん並べてもメモリが足りるように）。
//   写真に 1m より近づくと、保存してある元の細かさの写真（と切り抜き）を裏で開いて、準備ができてから差し替える。
//   1.4m より離れると、元の表示に戻して手放す。同時に元の細かさにするのは、近い順に2枚まで。
//   長い辺は最大 4096：実物大の写真に顔を50cmまで近づけても、Quest 3 の画面の細かさとほぼ同じになる大きさ
//   （これより大きくしても見た目はほぼ変わらず、メモリだけ増える）
import * as THREE from 'three';

const A = window.APP;
const { photos, renderer, camera } = A;

const NEAR = 1.0, FAR = 1.4, MAX_HI = 2;
const HI_MAX = Math.min(renderer.capabilities.maxTextureSize || 4096, 4096);

// 写真の保存場所（storage.js と同じデータベース）
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('popPhotoRoom', 1);
  r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains('photos')) r.result.createObjectStore('photos', { keyPath: 'id' }); };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function getRec(id){
  const db = await dbp;
  return new Promise((res, rej) => {
    const q = db.transaction('photos', 'readonly').objectStore('photos').get(id);
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}

// 写真ごとの状態：{ lo: {map, mask}, hi: {map, mask} | null, none: 元の細かさがない }
const state = new Map();
let loading = null;

// 写真の面の中で、自分の目にいちばん近い点までの距離
const eye = new THREE.Vector3(), p = new THREE.Vector3();
function distTo(m){
  const g = m.geometry && m.geometry.parameters;
  if (!g || !g.width) return Infinity;
  camera.getWorldPosition(eye);
  m.worldToLocal(p.copy(eye));
  const sx = Math.abs(m.scale.x) || 1;
  const cx = Math.max(-g.width / 2, Math.min(g.width / 2, p.x));
  const cy = Math.max(-g.height / 2, Math.min(g.height / 2, p.y));
  return Math.hypot(p.x - cx, p.y - cy, p.z) * sx;
}

// 保存してある大きな画像を、長い辺 HI_MAX までの大きさで開いてテクスチャにする
async function openTex(blob, w, h, color){
  const [rw, rh] = A.fitSize(w, h, HI_MAX);
  let bm;
  try { bm = await createImageBitmap(blob, { resizeWidth: rw, resizeHeight: rh, resizeQuality: 'high' }); }
  catch (e) { bm = await createImageBitmap(blob); }
  const cv = document.createElement('canvas');
  cv.width = bm.width; cv.height = bm.height;
  cv.getContext('2d').drawImage(bm, 0, 0);
  if (bm.close) bm.close();
  const tex = A.toTexture(cv, color);
  renderer.initTexture(tex);              // GPUに送る（送ったら元の画像は手放す）
  cv.width = cv.height = 1;
  return tex;
}

function setTex(m, t){
  for (const mat of [m.material, m.userData.back && m.userData.back.material]){
    if (!mat || !mat.uniforms) continue;
    if (t.map) mat.uniforms.map.value = t.map;
    if (t.mask) mat.uniforms.maskMap.value = t.mask;
  }
}

async function goHi(m){
  const u = m.userData;
  let st = state.get(m);
  if (!st){ st = { lo: null, hi: null, none: false }; state.set(m, st); }
  if (st.hi || st.none) return;
  const rec = await getRec(u.id);
  // 元の細かさで保存していない写真（前の版で入れたもの・動画）は、そのまま
  const big = (w, h, max) => w && h && Math.max(w, h) > max;
  const doPhoto = rec && big(rec.photoW, rec.photoH, A.MAX_TEX);
  const doMask = rec && big(rec.maskW, rec.maskH, A.MAX_MASK);
  if (!doPhoto && !doMask){ st.none = true; return; }
  const hi = {
    map: doPhoto ? await openTex(rec.photo, rec.photoW, rec.photoH, true) : null,
    mask: doMask ? await openTex(rec.mask, rec.maskW, rec.maskH, false) : null,
  };
  // 開いている間に消された・動画になった・遠ざかったときは使わない
  if (!photos.includes(m) || u.video || distTo(m) > FAR){
    hi.map && hi.map.dispose(); hi.mask && hi.mask.dispose();
    return;
  }
  st.lo = { map: m.material.uniforms.map.value, mask: m.material.uniforms.maskMap.value };
  st.hi = hi;
  setTex(m, hi);
}

function goLo(m){
  const st = state.get(m);
  if (!st || !st.hi) return;
  if (photos.includes(m) && !m.userData.video) setTex(m, st.lo);
  st.hi.map && st.hi.map.dispose();
  st.hi.mask && st.hi.mask.dispose();
  st.hi = null;
}

function tick(){
  // 消された写真の後片付け（今出ていた方は写真と一緒に手放されるので、もう一方を手放す）
  for (const [m, st] of state){
    if (photos.includes(m)) continue;
    if (st.hi){
      const lo = st.lo;
      lo && lo.map && lo.map.dispose(); lo && lo.mask && lo.mask.dispose();
    }
    state.delete(m);
  }
  if (!renderer.xr.isPresenting){
    for (const m of [...state.keys()]) goLo(m);
    return;
  }
  const cand = [];
  for (const m of photos){
    const u = m.userData;
    if (!u.id || u.video) continue;
    const st = state.get(m);
    if (st && st.none) continue;
    const d = distTo(m);
    if (d < FAR) cand.push({ m, d });
  }
  cand.sort((a, b) => a.d - b.d);
  const keep = new Set();
  for (const c of cand){
    if (keep.size >= MAX_HI) break;
    const st = state.get(c.m);
    if (c.d < NEAR || (st && st.hi)) keep.add(c.m);
  }
  for (const [m, st] of state) if (st.hi && !keep.has(m)) goLo(m);
  if (loading) return;
  for (const m of keep){
    const st = state.get(m);
    if (st && (st.hi || st.none)) continue;
    loading = goHi(m).catch(e => A.note('高画質の表示に失敗：' + (e.message || e))).finally(() => { loading = null; });
    break;
  }
}
setInterval(tick, 250);
renderer.xr.addEventListener('sessionend', () => { for (const m of [...state.keys()]) goLo(m); });
