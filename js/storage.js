// storage.js — 写真と置いた場所を、このブラウザの中（IndexedDB）に保存して次回復元する
//   写真はネットには上がりません。位置は Quest の「アンカー（部屋の目印）」からの相対位置で保存するので、
//   次にVRに入ったとき、部屋の同じ場所に戻ります。
//   自分で変えた大きさ（userScale）は、部屋の目印とは関係なく、別にすぐ保存する。
//   並べ直し（新しい写真を足したとき・VRに入ったとき・「取り囲む」）でも、その大きさのまま並べる
//   「部屋」：写真の置き方を部屋ごとに分けて保存する（リビング用・寝室用など）。部屋ごとに目印（アンカー）も別。
//   切り替えると、今の部屋の物を片付けて（保存からは消さない）、選んだ部屋の物を出す。
//   つかんだまま切り替えると、つかんでいる物は新しい部屋に持っていける
import * as THREE from 'three';

const A = window.APP;
const { photos, renderer } = A;

// ---------- 部屋の一覧（名前と id）と、今の部屋 ----------
//   前の版で保存した写真には部屋の印がないので、最初の部屋（r1）のものとして扱う
const ROOMS_KEY = 'popPhotoRooms', CUR_KEY = 'popPhotoRoomCur';
{
  let list = null;
  try { list = JSON.parse(localStorage.getItem(ROOMS_KEY) || 'null'); } catch (e) {}
  if (!Array.isArray(list) || !list.length || !list.every(r => r && r.id)) list = [{ id: 'r1', name: '部屋1' }];
  A.rooms = list;
  let cur = null;
  try { cur = localStorage.getItem(CUR_KEY); } catch (e) {}
  A.curRoom = list.some(r => r.id === cur) ? cur : list[0].id;
}
const saveRooms = () => {
  try { localStorage.setItem(ROOMS_KEY, JSON.stringify(A.rooms)); localStorage.setItem(CUR_KEY, A.curRoom); } catch (e) {}
  if (A.onRoomsChanged) A.onRoomsChanged();
};
A.roomOf = rec => rec.room || 'r1';
A.roomName = id => { const r = A.rooms.find(q => q.id === id); return r ? r.name : '?'; };
// 部屋の目印の保存名（最初の部屋は前の版と同じ名前のまま）
const anchorKey = id => id === 'r1' ? 'popPhotoAnchor' : 'popPhotoAnchor_' + id;

// ---------- VRに入るとき「アンカー」機能も使わせてもらう ----------
if (navigator.xr && navigator.xr.requestSession){
  const orig = navigator.xr.requestSession.bind(navigator.xr);
  navigator.xr.requestSession = (mode, init = {}) => {
    init.optionalFeatures = [...new Set([...(init.optionalFeatures || []), 'anchors'])];
    return orig(mode, init);
  };
}
try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}

// ---------- IndexedDB の小さな道具 ----------
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('popPhotoRoom', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id' });
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const tx = async (mode, fn) => {
  const db = await dbp;
  return new Promise((res, rej) => {
    const t = db.transaction('photos', mode);
    const out = fn(t.objectStore('photos'));
    t.oncomplete = () => res(out && out.result);
    t.onerror = () => rej(t.error);
  });
};
const dbPut = rec => tx('readwrite', s => s.put(rec));
const dbDel = id => tx('readwrite', s => s.delete(id));
const dbAll = () => tx('readonly', s => s.getAll());
const dbGet = id => tx('readonly', s => s.get(id));
const toBlob = (cv, type, q) => new Promise(r => cv.toBlob(r, type, q));

// ---------- 部屋の目印（アンカー） ----------
const Ma = new THREE.Matrix4();      // アンカーの位置（なければ原点）
const MaInv = new THREE.Matrix4();
let anchor = null, anchorReady = false, anchorAsked = false, anchorGen = 0;

renderer.xr.addEventListener('sessionstart', () => {
  anchor = null; anchorReady = false; anchorAsked = false; anchorGen++;
  // 復元した写真がある（自動で並べたままではない）なら、自動の並べ直しはしない
  if (photos.length && !A.autoArranged) setTimeout(() => { A.arrangeWait = -1; }, 0);
  const session = renderer.xr.getSession();
  const tick = (t, frame) => {
    if (!renderer.xr.isPresenting) return;
    const ref = renderer.xr.getReferenceSpace();
    // 部屋を切り替えたときも、ここで新しい部屋の目印を探し直す
    if (!anchorAsked && ref){ anchorAsked = true; getAnchor(session, frame, ref, anchorGen); }
    if (anchor && ref){
      const pose = frame.getPose(anchor.anchorSpace, ref);
      if (pose){
        Ma.fromArray(pose.transform.matrix); MaInv.copy(Ma).invert();
        if (!anchorReady){ anchorReady = true; placeFromSaved(); }
      }
    }
    session.requestAnimationFrame(tick);
  };
  session.requestAnimationFrame(tick);
});

async function getAnchor(session, frame, ref, gen){
  const key = anchorKey(A.curRoom);
  // 探している間に部屋が切り替わったら、見つけた目印は使わない
  const stale = a => { if (gen === anchorGen) return false; try { a && a.delete && a.delete(); } catch (e) {} return true; };
  const uuid = localStorage.getItem(key);
  if (uuid && session.restorePersistentAnchor){
    try {
      const a = await session.restorePersistentAnchor(uuid);
      if (stale(a)) return;
      anchor = a; A.note(`「${A.roomName(A.curRoom)}」の目印を見つけました`); return;
    }
    catch (e) { if (gen !== anchorGen) return; A.note('前の部屋の目印が見つからないので、作り直します'); }
  }
  if (!frame.createAnchor){ A.note('このブラウザは部屋の目印に未対応です（位置は大まかに復元）'); return; }
  try {
    // 自分の今の床の位置（原点）に目印を置く
    const a = await frame.createAnchor(new XRRigidTransform(), ref);
    if (stale(a)) return;
    anchor = a;
    if (anchor.requestPersistentHandle){
      const h = await anchor.requestPersistentHandle();
      if (gen !== anchorGen) return;
      if (uuid && session.deletePersistentAnchor) session.deletePersistentAnchor(uuid).catch(() => {});
      localStorage.setItem(key, h);
    }
    // 目印を作り直したときは、今見えている位置を新しい目印からの位置として保存し直す
    MaInv.identity();
    [...photos, ...(A.people || [])].forEach(m => m.userData.saveKey = '');
  } catch (e) { A.note('部屋の目印を作れませんでした：' + (e.message || e)); }
}

// 保存してあった「目印からの位置」に写真を置く。大きさは、自分で変えた大きさがあればそちらを使う
function placeFromSaved(){
  const M = new THREE.Matrix4();
  for (const m of [...photos, ...(A.people || [])]){
    if (!m.userData.rel || m.parent !== A.scene) continue;   // つかんでいる物は動かさない
    M.fromArray(m.userData.rel).premultiply(Ma);
    M.decompose(m.position, m.quaternion, m.scale);
    if (m.userData.userScale) m.scale.setScalar(m.userData.userScale);
    m.updateMatrixWorld(true);
  }
}

// ---------- 新しい写真ができたら保存 ----------
let restoring = false;
const origArrange = A.arrangeAround;
A.arrangeAround = (...args) => { if (!restoring) origArrange(...args); };

const origBuild = A.buildPhotoMesh;
A.buildPhotoMesh = d => {
  origBuild(d);
  const m = photos[photos.length - 1];
  if (d.saved){
    m.userData.id = d.saved.id;
    m.userData.room = A.roomOf(d.saved);
    m.userData.rel = d.saved.rel;
    m.userData.pinned = !!d.saved.pinned;
    m.userData.userScale = d.saved.userScale || null;
    m.userData.savedUserScale = d.saved.userScale || 0;
    if (d.saved.rel) new THREE.Matrix4().fromArray(d.saved.rel).decompose(m.position, m.quaternion, m.scale);
    // 前の版で保存した写真は「自分で変えた大きさ」の記録がないので、保存されていた大きさをそのまま使い続ける
    if (!m.userData.userScale && d.saved.rel) m.userData.userScale = m.scale.x;
    if (m.userData.userScale) m.scale.setScalar(m.userData.userScale);
    A.setCut(m, !!d.saved.cut);
    m.userData.saveKey = keyOf(m);
    A.releaseTexImages(m);   // もう保存してあるので、元の大きな画像はすぐ手放す
    return;
  }
  m.userData.id = 'p' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  m.userData.room = A.curRoom;      // 新しい写真は今の部屋に入れる
  saveNew(m, d).catch(e => showErr('写真を保存できませんでした：' + (e.message || e)));
};

async function saveNew(m, d){
  const u = m.userData;
  const photoCv = m.material.uniforms.map.value.image;
  const maskCv = m.material.uniforms.maskMap.value.image;
  // 画質最優先：元の細かさのまま保存する（普通の写真は元のファイルそのまま、Colabのデータは劣化しない PNG）。
  //   元の細かさがないもの（動画の最初のコマなど）は、表示している大きさを PNG で
  const f = (d && d.full) || {};
  const photo = f.photo || await toBlob(photoCv, 'image/png');
  const mask = f.mask || await toBlob(maskCv, 'image/png');
  const rec = {
    id: u.id, room: u.room || A.curRoom,
    photo, mask,
    photoW: f.photo ? f.w : photoCv.width, photoH: f.photo ? f.h : photoCv.height,   // 保存した写真の本当の大きさ
    maskW: f.mask ? f.mw : maskCv.width, maskH: f.mask ? f.mh : maskCv.height,
    width: photoCv.width, height: photoCv.height,
    G: u.G, M: u.M, gw: u.gw, gh: u.gh,
    // 近づいたときの細かい形用の奥行き（長い辺1024。Colabのデータのときだけ）
    Ghi: f.hiG || null, Mhi: f.hiM || null, gwHi: f.hiW || 0, ghHi: f.hiH || 0,
    heads: u.headsColab ? u.heads : null,      // Colabで見つけた顔の範囲（横顔も分かる）
    cut: !!u.cut, pinned: !!u.pinned, rel: relOf(m), userScale: u.userScale || null, time: Date.now(),
  };
  await dbPut(rec);
  if (photos.includes(m)) known.add(u.id);   // 保存中に部屋を切り替えて片付けた写真は、保存から消す対象にしない
  u.rel = rec.rel; u.saveKey = keyOf(m); u.savedUserScale = rec.userScale || 0;
  A.releaseTexImages(m);     // 保存できたら、元の大きな画像を手放してメモリを空ける
}

// ---------- 自分で大きさを変えたことを覚える ----------
//   つかんだ時と離した時で大きさが違えば「自分で変えた大きさ」にする（両手で広げる・スティックの微調整のどちらも）
const grabbed = [null, null];
[0, 1].forEach(i => {
  const c = renderer.xr.getController(i);
  // つかむ処理（xr.js）のあとに呼ばれる
  c.addEventListener('selectstart', () => {
    const obj = c.userData.held || (A.twoHand && A.twoHand.obj) || null;
    grabbed[i] = obj ? { obj, s0: obj.scale.x } : null;
  });
  // 離す処理（xr.js）のあとに呼ばれる。離したらすぐ保存する（2秒待たない）
  c.addEventListener('selectend', () => {
    const g = grabbed[i];
    grabbed[i] = null;
    if (g && Math.abs(g.obj.scale.x - g.s0) > 1e-4 * g.s0){
      g.obj.userData.userScale = g.obj.scale.x;
      if (A.onUserScale) A.onUserScale(g.obj);
    }
    if (g) setTimeout(saveChanges, 0);
  });
});

// ---------- 動かした・消したら保存（2秒ごと＋離したとき・VRを出たとき・画面が隠れるとき） ----------
// こっちを向いて回っている分は保存せず、「置いた向き」（baseQ）で保存する
function poseOf(m){
  const w = m.userData.waveHome;   // 「再生」で動いている間は、元の場所を保存する（wave.js）
  if (w) return new THREE.Matrix4().compose(w.p, w.q, m.scale);
  return new THREE.Matrix4().compose(m.position, m.userData.baseQ || m.quaternion, m.scale);
}
const relOf = m => new THREE.Matrix4().multiplyMatrices(MaInv, poseOf(m)).toArray();
// 立体人物（splat.js）も同じ目印からの位置で保存する
A.relOf = relOf;
A.canSaveRel = () => !renderer.xr.isPresenting || anchorReady || !localStorage.getItem(anchorKey(A.curRoom));
const keyOf = m => poseOf(m).elements.map(v => v.toFixed(3)).join(',') +
  (m.userData.cut ? 'c' : '') + ((m.userData.waveHome ? m.userData.waveHome.pinned : m.userData.pinned) ? 'p' : '');

const known = new Set();
let saving = false, again = false;
async function saveChanges(){
  if (restoring) return;
  if (saving){ again = true; return; }
  saving = true;
  try {
    do {
      again = false;
      const canSave = A.canSaveRel();
      for (const m of [...photos]){
        const u = m.userData;
        if (!u.id || m.parent !== A.scene) continue;   // つかんでいる間は保存しない
        const k = keyOf(m);
        const relDue = canSave && k !== u.saveKey;
        // 大きさは部屋の目印と関係ないので、目印の準備ができていなくても保存する
        const scaleDue = (u.userScale || 0) !== (u.savedUserScale || 0);
        if (!relDue && !scaleDue) continue;
        const rec = await dbGet(u.id);
        if (!rec) continue;
        if (relDue){
          rec.rel = relOf(m); rec.cut = !!u.cut; rec.pinned = !!(u.waveHome ? u.waveHome.pinned : u.pinned); rec.room = u.room || A.curRoom;
          u.rel = rec.rel; u.saveKey = k;
        }
        rec.userScale = u.userScale || null;
        u.savedUserScale = u.userScale || 0;
        await dbPut(rec);
      }
      // 消した写真は保存からも消す
      const ids = new Set(photos.map(m => m.userData.id));
      for (const id of known) if (!ids.has(id)){ known.delete(id); dbDel(id); }
      ids.forEach(id => id && known.add(id));
    } while (again);
  } catch (e) {
    A.note('置いた場所の保存に失敗：' + (e.message || e));
  } finally { saving = false; }
}
A.saveNow = saveChanges;
setInterval(saveChanges, 2000);
renderer.xr.addEventListener('sessionend', () => saveChanges());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveChanges(); });
addEventListener('pagehide', () => saveChanges());

// ---------- 部屋の写真を出す（ページを開いたとき・部屋を切り替えたとき） ----------
async function loadRoom(id, opening){
  let recs = [];
  try { recs = (await dbAll()).filter(r => A.roomOf(r) === id); }
  catch (e) { showErr('保存した写真を読めませんでした：' + (e.message || e)); return 0; }
  const name = A.roomName(id);
  if (!recs.length){
    if (!opening) A.status.textContent = `「${name}」に切り替えました（まだ何も置いていません。写真を選ぶと、この部屋に入ります）。`;
    return 0;
  }
  recs.sort((a, b) => a.time - b.time);
  A.status.textContent = `「${name}」の ${recs.length} 枚を復元中…`;
  restoring = true;
  let n = 0;
  try {
    for (const r of recs){
      if (id !== A.curRoom) break;                 // 途中でまた切り替えた
      try {
        // 元の細かさで保存してある写真は、表示に使う大きさに縮めながら開く（大きな画像をそのままメモリに広げない）
        const fit = (blob, w, h, max) => {
          if (!(w > max || h > max)) return createImageBitmap(blob);
          const [rw, rh] = A.fitSize(w, h, max);
          return createImageBitmap(blob, { resizeWidth: rw, resizeHeight: rh, resizeQuality: 'high' })
            .catch(() => createImageBitmap(blob));
        };
        const src = await fit(r.photo, r.photoW, r.photoH, A.MAX_TEX);
        const mb = await fit(r.mask, r.maskW, r.maskH, A.MAX_MASK);
        // 前の版で大きく保存した型紙も、今の大きさ（MAX_MASK）まで縮めて使う
        const [mw, mh] = A.fitSize(mb.width, mb.height, A.MAX_MASK);
        const maskCanvas = document.createElement('canvas');
        maskCanvas.width = mw; maskCanvas.height = mh;
        const mctx = maskCanvas.getContext('2d');
        mctx.imageSmoothingQuality = 'high';
        mctx.drawImage(mb, 0, 0, mw, mh);
        A.buildPhotoMesh({ src, width: r.width, height: r.height, G: r.G, M: r.M, gw: r.gw, gh: r.gh, maskCanvas, saved: r });
        if (src.close) src.close();
        if (mb.close) mb.close();
        known.add(r.id);
        n++;
      } catch (e) { showErr('復元できない写真がありました：' + (e.message || e)); }
    }
  } finally { restoring = false; }
  A.autoArranged = false;
  // VRの中で、目印がもう見つかっていれば、すぐ正しい場所に置く
  if (anchorReady) placeFromSaved();
  A.status.textContent = `「${name}」：保存してあった ${n} 枚を出しました。` +
    (renderer.xr.isPresenting ? '' : 'START AR を押すと、前に置いた場所に出ます。');
  A.note(`「${name}」：保存から ${n} 枚を復元`);
  if (A.drawPanel) A.drawPanel();
  return n;
}

// 今の位置を保存し終わるまで待つ
async function flushSave(){
  await saveChanges();
  for (let i = 0; i < 200 && saving; i++) await new Promise(r => setTimeout(r, 50));
}

// ---------- 部屋を切り替える ----------
//   今の部屋の物は片付けるだけ（保存からは消さない）。つかんでいる物は新しい部屋に持っていく
let switching = false;
A.isSwitchingRoom = () => switching;
A.switchRoom = async id => {
  if (switching || id === A.curRoom || !A.rooms.some(r => r.id === id)) return false;
  switching = true;
  try {
    await flushSave();
    if (A.savePeopleNow) await A.savePeopleNow();
    const carry = [...photos, ...(A.people || [])].filter(m => m.parent && m.parent !== A.scene);
    for (const m of [...photos]) if (!carry.includes(m)){
      if (m.userData.id) known.delete(m.userData.id);
      A.disposePhoto(m);
    }
    if (A.unloadPeople) A.unloadPeople(carry);
    if (A.clearVR180) A.clearVR180();
    A.curRoom = id;
    saveRooms();
    for (const m of carry){ m.userData.room = id; m.userData.saveKey = ''; m.userData.rel = null; }   // 前の部屋の位置で置き直されないように
    // 新しい部屋の目印を探し直す（VRの中なら、次のコマで探し始める）
    anchor = null; anchorReady = false; anchorAsked = false; anchorGen++;
    Ma.identity(); MaInv.identity();
    await loadRoom(id);
    if (A.loadRoomPeople) await A.loadRoomPeople(id);
    if (anchorReady) placeFromSaved();
    if (carry.length) A.note(`つかんでいた ${carry.length} 個を「${A.roomName(id)}」に持ってきました`);
    return true;
  } catch (e) {
    showErr('部屋を切り替えられませんでした：' + (e.message || e));
    return false;
  } finally {
    switching = false;
    if (A.drawPanel) A.drawPanel();
    if (A.onRoomsChanged) A.onRoomsChanged();
  }
};

// ---------- 部屋を増やす・名前を変える・消す ----------
A.addRoom = name => {
  let k = A.rooms.length + 1;
  while (A.rooms.some(r => r.name === '部屋' + k)) k++;
  const id = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  A.rooms.push({ id, name: (name || '').trim().slice(0, 20) || '部屋' + k });
  saveRooms();
  return id;
};
A.renameRoom = (id, name) => {
  const r = A.rooms.find(q => q.id === id);
  name = (name || '').trim().slice(0, 20);
  if (!r || !name) return false;
  r.name = name;
  saveRooms();
  if (A.drawPanel) A.drawPanel();
  return true;
};
A.deleteRoom = async id => {
  if (A.rooms.length <= 1 || !A.rooms.some(r => r.id === id)) return false;
  if (id === A.curRoom){
    const other = A.rooms.find(r => r.id !== id);
    if (!(await A.switchRoom(other.id))) return false;
  }
  try {
    const recs = (await dbAll()).filter(r => A.roomOf(r) === id);
    for (const r of recs) await dbDel(r.id);
    if (A.deletePeopleRoom) await A.deletePeopleRoom(id);
  } catch (e) { showErr('部屋の写真を消せませんでした：' + (e.message || e)); }
  const key = anchorKey(id), uuid = localStorage.getItem(key);
  const s = renderer.xr.getSession && renderer.xr.getSession();
  if (uuid && s && s.deletePersistentAnchor) s.deletePersistentAnchor(uuid).catch(() => {});
  try { localStorage.removeItem(key); } catch (e) {}
  const i = A.rooms.findIndex(r => r.id === id);
  if (i >= 0) A.rooms.splice(i, 1);
  saveRooms();
  return true;
};

// 部屋ごとの枚数と、見本の絵にする1枚目（部屋の一覧に出す）
A.roomStats = async () => {
  const out = {};
  for (const r of A.rooms) out[r.id] = { photos: 0, people: 0, first: null };
  const recs = await dbAll();
  for (const r of recs){
    const st = out[A.roomOf(r)];
    if (!st) continue;
    st.photos++;
    if (!st.first || r.time < st.first.time) st.first = { id: r.id, time: r.time, photo: r.photo };
  }
  if (A.peopleRoomCounts){
    const pc = await A.peopleRoomCounts();
    for (const k in pc) if (out[k]) out[k].people = pc[k];
  }
  return out;
};

// ---------- ページを開いたら、前に使っていた部屋の写真を復元 ----------
saveRooms();
loadRoom(A.curRoom, true);
