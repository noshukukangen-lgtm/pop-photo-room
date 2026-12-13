// photolib.js — 写真ライブラリ（ZIPから読み込み・VRの中で出す／しまう）
//   ・「写真ライブラリに追加（ZIP・写真）」で、NASなどからまとめてダウンロードした ZIP をそのまま選べる。
//     ZIP は Quest で解凍せずに、アプリの中で直接開いて、入っている写真を全部ライブラリに入れる（画質はそのまま）
//   ・ライブラリはこのブラウザの中に保存される。ZIP や元の写真ファイルは、読み込んだあと消してよい
//   ・まったく同じ写真（中身が1バイトも違わない）は、何回読み込んでも1枚分しか入れない。
//     Colabで作り直したものなど中身が違うものは、別の写真として両方残す
//   ・ふつうに「写真」で選んで部屋に置いた写真も、ライブラリに入る（部屋から消しても、ライブラリから出し直せる）
//   ・VRの中：調整パネル →「部屋」→「写真ライブラリ」。押すと正面に出す／もう一度でしまう・× を2回でライブラリから消す
import * as THREE from 'three';

const A = window.APP;
const { $, scene, renderer, photos } = A;

// =====================================================================
// 保存場所（ライブラリ専用のデータベース）
// =====================================================================
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('popPhotoLibrary', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('items', { keyPath: 'id' });
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const tx = async (mode, fn) => {
  const db = await dbp;
  return new Promise((res, rej) => {
    const t = db.transaction('items', mode);
    const out = fn(t.objectStore('items'));
    t.oncomplete = () => res(out && out.result);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('保存できませんでした（空き容量が足りない可能性）'));
  });
};
const lPut = rec => tx('readwrite', s => s.put(rec));
const lGet = id => tx('readonly', s => s.get(id));
const lDel = id => tx('readwrite', s => s.delete(id));
const lAll = () => tx('readonly', s => s.getAll());

// 部屋に置いた写真（の id）が、ライブラリのどの写真かの対応表
const MAP_KEY = 'popPhotoLibMap';
const readMap = () => { try { return JSON.parse(localStorage.getItem(MAP_KEY) || '{}'); } catch (e) { return {}; } };
const writeMap = mp => { try { localStorage.setItem(MAP_KEY, JSON.stringify(mp)); } catch (e) {} };

const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif' };
const extOf = n => (n.match(/\.([^.]+)$/) || [])[1] || '';

// 中身の指紋（同じ写真かどうかを見分ける）
async function hashOf(blob){
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}

// 見本の小さな絵。Colabのデータ（PNG）は左半分が写真なので、そこだけ使う
async function makeThumb(blob, name){
  const pop = /\.png$/i.test(name) || blob.type === 'image/png';
  const bm = await createImageBitmap(blob, { resizeWidth: pop ? 480 : 240, resizeQuality: 'medium' });
  const sw = pop ? Math.floor(bm.width / 2) : bm.width;
  const c = document.createElement('canvas');
  c.width = sw; c.height = bm.height;
  c.getContext('2d').drawImage(bm, 0, 0, sw, bm.height, 0, 0, sw, bm.height);
  if (bm.close) bm.close();
  return new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
}

// ライブラリに1枚入れる。同じ写真がもうあれば、それを返す
let known = null;   // 指紋 → id
async function knownHashes(){
  if (!known){
    known = new Map();
    for (const r of await lAll()) known.set(r.hash, r.id);
  }
  return known;
}
async function addToLibrary(blob, name){
  const hash = await hashOf(blob);
  const k = await knownHashes();
  if (k.has(hash)) return { id: k.get(hash), dup: true };
  let thumb = null;
  try { thumb = await makeThumb(blob, name); } catch (e) {}
  const id = 'L' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  await lPut({ id, hash, name, size: blob.size, file: blob, thumb, time: Date.now() });
  k.set(hash, id);
  return { id, dup: false };
}

// =====================================================================
// ZIP をアプリの中で開く（Quest の解凍機能を使わない）
//   保存だけの ZIP・ふつうの圧縮（deflate）・4GB を超える ZIP（ZIP64）に対応。中身はファイルの一部を指すだけで読むので、
//   大きな ZIP でもメモリにまとめて読み込まない
// =====================================================================
async function zipEntries(file){
  const tailLen = Math.min(file.size, 65557 + 22);
  const tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer());
  let e = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50){ e = i; break; }
  if (e < 0) throw new Error('ZIPファイルではないか、ダウンロードが途中で切れています');
  let count = tail.getUint16(e + 10, true), cdSize = tail.getUint32(e + 12, true), cdOff = tail.getUint32(e + 16, true);
  if (count === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF){
    // ZIP64：本当の目次の場所は、すぐ前の「案内」に書いてある
    const locAt = file.size - tailLen + e - 20;
    const loc = new DataView(await file.slice(locAt, locAt + 20).arrayBuffer());
    if (loc.getUint32(0, true) !== 0x07064b50) throw new Error('この ZIP の形に対応していません');
    const z64At = Number(loc.getBigUint64(8, true));
    const z = new DataView(await file.slice(z64At, z64At + 56).arrayBuffer());
    count = Number(z.getBigUint64(32, true)); cdSize = Number(z.getBigUint64(40, true)); cdOff = Number(z.getBigUint64(48, true));
  }
  const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const u8 = new Uint8Array(cd.buffer);
  const out = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.byteLength; n++){
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const flags = cd.getUint16(p + 8, true), method = cd.getUint16(p + 10, true);
    let comp = cd.getUint32(p + 20, true), size = cd.getUint32(p + 24, true);
    const nl = cd.getUint16(p + 28, true), xl = cd.getUint16(p + 30, true), cl = cd.getUint16(p + 32, true);
    let off = cd.getUint32(p + 42, true);
    const nameBytes = u8.subarray(p + 46, p + 46 + nl);
    let name;
    if (flags & 0x800) name = new TextDecoder().decode(nameBytes);
    else {
      try { name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes); }
      catch (err) { name = new TextDecoder('shift_jis').decode(nameBytes); }     // 日本語の Windows で作った ZIP
    }
    // ZIP64 の追加情報（大きさや場所が 4GB を超えるとき）
    let q = p + 46 + nl;
    const xe = q + xl;
    while (q + 4 <= xe){
      const id = cd.getUint16(q, true), len = cd.getUint16(q + 2, true);
      if (id === 0x0001){
        let r = q + 4;
        if (size === 0xFFFFFFFF){ size = Number(cd.getBigUint64(r, true)); r += 8; }
        if (comp === 0xFFFFFFFF){ comp = Number(cd.getBigUint64(r, true)); r += 8; }
        if (off === 0xFFFFFFFF){ off = Number(cd.getBigUint64(r, true)); r += 8; }
      }
      q += 4 + len;
    }
    out.push({ name, method, comp, size, off, encrypted: !!(flags & 1), dir: name.endsWith('/') });
    p += 46 + nl + xl + cl;
  }
  return out;
}

async function zipRead(file, ent){
  const h = new DataView(await file.slice(ent.off, ent.off + 30).arrayBuffer());
  if (h.getUint32(0, true) !== 0x04034b50) throw new Error('ZIP の中身が壊れています');
  const start = ent.off + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  const raw = file.slice(start, start + ent.comp);
  const type = MIME[extOf(ent.name).toLowerCase()] || '';
  if (ent.method === 0) return new Blob([raw], { type });
  if (ent.method === 8){
    const b = await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    return new Blob([b], { type });
  }
  throw new Error('この圧縮の形式には対応していません（' + ent.method + '）');
}

// =====================================================================
// 読み込み（画面の「写真ライブラリに追加（ZIP・写真）」）
// =====================================================================
function progress(ratio, label){
  A.setBar('allBox', 'allFill', 'allText', ratio, label);
  A.status.textContent = label;
}
let importing = false;
async function importFiles(files){
  if (importing) return;
  importing = true;
  let added = 0, dup = 0, bad = 0, skipped = 0;
  const badNames = [];
  try {
    // まず全部の写真を数える（ZIP は中の目次を読む）
    const jobs = [];
    for (const f of files){
      const isZip = /\.zip$/i.test(f.name) || /zip/.test(f.type) ||
        new DataView(await f.slice(0, 4).arrayBuffer()).getUint32(0, true) === 0x04034b50;
      if (isZip){
        let ents;
        try { ents = await zipEntries(f); }
        catch (e) { bad++; badNames.push(`${f.name}（${e.message || e}）`); continue; }
        for (const ent of ents){
          const base = ent.name.split('/').pop();
          if (ent.dir || !base || base.startsWith('.') || ent.name.includes('__MACOSX/')) continue;
          if (!IMG_RE.test(base)){ skipped++; continue; }
          if (ent.encrypted){ bad++; badNames.push(`${base}（パスワード付き）`); continue; }
          jobs.push({ name: base, get: () => zipRead(f, ent) });
        }
      } else if (f.type.startsWith('image/') || IMG_RE.test(f.name)){
        jobs.push({ name: f.name, get: async () => f });
      } else skipped++;
    }
    if (!jobs.length){ A.status.textContent = '写真が見つかりませんでした。'; return; }
    for (let i = 0; i < jobs.length; i++){
      const j = jobs[i];
      progress(i / jobs.length, `写真ライブラリに追加中… ${i + 1} / ${jobs.length}（${j.name}）`);
      try {
        const blob = await j.get();
        const r = await addToLibrary(blob, j.name);
        if (r.dup) dup++; else added++;
      } catch (e) {
        bad++; badNames.push(`${j.name}（${e.message || e}）`);
      }
    }
    $('allBox').classList.add('hidden');
    const msg = `写真ライブラリに ${added} 枚を入れました` + (dup ? `（同じ写真 ${dup} 枚は、もう入っているので入れませんでした）` : '') +
      '。VRの中で 調整パネル→「部屋」→「写真ライブラリ」から出せます。';
    A.status.textContent = msg;
    A.note(msg + (skipped ? `　写真ではないファイル ${skipped} 個は飛ばしました` : ''));
    if (badNames.length) showErr(`読めなかった写真が ${badNames.length} 枚あります：\n` + badNames.slice(0, 20).join('\n') +
      (badNames.length > 20 ? `\n…ほか ${badNames.length - 20} 枚` : ''));
    if (mesh.visible) refresh();
  } catch (e) {
    $('allBox').classList.add('hidden');
    showErr('写真ライブラリに追加できませんでした：' + (e.message || e));
  } finally { importing = false; }
}
const inp = $('libFiles');
if (inp) inp.addEventListener('change', () => {
  const files = [...(inp.files || [])];
  inp.value = '';
  if (files.length) importFiles(files);
});

// =====================================================================
// ふつうに選んで置いた写真もライブラリに入れ、部屋の写真と結びつける
// =====================================================================
let fromLib = null;   // ライブラリから出しているときの、その写真の id
const origAdd = A.addPhotoFile;
A.addPhotoFile = async (file, label) => {
  let libId = fromLib;
  if (!libId){
    try { libId = (await addToLibrary(file, file.name || '写真')).id; }
    catch (e) { A.note('写真ライブラリに入れられませんでした：' + (e.message || e)); }
  }
  const before = photos.length;
  await origAdd(file, label);
  const m = photos.length > before ? photos[photos.length - 1] : null;
  if (m && libId){
    m.userData.libPhotoId = libId;
    if (m.userData.id){ const mp = readMap(); mp[m.userData.id] = libId; writeMap(mp); }
  }
  return m;
};

// 今、部屋に出ているライブラリの写真の id
function placedSet(){
  const mp = readMap(), s = new Set();
  for (const m of photos){
    const id = m.userData.libPhotoId || (m.userData.id && mp[m.userData.id]);
    if (id){ m.userData.libPhotoId = id; s.add(id); }
  }
  return s;
}

// =====================================================================
// ライブラリから正面に出す（並べ直しはしない）・しまう
// =====================================================================
let skipArrange = false;
const origArrange = A.arrangeAround;
A.arrangeAround = (...args) => { if (!skipArrange) origArrange(...args); };
const cPos = new THREE.Vector3(), cDir = new THREE.Vector3();
// slot：続けて出すときの順番（0＝正面、1＝右、2＝左、3＝右2 …）。0.6m ずつ横にずらす
function placeInFront(m, slot = 0){
  const L = m.userData.layout, inXR = renderer.xr.isPresenting;
  const s = m.userData.userScale || L.s;
  A.camera.getWorldPosition(cPos);
  A.camera.getWorldDirection(cDir);
  const eyeY = inXR ? cPos.y : 1.5;
  if (!inXR){ cPos.set(0, 0, 0); cDir.set(0, 0, -1); }
  cDir.y = 0;
  if (cDir.lengthSq() < 1e-4) cDir.set(0, 0, -1);
  cDir.normalize();
  m.scale.setScalar(s);
  const y = (inXR && L.fullBody) ? A.groundY() - s * L.bottom : eyeY + 0.15 - s * L.top;
  const side = slot ? (slot % 2 ? 1 : -1) * Math.ceil(slot / 2) * 0.6 : 0;   // 右がプラス
  m.position.set(cPos.x + cDir.x * 1.2 - cDir.z * side, y, cPos.z + cDir.z * 1.2 + cDir.x * side);
  m.lookAt(cPos.x, y, cPos.z);
  m.translateX(-s * L.cx);
  m.updateMatrixWorld(true);
}
async function place(id, slot = 0){
  const rec = await lGet(id);
  if (!rec) throw new Error('ライブラリに見つかりません');
  const file = new File([rec.file], rec.name || 'photo', { type: rec.file.type || MIME[extOf(rec.name || '').toLowerCase()] || '' });
  fromLib = id; skipArrange = true;
  let m;
  try { m = await A.addPhotoFile(file, rec.name || '写真'); }
  finally { fromLib = null; skipArrange = false; }
  if (!m) throw new Error('読み込めませんでした');
  A.autoArranged = false;
  placeInFront(m, slot);
  // 顔に合わせた大きさが少しあとで決まるので、まだ動かしていなければ置き直す
  const p0 = m.position.clone();
  setTimeout(() => { if (photos.includes(m) && m.parent === scene && m.position.distanceTo(p0) < 1e-4) placeInFront(m, slot); }, 1500);
}
function unplace(id){
  const mp = readMap();
  for (const m of [...photos]) if (m.userData.libPhotoId === id || (m.userData.id && mp[m.userData.id] === id)){
    if (m.userData.id) delete mp[m.userData.id];
    A.disposePhoto(m);
  }
  writeMap(mp);
  A.drawPanel();
}
async function removeFromLib(id){
  const rec = await lGet(id);
  await lDel(id);
  if (rec && known) known.delete(rec.hash);
  // 部屋に出ている写真はそのまま（部屋からは手のひらの削除ボタンなどで消す）。対応表だけ外す
  const mp = readMap();
  for (const k of Object.keys(mp)) if (mp[k] === id) delete mp[k];
  writeMap(mp);
  for (const m of photos) if (m.userData.libPhotoId === id) m.userData.libPhotoId = null;
}

// =====================================================================
// VRの中の「写真ライブラリ」パネル（動画ライブラリと同じ使い方）
// =====================================================================
const PW = 1024, HEAD = 110, COLS = 4, ROWS = 2, GAP = 12;
const TW = (PW - 48 - GAP * (COLS - 1)) / COLS, TH = 300, ROW_H = TH + GAP;
const VIEW_H = ROWS * ROW_H;                         // 一覧が見える高さ（2段分。中はスクロールで動かす）
const FOOT_Y = HEAD + VIEW_H + 6, FOOT_H = 84, PH = FOOT_Y + FOOT_H + 70;
const cv = document.createElement('canvas'); cv.width = PW; cv.height = PH;
const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
const W = 0.62;
const mesh = new THREE.Mesh(new THREE.PlaneGeometry(W, W * PH / PW),
  new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
mesh.renderOrder = 999;
mesh.visible = false;
scene.add(mesh);

// queue：選んだけれどまだ読み込んでいない写真（選んだ順）。busy：いま読み込んでいる写真
let items = [], placed = new Set(), busy = null, queue = [], msg = '', armDel = { id: null, t: 0 };
const bitmaps = new Map();
const panelObj = { mesh, hoverIds: [null, null], dragTop: HEAD / PH, ph: PH };
let drawPending = false;
const sc = A.makeScroller({ top: HEAD, viewH: VIEW_H, rowH: ROW_H, cols: COLS, count: () => items.length,
  onChange: () => { drawPending = true; thumbsSoon(); } });
A.frameHooks.push(() => { if (drawPending && mesh.visible){ drawPending = false; draw(); } });   // スクロール中は1フレームに1回だけ描く

function rr(g, x, y, w, h, r){
  g.beginPath();
  g.moveTo(x+r, y); g.arcTo(x+w, y, x+w, y+h, r); g.arcTo(x+w, y+h, x, y+h, r);
  g.arcTo(x, y+h, x, y, r); g.arcTo(x, y, x+w, y, r); g.closePath();
}
const shortName = n => {
  n = (n || '').replace(/\.[^.]+$/, '').replace(/(_pro2)?_pop$/i, '');
  return n.length > 9 ? n.slice(0, 8) + '…' : (n || '（名前なし）');
};
const armed = id => armDel.id === id && performance.now() - armDel.t < 3000;
// 見えている段（前後1段の余裕つき）の番号の範囲
const visRows = (extra = 0) => [Math.max(0, Math.floor(sc.y / ROW_H) - extra), Math.floor((sc.y + VIEW_H) / ROW_H) + extra];

function buttons(){
  const list = [];
  sc.set(sc.y);                                       // 写真が減ったときに、行き過ぎを戻す
  const [r0, r1] = visRows();
  items.slice(r0 * COLS, (r1 + 1) * COLS).forEach((it, j) => {
    const k = r0 * COLS + j;
    const x0 = 24 + (k % COLS) * (TW + GAP), y0 = HEAD + Math.floor(k / COLS) * ROW_H - sc.y;
    list.push({ id: 'del-' + it.id, x0: x0 + TW - 58, x1: x0 + TW - 6, y0: y0 + 6, y1: y0 + 54, del: true, grid: true, it,
      act: () => {
        if (armed(it.id)){
          armDel = { id: null, t: 0 };
          removeFromLib(it.id).then(refresh).catch(e => { msg = '消せませんでした：' + (e.message || e); draw(); });
        } else { armDel = { id: it.id, t: performance.now() }; setTimeout(draw, 3100); }
        draw();
      } });
    list.push({ id: 'tile-' + it.id, x0, x1: x0 + TW, y0, y1: y0 + TH, tile: true, grid: true, it, act: () => toggle(it) });
  });
  const fy0 = FOOT_Y + 8, fy1 = FOOT_Y + FOOT_H - 8;
  // ▲▼：1段ずつ動かす（つまんで上下に動かす・スティックでもスクロールできる）
  list.push({ id: 'up', x0: 24, x1: 254, y0: fy0, y1: fy1, text: '▲', act: () => sc.by(-ROW_H) });
  list.push({ id: 'down', x0: 268, x1: 498, y0: fy0, y1: fy1, text: '▼', act: () => sc.by(ROW_H) });
  list.push({ id: 'close', x0: 730, x1: 1000, y0: fy0, y1: fy1, text: '閉じる', act: close });
  return list;
}

function tileStatus(it, on){
  if (busy === it.id) return ['読み込み中…', '#fc8'];
  const q = queue.indexOf(it.id);
  if (q >= 0) return [`順番待ち（${q + 1}）`, '#fd6'];
  return on ? ['● 出ています', '#7cf'] : ['しまってあります', '#99a'];
}

function draw(){
  const g = cv.getContext('2d');
  g.clearRect(0, 0, PW, PH);
  g.fillStyle = 'rgba(18,22,30,0.94)'; rr(g, 0, 0, PW, PH, 40); g.fill();
  g.textBaseline = 'middle';
  g.fillStyle = '#fff'; g.font = 'bold 50px sans-serif'; g.textAlign = 'left';
  g.fillText('写真ライブラリ', 36, HEAD / 2 + 4);
  g.fillStyle = '#8ab'; g.font = '30px sans-serif'; g.textAlign = 'right';
  const waiting = queue.length + (busy ? 1 : 0);
  g.fillText(waiting ? `${items.length} 枚・読み込み待ち ${waiting}` : `${items.length} 枚`, PW - 32, HEAD / 2 + 4);
  const hov = panelObj.hoverIds || [];
  if (A.drawGrabber) A.drawGrabber(g, PW, HEAD, hov.includes('drag'));
  const bs = buttons();
  if (!items.length){
    g.fillStyle = '#ccd'; g.font = '34px sans-serif'; g.textAlign = 'center';
    g.fillText('まだ写真がありません', PW / 2, HEAD + 220);
    g.font = '28px sans-serif';
    g.fillText('VRを出た画面の「写真ライブラリに追加（ZIP・写真）」で入れてください', PW / 2, HEAD + 280);
  }
  // 一覧は見える範囲だけに描く
  g.save();
  g.beginPath(); g.rect(0, HEAD, PW, VIEW_H); g.clip();
  for (const b of [...bs.filter(b => b.tile), ...bs.filter(b => b.del)]){
    const hot = hov.includes(b.id);
    if (b.tile){
      const it = b.it, on = placed.has(it.id), [st, col] = tileStatus(it, on);
      const waitingHere = busy === it.id || queue.includes(it.id);
      g.fillStyle = waitingHere ? '#4a4226' : on ? '#1f4a7a' : '#2a3242';
      rr(g, b.x0, b.y0, TW, TH, 18); g.fill();
      const bm = bitmaps.get(it.id), ax = b.x0 + 8, ay = b.y0 + 8, aw = TW - 16, ah = 210;
      g.fillStyle = '#111'; rr(g, ax, ay, aw, ah, 12); g.fill();
      if (bm){
        const k = Math.min(aw / bm.width, ah / bm.height), w = bm.width * k, h = bm.height * k;
        g.drawImage(bm, ax + (aw - w) / 2, ay + (ah - h) / 2, w, h);
      }
      g.textAlign = 'left'; g.fillStyle = '#fff'; g.font = '26px sans-serif';
      g.fillText(shortName(it.name), b.x0 + 12, b.y0 + 240);
      g.font = 'bold 24px sans-serif'; g.fillStyle = col;
      g.fillText(st, b.x0 + 12, b.y0 + 276);
      if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, TW, TH, 18); g.stroke(); }
      continue;
    }
    const am = armed(b.it.id), ex = am ? 150 : 0;
    g.fillStyle = hot || am ? '#e04858' : 'rgba(60,20,28,0.85)';
    rr(g, b.x0 - ex, b.y0, b.x1 - b.x0 + ex, b.y1 - b.y0, 12); g.fill();
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.font = 'bold 26px sans-serif';
    g.fillText(am ? 'もう一度で消す' : '×', (b.x0 - ex + b.x1) / 2, (b.y0 + b.y1) / 2 + 2);
  }
  g.restore();
  // スクロールの位置（右はしの細い棒）
  const mx = sc.max();
  if (mx > 0){
    const all = VIEW_H + mx, bh = Math.max(40, VIEW_H * VIEW_H / all), by = HEAD + (VIEW_H - bh) * sc.y / mx;
    g.fillStyle = 'rgba(255,255,255,0.12)'; rr(g, PW - 18, HEAD, 10, VIEW_H, 5); g.fill();
    g.fillStyle = 'rgba(160,200,255,0.8)'; rr(g, PW - 18, by, 10, bh, 5); g.fill();
  }
  for (const b of bs.filter(b => !b.grid)){
    const hot = hov.includes(b.id);
    g.fillStyle = hot ? '#3d8bff' : '#2d3a4f';
    rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.fill();
    if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.stroke(); }
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.font = 'bold 34px sans-serif';
    g.fillText(b.text, (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2 + 2);
  }
  g.textAlign = 'center'; g.font = '25px sans-serif'; g.fillStyle = msg ? '#fc8' : '#89a';
  g.fillText(msg || 'つまんで上下でスクロール・押すと正面に出す（続けて選べます）・× を2回で消す',
             PW / 2, FOOT_Y + FOOT_H + 34);
  tex.needsUpdate = true;
}

function at(uv){
  const px = uv.x * PW, py = (1 - uv.y) * PH;
  return buttons().find(b => px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1 && (!b.grid || sc.inView(py))) || null;
}

// 押したら、読み込みを待たずにすぐ次を選べる。読み込みは選んだ順に1枚ずつ、後ろで進める
//   順番待ちの写真をもう一度押すと、取り消し。出ている写真を押すと、しまう
function toggle(it){
  msg = '';
  const q = queue.indexOf(it.id);
  if (q >= 0){ queue.splice(q, 1); draw(); return; }
  if (busy === it.id) return;
  if (placed.has(it.id)){ unplace(it.id); placed = placedSet(); draw(); return; }
  queue.push(it.id);
  draw();
  runQueue();
}
// 続けて選んだ写真は、正面に重ならないよう左右に少しずつずらして並べる（正面 → 右 → 左 → 右2 …）
let slot = 0, lastPlaced = 0;
async function runQueue(){
  if (busy) return;
  while (queue.length){
    busy = queue.shift();
    draw();
    if (performance.now() - lastPlaced > 8000) slot = 0;   // しばらく選ばなかったら、また正面から
    try { await place(busy, slot); slot++; lastPlaced = performance.now(); }
    catch (e) { msg = '出せませんでした：' + (e && e.message ? e.message : e); }
    busy = null;
    placed = placedSet();
    draw();
  }
}

// 見えている段と前後の段の見本の絵だけ開く（たくさんあってもメモリを食わないように）
let thumbTimer = 0;
function thumbsSoon(){ clearTimeout(thumbTimer); thumbTimer = setTimeout(loadThumbs, 120); }
async function loadThumbs(){
  const [r0, r1] = visRows(1);
  const show = new Set(items.slice(r0 * COLS, (r1 + 1) * COLS).map(it => it.id));
  const [k0, k1] = visRows(3);                        // 少し離れた段までは、開いたまま残す（行ったり来たりで開き直さない）
  const keep = new Set(items.slice(k0 * COLS, (k1 + 1) * COLS).map(it => it.id));
  for (const [id, bm] of bitmaps) if (!keep.has(id)){ if (bm.close) bm.close(); bitmaps.delete(id); }
  let added = false;
  for (const it of items) if (show.has(it.id) && it.thumb && !bitmaps.has(it.id)){
    try { bitmaps.set(it.id, await createImageBitmap(it.thumb)); added = true; } catch (e) {}
  }
  if (added) drawPending = true;
}

async function refresh(){
  try {
    items = (await lAll()).map(r => ({ id: r.id, name: r.name, thumb: r.thumb, time: r.time })).sort((a, b) => a.time - b.time);
  } catch (e) { items = []; msg = 'ライブラリを読めませんでした'; }
  placed = placedSet();
  queue = queue.filter(id => items.some(it => it.id === id));
  draw();
  await loadThumbs();
  draw();
}

function close(){ mesh.visible = false; msg = ''; armDel = { id: null, t: 0 }; sc.stop(); }

Object.assign(panelObj, {
  click: uv => { const b = at(uv); if (b) b.act(); },
  hover: uv => { const b = at(uv); return b ? b.id : null; },
  scrollArea: uv => sc.inView((1 - uv.y) * PH) && uv.x * PW < PW - 8,
  scrollPx: px => sc.by(px),
  flingPx: v => sc.fling(v),
  scrollStop: () => sc.stop(),
  draw, close,
});
A.uiPanels.push(panelObj);

A.openPhotoLib = like => {
  if (!(A.placeMenu && A.placeMenu(mesh))) A.showPanelAt(mesh, like);
  msg = '';
  refresh();
};

// 出ている・しまってあるの表示を、ほかの操作（つかんで消すなど）に合わせる
setInterval(() => {
  if (!mesh.visible) return;
  const p = placedSet();
  if (p.size !== placed.size || [...p].some(id => !placed.has(id))){ placed = p; draw(); }
}, 1000);
renderer.xr.addEventListener('sessionend', close);
