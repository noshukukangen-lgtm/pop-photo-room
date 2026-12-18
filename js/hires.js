// hires.js — 近づいた写真だけ、元の細かさで表示する
//   ふだんは写真を長い辺 2048 で表示する（たくさん並べてもメモリが足りるように）。
//   写真に 1m より近づくと、保存してある元の細かさの写真（と切り抜き）を裏で開いて、準備ができてから差し替える。
//   1.4m より離れると、元の表示に戻して手放す。同時に元の細かさにするのは、近い順に2枚まで。
//   長い辺は最大 4096：実物大の写真に顔を50cmまで近づけても、Quest 3 の画面の細かさとほぼ同じになる大きさ
//   （これより大きくしても見た目はほぼ変わらず、メモリだけ増える）
//   形も細かくする：Colabのデータなら、奥行きの格子を長い辺 512 → 1024、板の分割を 256 → 384 にして作り直す
//   （髪の縁・指まわり・顔の凹凸がはっきりする。離れたら元の形に戻す）
//   重くならないように：形を細かくするのはいちばん近い1枚だけ（色は2枚まで）。後ろの影は元の形のまま。
//   切り替えの重い作業は1フレームずつ分けて行い、カクッとしにくくする。
//   （画像は別の作業係で縮めながら開き、画面の上で描き直さずにそのままGPUに送る。形の下ごしらえと差し替えも別のフレームに）
//   調整パネル「近づいたら高画質」で「色と形」「色だけ」「OFF」を選べる
import * as THREE from 'three';

const A = window.APP;
const { photos, renderer, camera } = A;

const NEAR = 1.0, FAR = 1.4, MAX_HI = 2;
const SEG_HI = 384;          // 細かい形のときの板の分割（長い辺。ふだんは256）
const MAX_SHAPE = 1;         // 形を細かくするのは、いちばん近い何枚まで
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

// 写真ごとの状態：{ lo: {map, mask, geo…}, hi: {map, mask, geo} | null, none: 元の細かさがない }
const state = new Map();
let loading = null;
const nextFrame = () => new Promise(r => setTimeout(r, 40));   // 間に1〜2フレーム描かせてから続ける（VRの中では画面の requestAnimationFrame が止まるので setTimeout）
const mode = () => A.settings.hires || 'on';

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
//   上下は開くときに反転しておく（WebGL の向きに合わせる）。写真の回転情報（スマホ写真の縦向きなど）は反映される
async function openTex(blob, w, h, color){
  const [rw, rh] = A.fitSize(w, h, HI_MAX);
  let bm;
  try { bm = await createImageBitmap(blob, { resizeWidth: rw, resizeHeight: rh, resizeQuality: 'high', imageOrientation: 'flipY' }); }
  catch (e) { bm = await createImageBitmap(blob, { imageOrientation: 'flipY' }); }
  await nextFrame();
  const tex = new THREE.Texture(bm);
  tex.flipY = false;
  if (color) tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = A.ANISO;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  renderer.initTexture(tex);              // GPUに送る（送ったら元の画像は手放す）
  if (bm.close) bm.close();
  return tex;
}

// 細かい格子の大きさに、なめらかに引き伸ばす（ふくらみはもともと粗い格子で作っているので、引き伸ばしで十分）
function upsample(src, sw, sh, dw, dh){
  const out = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++){
    const fy = Math.min(sh - 1, Math.max(0, (y + 0.5) * sh / dh - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(y0 + 1, sh - 1), ay = fy - y0;
    for (let x = 0; x < dw; x++){
      const fx = Math.min(sw - 1, Math.max(0, (x + 0.5) * sw / dw - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(x0 + 1, sw - 1), ax = fx - x0;
      out[y * dw + x] = src[y0 * sw + x0] * (1 - ax) * (1 - ay) + src[y0 * sw + x1] * ax * (1 - ay)
                      + src[y1 * sw + x0] * (1 - ax) * ay + src[y1 * sw + x1] * ax * ay;
    }
  }
  return out;
}

// 形を細かくする：奥行きと切り抜きの格子を細かいものに替え、板の分割も増やして作り直す
// 下ごしらえ（1フレーム目）：なめらかにした奥行きと、ふくらみを細かい格子で用意する
function prepShape(m, rec){
  const u = m.userData;
  return {
    P: A.smoothDepth(rec.Ghi, rec.Mhi, rec.gwHi, rec.ghHi, A.settings.smooth), smoothR: A.settings.smooth,
    B: upsample(u.B, u.gw, u.gh, rec.gwHi, rec.ghHi),
  };
}
// 差し替え（2フレーム目）
function shapeHi(m, rec, prep){
  const u = m.userData, g = m.geometry.parameters, aspect = g.width / g.height;
  const segX = aspect >= 1 ? SEG_HI : Math.max(2, Math.round(SEG_HI * aspect));
  const segY = aspect >= 1 ? Math.max(2, Math.round(SEG_HI / aspect)) : SEG_HI;
  const geo = new THREE.PlaneGeometry(g.width, g.height, segX, segY);
  const lo = { geo: m.geometry, G: u.G, M: u.M, B: u.B, gw: u.gw, gh: u.gh, P: u.P, smoothR: u.smoothR,
               depth: A.settings.depth, relief: A.settings.relief, inflate: A.settings.inflate, faceFit: A.settings.faceFit };
  Object.assign(u, { G: rec.Ghi, M: rec.Mhi, gw: rec.gwHi, gh: rec.ghHi,
                     B: prep.B, P: prep.P, smoothR: prep.smoothR, headMapsFor: null });
  u.hiShape = true;                // lod.js はこの間この写真に触らない
  m.geometry = geo;                // 後ろの影（back）は元の形のまま（見えにくいので、細かくしても重くなるだけ）
  A.applyGeometry(m);
  return { lo, geo };
}
function shapeLo(m, sh){
  const u = m.userData, lo = sh.lo, s = A.settings;
  Object.assign(u, { G: lo.G, M: lo.M, B: lo.B, gw: lo.gw, gh: lo.gh, P: lo.P, smoothR: lo.smoothR, headMapsFor: null });
  m.geometry = lo.geo;
  u.hiShape = false;
  // 細かくしていた間に調整（飛び出し量など）を変えたときだけ、元の形を作り直す（変えていなければそのまま使えるので軽い）
  if (lo.depth !== s.depth || lo.relief !== s.relief || lo.inflate !== s.inflate || lo.faceFit !== s.faceFit || lo.smoothR !== s.smooth)
    A.applyGeometry(m);
  sh.geo.dispose();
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
  const doShape = rec && rec.Ghi && rec.Mhi && rec.gwHi * rec.ghHi > u.gw * u.gh;
  st.canShape = !!doShape;
  if (!doPhoto && !doMask && !doShape){ st.none = true; return; }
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
  st.rec = doShape ? rec : null;       // 形は tick で、いちばん近い1枚だけ細かくする
}

// 形を細かくする・戻す（1フレームに1枚だけ）
async function setShape(m, on){
  const st = state.get(m);
  if (!st || !st.hi) return;
  if (on && !st.hi.shape && st.rec){
    try {
      await nextFrame();
      if (!photos.includes(m) || !st.hi) return;
      const prep = prepShape(m, st.rec);
      await nextFrame();
      if (!photos.includes(m) || !st.hi || st.hi.shape) return;
      st.hi.shape = shapeHi(m, st.rec, prep);
    }
    catch (e) { st.rec = null; A.note('細かい形にできませんでした：' + (e.message || e)); }
  } else if (!on && st.hi.shape){
    shapeLo(m, st.hi.shape);
    st.hi.shape = null;
  }
}

function goLo(m){
  const st = state.get(m);
  if (!st || !st.hi) return;
  if (photos.includes(m) && !m.userData.video) setTex(m, st.lo);
  if (st.hi.shape){
    if (photos.includes(m)) shapeLo(m, st.hi.shape);
    else st.hi.shape.lo.geo.dispose();
  }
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
      if (st.hi.shape) st.hi.shape.lo.geo.dispose();   // 細かい形は写真と一緒に手放されるので、元の形を手放す
    }
    state.delete(m);
  }
  if (!renderer.xr.isPresenting || mode() === 'off'){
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
  // 形を細かくするのは、いちばん近い1枚だけ（「色だけ」のときはしない）
  const shapeOK = mode() === 'on';
  const near = [...keep].filter(m => { const st = state.get(m); return st && st.hi && st.rec; }).slice(0, shapeOK ? MAX_SHAPE : 0);
  for (const [m, st] of state){
    if (!st.hi) continue;
    const want = near.includes(m);
    if (!!st.hi.shape !== want){
      loading = setShape(m, want).catch(e => A.note('形の切り替えに失敗：' + (e.message || e))).finally(() => { loading = null; });
      return;
    }
  }
  for (const m of keep){
    const st = state.get(m);
    if (st && (st.hi || st.none)) continue;
    loading = goHi(m).catch(e => A.note('高画質の表示に失敗：' + (e.message || e))).finally(() => { loading = null; });
    break;
  }
}
setInterval(tick, 250);
renderer.xr.addEventListener('sessionend', () => { for (const m of [...state.keys()]) goLo(m); });
