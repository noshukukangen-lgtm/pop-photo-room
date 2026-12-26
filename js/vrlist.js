// vrlist.js — VR180 のプレイリスト（選んだ順に、つづけて再生する）
//   ・VR180ライブラリの「リストを作る」で選んだ順に並ぶ。リストは次に開いたときも残る（localStorage）
//   ・リストが空なら、いま開いているフォルダの動画を全部つづけて再生する
//   ・1本終わると次の動画が最初から始まる。最後まで行ったら、また1本目に戻る。映像の正面の向きは、そのまま引き継ぐ
//   ・開けない動画は飛ばす。自分でしまった・別の動画を出したときは、つづけて再生をやめる
const A = window.APP;
const KEY = 'popVR180List';
let ids = (() => { try { const a = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } })();
let run = null;            // つづけて再生している間：{ ids, i, v, loading }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(ids)); } catch (e) {} };
const changed = () => { if (A.libraryRedraw) A.libraryRedraw(); };

function stop(){
  if (!run) return;
  if (run.v && !run.loading) { run.v.onended = null; run.v.loop = true; }
  run = null;
  changed();
}
// step：開けなかったときに進む向き（1＝次、-1＝前）
async function go(i, step = 1){
  const r = run;
  if (!r || r.loading) return;
  r.loading = true;
  if (r.v) r.v.onended = null;
  const n = r.ids.length;
  for (let k = 0; k < n; k++){
    r.i = ((i + step * k) % n + n) % n;
    changed();
    try {
      await A.videoLib.place(r.ids[r.i], { fromStart: true, keepYaw: !!r.v });
      if (run !== r) return;                    // 読み込んでいる間に、やめた
      const v = A.vr180Video();
      r.v = v; r.loading = false;
      v.loop = n === 1;
      v.onended = () => {
        if (run !== r || r.v !== v) return;
        if (A.renderer.xr.isPresenting) go(r.i + 1);
        else { v.currentTime = 0; v.play().catch(() => {}); }      // VRを出ている間は、先に進めない
      };
      if (n > 1) A.note(`VR180：つづけて再生 ${r.i + 1} / ${n} 本目`);
      changed();
      return;
    } catch (e) {
      if (run !== r) return;
      A.note(`VR180：開けない動画を飛ばしました（${e && e.message ? e.message : e}）`);
    }
  }
  run = null;
  A.note('VR180：つづけて再生できる動画がありませんでした');
  changed();
}
// 自分でしまった・別の動画を出した・部屋を消したとき
setInterval(() => { if (run && !run.loading && A.vr180Video() !== run.v) stop(); }, 500);

A.vrList = {
  ids: () => ids,
  no: id => ids.indexOf(id) + 1,                 // 何番目か（入っていなければ 0）
  toggle(id){ const k = ids.indexOf(id); if (k >= 0) ids.splice(k, 1); else ids.push(id); save(); },
  clear(){ ids = []; save(); },
  // ライブラリから消した動画を、リストからも外す
  prune(has){ const n = ids.length; ids = ids.filter(has); if (ids.length !== n) save(); },
  start(list){ if (!list.length) return; stop(); run = { ids: [...list], i: 0, v: null, loading: false }; go(0); },
  stop,
  next(){ if (run) go(run.i + 1, 1); },
  prev(){ if (run) go(run.i - 1, -1); },
  playing: () => run ? { i: run.i, n: run.ids.length, id: run.ids[run.i], loading: run.loading } : null,
};
