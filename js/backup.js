// backup.js — 部屋の書き出し・読み込み
//   ・「この部屋を書き出す」：今の部屋の写真・動画・立体人物と置いた場所を、1つのファイル（.pproom）にまとめて保存する
//   ・「全部の部屋を書き出す」：全部の部屋をまとめて1つのファイルに（ブラウザのデータが消えたときの備え）
//   ・「読み込む」：書き出したファイルから部屋を戻す。いつも「新しい部屋」として足すので、今ある部屋は上書きしない
//     別のQuest・別のブラウザにも移せる。同じ動画がもう動画ライブラリにあれば、それを使う（二重に増やさない）
//   ファイルの中身：先頭に「PPRM1」＋目次（JSON）、そのあとに写真・型紙・動画・ply をそのまま並べる
//   （大きな動画もメモリに読み込まずに書き出し・読み込みできる）
const A = window.APP;
const { $ } = A;

// ---------- 保存場所（ほかの部品と同じデータベースを開く） ----------
function openDB(name, store){
  return new Promise((res, rej) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(store)) r.result.createObjectStore(store, { keyPath: 'id' }); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const DBS = {
  photos: openDB('popPhotoRoom', 'photos'),
  videos: openDB('popPhotoRoomVideo', 'videos'),
  people: openDB('popPhotoRoomPeople', 'people'),
};
async function run(store, mode, fn){
  const db = await DBS[store];
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => res(out && out.result);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('保存できませんでした（空き容量が足りない可能性）'));
  });
}
const all = store => run(store, 'readonly', s => s.getAll());
const put = (store, rec) => run(store, 'readwrite', s => s.put(rec));

const readJSON = k => { try { return JSON.parse(localStorage.getItem(k) || '{}'); } catch (e) { return {}; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
const anchorKey = id => id === 'r1' ? 'popPhotoAnchor' : 'popPhotoAnchor_' + id;
const newId = p => p + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
const mb = n => (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';

// ---------- 進み具合 ----------
function progress(ratio, label){
  A.setBar('allBox', 'allFill', 'allText', ratio, label);
  A.status.textContent = label;
}
const done = label => { $('allBox').classList.add('hidden'); A.status.textContent = label; A.note(label); };

// =====================================================================
// 書き出す
// =====================================================================
// 写真・動画などの中身（Blob・数値の並び）は目次の外に出して、番号だけを目次に書く
function encoder(){
  const parts = [];
  const enc = v => {
    if (v instanceof Blob) return { $b: parts.push(v) - 1, t: v.type };
    if (ArrayBuffer.isView(v)) return { $a: parts.push(new Blob([v])) - 1, c: v.constructor.name };
    if (v instanceof ArrayBuffer) return { $ab: parts.push(new Blob([v])) - 1 };
    if (Array.isArray(v)) return v.map(enc);
    if (v && typeof v === 'object'){ const o = {}; for (const k in v) o[k] = enc(v[k]); return o; }
    return v;
  };
  return { parts, enc };
}

async function exportRooms(ids){
  const [photos, videos, people] = await Promise.all([all('photos'), all('videos'), all('people')]);
  const vidMap = readJSON('popPhotoVidMap'), vidScale = readJSON('popPhotoVidScale');
  const vidById = new Map(videos.map(v => [v.id, v]));
  const { parts, enc } = encoder();
  const head = { app: 'pop-photo-room', ver: 1, created: Date.now(), rooms: [], videos: [], vidMap: {}, vidScale: {} };
  const usedVids = new Set();
  let nPhotos = 0, nPeople = 0;
  for (const id of ids){
    const room = A.rooms.find(r => r.id === id);
    if (!room) continue;
    const ps = photos.filter(r => A.roomOf(r) === id).sort((a, b) => a.time - b.time);
    const pp = people.filter(r => A.roomOf(r) === id).sort((a, b) => a.time - b.time);
    for (const p of ps){
      const vid = vidMap[p.id] || (vidById.has(p.id) ? p.id : null);   // 前の版は、動画の番号＝写真の番号
      if (vid && vidById.has(vid)){ head.vidMap[p.id] = vid; usedVids.add(vid); }
    }
    let anchor = null;
    try { anchor = localStorage.getItem(anchorKey(id)); } catch (e) {}
    head.rooms.push({ name: room.name, anchor, photos: ps.map(enc), people: pp.map(enc) });
    nPhotos += ps.length; nPeople += pp.length;
  }
  for (const v of usedVids){
    head.videos.push(enc(vidById.get(v)));
    if (vidScale[v]) head.vidScale[v] = vidScale[v];
  }
  head.sizes = parts.map(p => p.size);
  const json = new TextEncoder().encode(JSON.stringify(head));
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, json.length, true);
  const file = new Blob([new TextEncoder().encode('PPRM1'), len, json, ...parts], { type: 'application/octet-stream' });
  return { file, nPhotos, nPeople, nVideos: usedVids.size, nRooms: head.rooms.length };
}

function download(blob, name){
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
const safeName = s => (s || '部屋').replace(/[\\/:*?"<>|]/g, '_').slice(0, 30);
const today = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };

let busy = false;
async function doExport(allRooms){
  if (busy) return;
  busy = true;
  try {
    if (A.saveNow) await A.saveNow();                   // 今の置き場所を保存してから書き出す
    if (A.savePeopleNow) await A.savePeopleNow();
    progress(0.3, '書き出すファイルを作っています…');
    const ids = allRooms ? A.rooms.map(r => r.id) : [A.curRoom];
    const r = await exportRooms(ids);
    if (!r.nPhotos && !r.nPeople){ done(allRooms ? 'まだどの部屋にも何も置いていません。' : 'この部屋にはまだ何も置いていません。'); return; }
    const name = allRooms ? `写真ルーム_全部の部屋_${today()}.pproom` : `写真ルーム_${safeName(A.roomName(A.curRoom))}_${today()}.pproom`;
    download(r.file, name);
    done(`書き出しました：${name}（${allRooms ? r.nRooms + ' 部屋・' : ''}写真・動画 ${r.nPhotos} 枚` +
      (r.nVideos ? `（うち動画 ${r.nVideos} 本）` : '') + (r.nPeople ? `・立体人物 ${r.nPeople} 人` : '') + `・${mb(r.file.size)}）。` +
      'ダウンロードフォルダに入ります。');
  } catch (e) {
    $('allBox').classList.add('hidden');
    showErr('書き出せませんでした：' + (e.message || e));
  } finally { busy = false; }
}

// =====================================================================
// 読み込む
// =====================================================================
async function readFile(file){
  const magic = new TextDecoder().decode(await file.slice(0, 5).arrayBuffer());
  if (magic !== 'PPRM1') throw new Error('このアプリで書き出したファイル（.pproom）ではないようです');
  const len = new DataView(await file.slice(5, 9).arrayBuffer()).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(await file.slice(9, 9 + len).arrayBuffer()));
  if (head.app !== 'pop-photo-room') throw new Error('このアプリのファイルではないようです');
  // 中身の場所（ファイルの一部を指すだけなので、大きな動画もメモリに読み込まない）
  const offs = [];
  let o = 9 + len;
  for (const s of head.sizes || []){ offs.push(o); o += s; }
  if (o > file.size) throw new Error('ファイルが途中で切れています（書き出しやコピーが終わっていない？）');
  const part = i => file.slice(offs[i], offs[i] + head.sizes[i]);   // 数値の並び（奥行きなど）用
  const dec = async v => {
    if (Array.isArray(v)){ const out = []; for (const x of v) out.push(await dec(x)); return out; }
    if (v && typeof v === 'object'){
      // 写真・動画はファイルの一部を指すまま保存する（保存するときにブラウザが中身を写す。大きな動画でもメモリを食わない）
      if ('$b' in v) return file.slice(offs[v.$b], offs[v.$b] + head.sizes[v.$b], v.t || '');
      if ('$a' in v){ const C = globalThis[v.c] || Float32Array; return new C(await part(v.$a).arrayBuffer()); }
      if ('$ab' in v) return await part(v.$ab).arrayBuffer();
      const out = {};
      for (const k in v) out[k] = await dec(v[k]);
      return out;
    }
    return v;
  };
  return { head, dec };
}

function uniqueName(name){
  name = (name || '部屋').slice(0, 20);
  if (!A.rooms.some(r => r.name === name)) return name;
  for (let k = 2; ; k++){ const n = `${name.slice(0, 16)}（${k}）`; if (!A.rooms.some(r => r.name === n)) return n; }
}

async function doImport(file){
  if (busy) return;
  busy = true;
  const made = [];
  try {
    progress(0.02, `「${file.name}」を読んでいます…`);
    const { head, dec } = await readFile(file);
    const total = head.rooms.reduce((s, r) => s + r.photos.length + r.people.length, 0) + head.videos.length;
    let step = 0;
    const tick = what => progress(0.05 + 0.9 * (++step / Math.max(1, total)), `読み込み中… ${what}（${step} / ${total}）`);

    // 動画：同じ動画（名前と大きさが同じ）がもうライブラリにあればそれを使う。なければ新しい番号で入れる
    const vidIdMap = {};
    const libVids = await all('videos');
    const vidScale = readJSON('popPhotoVidScale');
    for (const ev of head.videos){
      const oldId = ev.id;
      const name = ev.name || '', size = ev.video && ev.video.$b !== undefined ? head.sizes[ev.video.$b] : -1;
      const same = libVids.find(v => (v.name || '') === name && v.video && v.video.size === size);
      if (same){ vidIdMap[oldId] = same.id; tick('動画（ライブラリにあるものを使います）'); continue; }
      const rec = await dec(ev);
      rec.id = newId('v');
      rec.time = Date.now();
      await put('videos', rec);
      vidIdMap[oldId] = rec.id;
      if (head.vidScale[oldId]) vidScale[rec.id] = head.vidScale[oldId];
      tick('動画');
    }
    writeJSON('popPhotoVidScale', vidScale);

    const vidMap = readJSON('popPhotoVidMap');
    const usedAnchors = new Set(A.rooms.map(r => { try { return localStorage.getItem(anchorKey(r.id)); } catch (e) { return null; } }).filter(Boolean));
    let nPhotos = 0, nPeople = 0;
    for (const room of head.rooms){
      const rid = A.addRoom(uniqueName(room.name));
      made.push(rid);
      // 同じQuestで戻すときは、前の部屋の目印がそのまま使えることがある（ほかの部屋が使っていなければ）
      if (room.anchor && !usedAnchors.has(room.anchor)){
        try { localStorage.setItem(anchorKey(rid), room.anchor); usedAnchors.add(room.anchor); } catch (e) {}
      }
      for (const ep of room.photos){
        const rec = await dec(ep);
        const oldId = rec.id;
        rec.id = newId('p');
        rec.room = rid;
        await put('photos', rec);
        const ov = head.vidMap[oldId];
        if (ov && vidIdMap[ov]) vidMap[rec.id] = vidIdMap[ov];
        nPhotos++;
        tick('写真');
      }
      for (const ep of room.people){
        const rec = await dec(ep);
        rec.id = newId('s');
        rec.room = rid;
        await put('people', rec);
        nPeople++;
        tick('立体人物');
      }
    }
    writeJSON('popPhotoVidMap', vidMap);
    if (A.libraryChanged) A.libraryChanged();
    // 読み込んだ部屋（いくつかあれば最初の部屋）に切り替える
    if (made.length) await A.switchRoom(made[0]);
    done(`読み込みました：${made.length} 部屋・写真・動画 ${nPhotos} 枚` + (nPeople ? `・立体人物 ${nPeople} 人` : '') +
      `。「${A.roomName(made[0])}」に切り替えました。`);
  } catch (e) {
    $('allBox').classList.add('hidden');
    showErr('読み込めませんでした：' + (e.message || e) + (made.length ? '（途中まで読み込んだ部屋が残っています）' : ''));
  } finally {
    busy = false;
    if (A.onRoomsChanged) A.onRoomsChanged();
  }
}

// =====================================================================
// 画面のボタン
// =====================================================================
const pick = $('roomImportFile');
if ($('roomExport')) $('roomExport').onclick = () => doExport(false);
if ($('roomExportAll')) $('roomExportAll').onclick = () => doExport(true);
if ($('roomImport') && pick){
  $('roomImport').onclick = () => pick.click();
  pick.addEventListener('change', () => {
    const f = pick.files && pick.files[0];
    pick.value = '';
    if (f) doImport(f);
  });
}
