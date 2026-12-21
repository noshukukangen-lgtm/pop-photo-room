// photolib.js — 写真ライブラリ（ZIPから読み込み・VRの中で出す／しまう）
//   ・「写真ライブラリに追加（ZIP・写真）」で、NASなどからまとめてダウンロードした ZIP をそのまま選べる。
//     ZIP は Quest で解凍せずに、アプリの中で直接開いて、入っている写真を全部ライブラリに入れる（画質はそのまま）
//   ・ライブラリはこのブラウザの中に保存される。ZIP や元の写真ファイルは、読み込んだあと消してよい
//   ・まったく同じ写真（中身が1バイトも違わない）は、何回読み込んでも1枚分しか入れない。
//     Colabで作り直したものなど中身が違うものは、別の写真として両方残す
//   ・ふつうに「写真」で選んで部屋に置いた写真も、ライブラリに入る（部屋から消しても、ライブラリから出し直せる）
//   ・VRの中：調整パネル →「部屋」→「写真ライブラリ」。押すと正面に出す／もう一度でしまう・× を2回でライブラリから消す
//   ・写真は「取り込んだ日」ごとのフォルダに分かれる。下のフォルダのボタンで日を選ぶと、その日の写真だけが並ぶ
//     （新しい日が上。「すべての写真」も選べる）。フォルダを開いているときは「全部出す」でその日の写真をまとめて目の前に出せる
//     前から入っていた写真も、入れたときの日時が残っているので、その日のフォルダに入る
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
async function addToLibrary(blob, name, time = Date.now(), src = ''){
  const hash = await hashOf(blob);
  const k = await knownHashes();
  if (k.has(hash)) return { id: k.get(hash), dup: true };
  let thumb = null;
  try { thumb = await makeThumb(blob, name); } catch (e) {}
  const id = 'L' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  await lPut({ id, hash, name, size: blob.size, file: blob, thumb, time, src });   // time：取り込んだ日時（日ごとのフォルダ分けに使う）、src：入っていたZIPの名前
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
  const importTime = Date.now();   // 1回の取り込みは、日付をまたいでも同じ日のフォルダに入れる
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
          jobs.push({ name: base, src: f.name, get: () => zipRead(f, ent) });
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
        const r = await addToLibrary(blob, j.name, importTime, j.src || '');
        if (r.dup) dup++; else added++;
      } catch (e) {
        bad++; badNames.push(`${j.name}（${e.message || e}）`);
      }
    }
    $('allBox').classList.add('hidden');
    const msg = `写真ライブラリに ${added} 枚を入れました（フォルダ「${dayLabel(dayKey(importTime))}」）` +
      (dup ? `。同じ写真 ${dup} 枚は、もう入っているので入れませんでした（前に入れた日のフォルダにあります）` : '') +
      '。VRの中で 調整パネル→「部屋」→「写真ライブラリ」から出せます。';
    if (added) setFolder(dayKey(importTime));   // 次にライブラリを開くと、今入れた日のフォルダが出る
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
// 取り込んだ日ごとのフォルダ
//   写真ごとに残っている「取り込んだ日時」（time）で、日ごとに分ける。time がない写真は、名前（id）に入っている
//   作った時刻を使う。それも読めなければ「日付不明」のフォルダに入れる（写真を消したり動かしたりはしない）
// =====================================================================
const pad2 = n => String(n).padStart(2, '0');
function timeOf(r){
  if (r.time > 1.5e12) return r.time;
  const m = /^L([0-9a-z]+)_/.exec(r.id || '');
  const t = m ? parseInt(m[1], 36) : 0;
  return t > 1.5e12 && t < 4e12 ? t : 0;
}
function dayKey(t){
  if (!t) return 'unknown';
  const d = new Date(t);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function dayLabel(key){
  if (key === 'all') return 'すべての写真';
  if (key === 'unknown') return '日付不明';
  const [y, mo, d] = key.split('-').map(Number);
  const w = '日月火水木金土'[new Date(y, mo - 1, d).getDay()];
  return `${mo}月${d}日（${w}）`;
}
const yearOf = key => /^\d{4}-/.test(key) && Number(key.slice(0, 4)) !== new Date().getFullYear() ? key.slice(0, 4) + '年・' : '';
const FOLDER_KEY = 'popPhotoLibFolder';
let folder = (() => { try { return localStorage.getItem(FOLDER_KEY) || 'all'; } catch (e) { return 'all'; } })();
function setFolder(key){
  folder = key;
  try { localStorage.setItem(FOLDER_KEY, key); } catch (e) {}
}

// =====================================================================
// ライブラリから正面に出す（並べ直しはしない）・しまう
// =====================================================================
let skipArrange = false;
const origArrange = A.arrangeAround;
A.arrangeAround = (...args) => { if (!skipArrange) origArrange(...args); };
// 自分のいる場所と向き（まとめて出すときは、押したときの場所と向きを使い続ける）
function viewPose(){
  const pos = new THREE.Vector3(), dir = new THREE.Vector3(), inXR = renderer.xr.isPresenting;
  A.camera.getWorldPosition(pos);
  A.camera.getWorldDirection(dir);
  const eyeY = inXR ? pos.y : 1.5;
  if (!inXR){ pos.set(0, 0, 0); dir.set(0, 0, -1); }
  dir.y = 0;
  if (dir.lengthSq() < 1e-4) dir.set(0, 0, -1);
  dir.normalize();
  return { pos, dir, eyeY, inXR };
}
// slot：続けて出すときの順番（0＝正面、1＝右、2＝左、3＝右2 …）。0.6m ずつ横にずらす
// grid：「全部出す」のときの並べ方 { i, n, pose }。目の前（左右45°ずつの中）に左から右へ。重なってもぎっしり
//   1列は5枚（多いときは8枚まで）。後ろの列は0.4mずつ遠く・少し高くして、前の列の上から見えるように
function placeInFront(m, slot = 0, grid = null){
  const L = m.userData.layout;
  const s = m.userData.userScale || L.s;
  const { pos, dir, eyeY, inXR } = grid ? grid.pose : viewPose();
  let side = 0, dist = 1.2, lift = 0;
  if (grid){
    const per = grid.n <= 5 ? grid.n : Math.min(8, Math.max(5, Math.ceil(Math.sqrt(grid.n * 2))));
    const row = Math.floor(grid.i / per), col = grid.i % per;
    const inRow = Math.min(per, grid.n - row * per);
    const r = 1.2 + row * 0.4;
    const step = Math.min(0.45 / r, (Math.PI / 2) / Math.max(1, inRow - 1));
    const a = (col - (inRow - 1) / 2) * step;           // 右がプラス
    side = Math.sin(a) * r; dist = Math.cos(a) * r;
    lift = Math.min(0.6, row * 0.15);
  } else if (slot) side = (slot % 2 ? 1 : -1) * Math.ceil(slot / 2) * 0.6;   // 右がプラス
  m.scale.setScalar(s);
  const y = (inXR && L.fullBody) ? A.groundY() - s * L.bottom : eyeY + 0.15 + lift - s * L.top;
  m.position.set(pos.x + dir.x * dist - dir.z * side, y, pos.z + dir.z * dist + dir.x * side);
  m.lookAt(pos.x, y, pos.z);
  m.translateX(-s * L.cx);
  m.updateMatrixWorld(true);
}
async function place(id, slot = 0, grid = null){
  const rec = await lGet(id);
  if (!rec) throw new Error('ライブラリに見つかりません');
  const file = new File([rec.file], rec.name || 'photo', { type: rec.file.type || MIME[extOf(rec.name || '').toLowerCase()] || '' });
  fromLib = id; skipArrange = true;
  let m;
  try { m = await A.addPhotoFile(file, rec.name || '写真'); }
  finally { fromLib = null; skipArrange = false; }
  if (!m) throw new Error('読み込めませんでした');
  A.autoArranged = false;
  placeInFront(m, slot, grid);
  // 顔に合わせた大きさが少しあとで決まるので、まだ動かしていなければ置き直す
  const p0 = m.position.clone();
  setTimeout(() => { if (photos.includes(m) && m.parent === scene && m.position.distanceTo(p0) < 1e-4) placeInFront(m, slot, grid); }, 1500);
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
//   写真の一覧（mode 'photos'）と、日ごとのフォルダの一覧（mode 'folders'）を、下のフォルダのボタンで切り替える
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

// all：ライブラリの全部の写真。folders：[すべて, 新しい日 … 古い日, 日付不明]。items：いま一覧に並べている写真
// queue：選んだけれどまだ読み込んでいない写真（選んだ順）。busy：いま読み込んでいる写真
let all = [], folders = [], items = [], mode = 'photos';
let placed = new Set(), busy = null, queue = [], msg = '', armDel = { id: null, t: 0 }, armAll = { key: null, t: 0 };
let batch = null;   // 「全部出す」の途中：{ key, n, idx: id → 何枚目か, pose }
const bitmaps = new Map();
const panelObj = { mesh, hoverIds: [null, null], dragTop: HEAD / PH, ph: PH };
let drawPending = false;
const listLen = () => mode === 'folders' ? folders.length : items.length;
const sc = A.makeScroller({ top: HEAD, viewH: VIEW_H, rowH: ROW_H, cols: COLS, count: listLen,
  onChange: () => { drawPending = true; thumbsSoon(); } });
A.frameHooks.push(() => { if (drawPending && mesh.visible){ drawPending = false; draw(); } });   // スクロール中は1フレームに1回だけ描く

function rr(g, x, y, w, h, r){
  g.beginPath();
  g.moveTo(x+r, y); g.arcTo(x+w, y, x+w, y+h, r); g.arcTo(x+w, y+h, x, y+h, r);
  g.arcTo(x, y+h, x, y, r); g.arcTo(x, y, x+w, y, r); g.closePath();
}
// 文字が幅に収まるまで小さくする
function fitFont(g, text, maxW, size, bold = false){
  let s = size;
  for (;;){
    g.font = `${bold ? 'bold ' : ''}${s}px sans-serif`;
    if (g.measureText(text).width <= maxW || s <= 16) return;
    s -= 2;
  }
}
// フォルダの印
function folderIcon(g, x, y, w, h, color){
  g.fillStyle = color;
  rr(g, x, y, w * 0.45, h * 0.3, 4); g.fill();
  rr(g, x, y + h * 0.18, w, h * 0.82, 5); g.fill();
}
const shortName = n => {
  n = (n || '').replace(/\.[^.]+$/, '').replace(/(_pro2)?_pop$/i, '');
  return n.length > 9 ? n.slice(0, 8) + '…' : (n || '（名前なし）');
};
const armed = id => armDel.id === id && performance.now() - armDel.t < 3000;
const allArmed = key => armAll.key === key && performance.now() - armAll.t < 3000;
// 見えている段（前後1段の余裕つき）の番号の範囲
const visRows = (extra = 0) => [Math.max(0, Math.floor(sc.y / ROW_H) - extra), Math.floor((sc.y + VIEW_H) / ROW_H) + extra];
const curFolder = () => folders.find(f => f.key === folder) || null;

// 一覧を作り直す（フォルダ分け・並べる順）
function rebuild(){
  const days = new Map();
  for (const it of all){
    if (!days.has(it.day)) days.set(it.day, []);
    days.get(it.day).push(it);
  }
  const keys = [...days.keys()].filter(k => k !== 'unknown').sort().reverse();   // 新しい日が上
  if (days.has('unknown')) keys.push('unknown');
  const list = keys.map(k => ({ key: k, items: days.get(k) }));                    // その日の中は、取り込んだ順
  const flat = list.flatMap(f => f.items);
  folders = [{ key: 'all', items: flat }, ...list];
  if (!curFolder()){                                                                  // 選んでいた日の写真が全部なくなったとき
    if (folder !== 'all' && mesh.visible && mode === 'photos') msg = `${dayLabel(folder)}の写真がなくなったので、すべての写真を出しています`;
    setFolder('all');
  }
  items = curFolder().items;
}

// 押せる場所の一覧
function buttons(){
  const list = [];
  sc.set(sc.y);                                       // 写真が減ったときに、行き過ぎを戻す
  const [r0, r1] = visRows();
  const tilePos = k => [24 + (k % COLS) * (TW + GAP), HEAD + Math.floor(k / COLS) * ROW_H - sc.y];
  if (mode === 'folders'){
    folders.slice(r0 * COLS, (r1 + 1) * COLS).forEach((f, j) => {
      const [x0, y0] = tilePos(r0 * COLS + j);
      list.push({ id: 'fold-' + f.key, x0, x1: x0 + TW, y0, y1: y0 + TH, fold: true, grid: true, f,
        act: () => { setFolder(f.key); mode = 'photos'; items = f.items; sc.stop(); sc.y = 0; msg = ''; draw(); loadThumbs(); } });
    });
  } else {
    items.slice(r0 * COLS, (r1 + 1) * COLS).forEach((it, j) => {
      const [x0, y0] = tilePos(r0 * COLS + j);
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
  }
  const fy0 = FOOT_Y + 8, fy1 = FOOT_Y + FOOT_H - 8;
  // ▲▼：1段ずつ動かす（つまんで上下に動かす・スティックでもスクロールできる）
  list.push({ id: 'up', x0: 24, x1: 164, y0: fy0, y1: fy1, text: '▲', act: () => sc.by(-ROW_H) });
  list.push({ id: 'down', x0: 176, x1: 316, y0: fy0, y1: fy1, text: '▼', act: () => sc.by(ROW_H) });
  if (mode === 'folders')
    list.push({ id: 'back', x0: 330, x1: 640, y0: fy0, y1: fy1, text: '写真に戻る', act: () => { mode = 'photos'; sc.stop(); sc.y = 0; draw(); loadThumbs(); } });
  else {
    list.push({ id: 'folder', x0: 330, x1: 640, y0: fy0, y1: fy1, text: dayLabel(folder), icon: true, act: openFolders });
    const ab = allButton();
    if (ab) list.push({ id: 'all', x0: 652, x1: 858, y0: fy0, y1: fy1, ...ab });
  }
  list.push({ id: 'close', x0: 870, x1: 1000, y0: fy0, y1: fy1, text: '閉じる', act: close });
  return list;
}

function openFolders(){
  mode = 'folders'; msg = ''; sc.stop();
  // 今のフォルダが見える位置から始める
  const k = Math.max(0, folders.findIndex(f => f.key === folder));
  sc.y = 0; sc.set(Math.floor(k / COLS) * ROW_H);
  draw(); loadThumbs();
}

// 「全部出す」ボタン：フォルダ（日）を開いているときだけ。すべての写真のときは出さない（多すぎるので）
const batchLeft = () => batch ? queue.filter(id => batch.idx.has(id)).length + (busy && batch.idx.has(busy) ? 1 : 0) : 0;
function allButton(){
  const f = curFolder();
  if (!f || f.key === 'all' || !f.items.length) return null;
  if (batchLeft()) return { text: '止める', act: () => {
    queue = queue.filter(id => !batch.idx.has(id));
    msg = '残りを出すのをやめました（今読み込んでいる1枚は出ます）'; draw();
  } };
  const todo = f.items.filter(it => !placed.has(it.id) && !queue.includes(it.id) && busy !== it.id);
  if (todo.length){
    const am = allArmed('put-' + f.key);
    return { text: am ? 'もう一度で出す' : '全部出す', hotFill: am, act: () => {
      if (!allArmed('put-' + f.key)){
        armAll = { key: 'put-' + f.key, t: performance.now() }; setTimeout(draw, 3100);
        msg = `${dayLabel(f.key)}の ${todo.length} 枚を目の前に出します。もう一度押すと始めます`; draw(); return;
      }
      armAll = { key: null, t: 0 }; msg = '';
      batch = { key: f.key, n: todo.length, idx: new Map(todo.map((it, i) => [it.id, i])), pose: viewPose() };
      queue.push(...todo.map(it => it.id));
      draw(); runQueue();
    } };
  }
  const out = f.items.filter(it => placed.has(it.id));
  if (!out.length) return null;
  const am = allArmed('off-' + f.key);
  return { text: am ? 'もう一度でしまう' : '全部しまう', hotFill: am, act: () => {
    if (!allArmed('off-' + f.key)){
      armAll = { key: 'off-' + f.key, t: performance.now() }; setTimeout(draw, 3100);
      msg = `${dayLabel(f.key)}の写真 ${out.length} 枚を部屋からしまいます（ライブラリには残ります）。もう一度押すとしまいます`; draw(); return;
    }
    armAll = { key: null, t: 0 }; msg = '';
    out.forEach(it => unplace(it.id));
    placed = placedSet(); draw();
  } };
}

function tileStatus(it, on){
  if (busy === it.id) return ['読み込み中…', '#fc8'];
  const q = queue.indexOf(it.id);
  if (q >= 0) return [`順番待ち（${q + 1}）`, '#fd6'];
  return on ? ['● 出ています', '#7cf'] : ['しまってあります', '#99a'];
}
// 見本の絵を枠に収めて描く
function drawThumb(g, it, ax, ay, aw, ah){
  g.fillStyle = '#111'; rr(g, ax, ay, aw, ah, 12); g.fill();
  const bm = it && bitmaps.get(it.id);
  if (bm){
    const k = Math.min(aw / bm.width, ah / bm.height), w = bm.width * k, h = bm.height * k;
    g.drawImage(bm, ax + (aw - w) / 2, ay + (ah - h) / 2, w, h);
  }
}
const repOf = f => f.key === 'all' ? (folders[1] && folders[1].items[0]) : f.items[0];   // フォルダの見本にする写真

function draw(){
  const g = cv.getContext('2d');
  g.clearRect(0, 0, PW, PH);
  g.fillStyle = 'rgba(18,22,30,0.94)'; rr(g, 0, 0, PW, PH, 40); g.fill();
  g.textBaseline = 'middle';
  g.fillStyle = '#fff'; g.font = 'bold 50px sans-serif'; g.textAlign = 'left';
  g.fillText('写真ライブラリ', 36, HEAD / 2 + 4);
  g.fillStyle = '#8ab'; g.font = '30px sans-serif'; g.textAlign = 'right';
  const waiting = queue.length + (busy ? 1 : 0);
  const head = mode === 'folders' ? `${folders.length - 1} フォルダ・${all.length} 枚`
    : waiting ? `${items.length} 枚・読み込み待ち ${waiting}` : `${items.length} 枚`;
  g.fillText(head, PW - 32, HEAD / 2 + 4);
  const hov = panelObj.hoverIds || [];
  if (A.drawGrabber) A.drawGrabber(g, PW, HEAD, hov.includes('drag'));
  const bs = buttons();
  if (!all.length){
    g.fillStyle = '#ccd'; g.font = '34px sans-serif'; g.textAlign = 'center';
    g.fillText('まだ写真がありません', PW / 2, HEAD + 220);
    g.font = '28px sans-serif';
    g.fillText('VRを出た画面の「写真ライブラリに追加（ZIP・写真）」で入れてください', PW / 2, HEAD + 280);
  }
  // 一覧は見える範囲だけに描く
  g.save();
  g.beginPath(); g.rect(0, HEAD, PW, VIEW_H); g.clip();
  for (const b of bs.filter(b => b.fold)){
    const f = b.f, hot = hov.includes(b.id), cur = f.key === folder;
    const out = f.items.filter(it => placed.has(it.id)).length;
    g.fillStyle = cur ? '#1f4a7a' : '#2a3242';
    rr(g, b.x0, b.y0, TW, TH, 18); g.fill();
    drawThumb(g, repOf(f), b.x0 + 8, b.y0 + 8, TW - 16, 210);
    folderIcon(g, b.x0 + 16, b.y0 + 16, 44, 34, 'rgba(255,205,90,0.95)');
    g.textAlign = 'left'; g.fillStyle = '#fff';
    fitFont(g, dayLabel(f.key), TW - 24, 28, true);
    g.fillText(dayLabel(f.key), b.x0 + 12, b.y0 + 240);
    g.font = '24px sans-serif'; g.fillStyle = out ? '#7cf' : '#99a';
    g.fillText(`${yearOf(f.key)}${f.items.length} 枚` + (out ? `・出ている ${out}` : ''), b.x0 + 12, b.y0 + 276);
    if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, TW, TH, 18); g.stroke(); }
  }
  for (const b of [...bs.filter(b => b.tile), ...bs.filter(b => b.del)]){
    const hot = hov.includes(b.id);
    if (b.tile){
      const it = b.it, on = placed.has(it.id), [st, col] = tileStatus(it, on);
      const waitingHere = busy === it.id || queue.includes(it.id);
      g.fillStyle = waitingHere ? '#4a4226' : on ? '#1f4a7a' : '#2a3242';
      rr(g, b.x0, b.y0, TW, TH, 18); g.fill();
      drawThumb(g, it, b.x0 + 8, b.y0 + 8, TW - 16, 210);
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
  if (all.length && mode === 'photos' && !items.length){
    g.fillStyle = '#ccd'; g.font = '32px sans-serif'; g.textAlign = 'center';
    g.fillText('このフォルダには写真がありません', PW / 2, HEAD + 240);
  }
  g.restore();
  // スクロールの位置（右はしの細い棒）
  const mx = sc.max();
  if (mx > 0){
    const tot = VIEW_H + mx, bh = Math.max(40, VIEW_H * VIEW_H / tot), by = HEAD + (VIEW_H - bh) * sc.y / mx;
    g.fillStyle = 'rgba(255,255,255,0.12)'; rr(g, PW - 18, HEAD, 10, VIEW_H, 5); g.fill();
    g.fillStyle = 'rgba(160,200,255,0.8)'; rr(g, PW - 18, by, 10, bh, 5); g.fill();
  }
  for (const b of bs.filter(b => !b.grid)){
    const hot = hov.includes(b.id);
    g.fillStyle = b.hotFill ? '#d0702a' : hot ? '#3d8bff' : b.icon ? '#34466a' : '#2d3a4f';
    rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.fill();
    if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.stroke(); }
    g.fillStyle = '#fff'; g.textAlign = 'center';
    const cy = (b.y0 + b.y1) / 2;
    if (b.icon){
      folderIcon(g, b.x0 + 18, cy - 17, 44, 34, '#ffcd5a');
      g.fillStyle = '#fff';
      fitFont(g, b.text, b.x1 - b.x0 - 90, 32, true);
      g.fillText(b.text, (b.x0 + 70 + b.x1) / 2, cy + 2);
      continue;
    }
    fitFont(g, b.text, b.x1 - b.x0 - 20, 34, true);
    g.fillText(b.text, (b.x0 + b.x1) / 2, cy + 2);
  }
  g.textAlign = 'center'; g.fillStyle = msg ? '#fc8' : '#89a';
  const hint = msg || (mode === 'folders'
    ? '取り込んだ日ごとのフォルダです。押すとその日の写真だけが並びます'
    : 'つまんで上下でスクロール・押すと正面に出す（続けて選べます）・× を2回で消す');
  fitFont(g, hint, PW - 40, 25);
  g.fillText(hint, PW / 2, FOOT_Y + FOOT_H + 34);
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
  if (batch) batch.idx.delete(it.id);   // 1枚ずつ選んだ写真は、ふつうの出し方（正面 → 右 → 左 …）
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
    const bi = batch ? batch.idx.get(busy) : undefined;
    try {
      if (bi !== undefined) await place(busy, 0, { i: bi, n: batch.n, pose: batch.pose });
      else {
        if (performance.now() - lastPlaced > 8000) slot = 0;   // しばらく選ばなかったら、また正面から
        await place(busy, slot); slot++; lastPlaced = performance.now();
      }
    }
    catch (e) { msg = '出せませんでした：' + (e && e.message ? e.message : e); }
    busy = null;
    placed = placedSet();
    if (batch && !batchLeft()) batch = null;
    draw();
  }
  batch = null;
}

// 見えている段と前後の段の見本の絵だけ開く（たくさんあってもメモリを食わないように）
let thumbTimer = 0;
function thumbsSoon(){ clearTimeout(thumbTimer); thumbTimer = setTimeout(loadThumbs, 120); }
function thumbsIn([r0, r1]){
  if (mode === 'folders') return folders.slice(r0 * COLS, (r1 + 1) * COLS).map(repOf).filter(Boolean);
  return items.slice(r0 * COLS, (r1 + 1) * COLS);
}
async function loadThumbs(){
  const show = new Set(thumbsIn(visRows(1)));
  const keep = new Set(thumbsIn(visRows(3)).map(it => it.id));   // 少し離れた段までは、開いたまま残す（行ったり来たりで開き直さない）
  for (const [id, bm] of bitmaps) if (!keep.has(id)){ if (bm.close) bm.close(); bitmaps.delete(id); }
  let added = false;
  for (const it of show) if (it.thumb && !bitmaps.has(it.id)){
    try { bitmaps.set(it.id, await createImageBitmap(it.thumb)); added = true; } catch (e) {}
  }
  if (added) drawPending = true;
}

async function refresh(){
  try {
    all = (await lAll()).map(r => {
      const t = timeOf(r);
      return { id: r.id, name: r.name, thumb: r.thumb, time: t, day: dayKey(t) };
    }).sort((a, b) => a.time - b.time);
  } catch (e) { all = []; msg = 'ライブラリを読めませんでした'; }
  rebuild();
  placed = placedSet();
  queue = queue.filter(id => all.some(it => it.id === id));
  draw();
  await loadThumbs();
  draw();
}

function close(){ mesh.visible = false; msg = ''; armDel = { id: null, t: 0 }; armAll = { key: null, t: 0 }; sc.stop(); }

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

// 開くと、前に選んでいたフォルダ（新しく写真を入れたあとは、その日のフォルダ）の写真が並ぶ
A.openPhotoLib = like => {
  if (!(A.placeMenu && A.placeMenu(mesh))) A.showPanelAt(mesh, like);
  msg = ''; mode = 'photos'; sc.stop(); sc.y = 0;
  refresh();
};

// 出ている・しまってあるの表示を、ほかの操作（つかんで消すなど）に合わせる
setInterval(() => {
  if (!mesh.visible) return;
  const p = placedSet();
  if (p.size !== placed.size || [...p].some(id => !placed.has(id))){ placed = p; draw(); }
}, 1000);
renderer.xr.addEventListener('sessionend', close);
