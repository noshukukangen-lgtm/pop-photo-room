# loop_tool.py — 長い動画から場面を選んで、ループする短い透過動画（WebM）を作る（Colab用）
#
# 使い方（Colabのセルで）:
#   !curl -sL https://raw.githubusercontent.com/noshukukangen-lgtm/pop-photo-room/main/colab/loop_tool.py -o /content/loop_tool.py
#   import sys, importlib; sys.path.insert(0, '/content'); import loop_tool; importlib.reload(loop_tool); loop_tool.start()
#
#   ドライブにつながずに使うときは、最後を loop_tool.start(upload=True) にする
#   （その場で動画をアップロードして、できた動画はダウンロードされる。Googleドライブには一切さわらない）
#
# ・動画は マイドライブ/kirinuki/input_videos に入れる（upload=True のときは不要）
# ・ファイル名の最後に「@1分23秒」「@1時間2分3秒」「@1-23」のように書いておくと、その時間ですぐ作れる
# ・長いまま作るときは、書いた時間が「終わり」（見どころ）で、その手前の4分を作る。長さは画面の「長さ（分）」で変えられる
#   動画ごとに変えたいときは、うしろに「_6分」のように足す（例：運動会@16分30秒_6分.mp4）
# ・書いていなければ、サムネイル（1分ごと → その前後を2秒ごと）で場面を選ぶ
# ・ループ：選んだ時間をふくむ区間から、つなぎ目がきれいな範囲でできるだけ長い（2〜30秒）ループを自動で探す（カットはまたがない）
# ・長いまま：選んだ時間で終わるように、その手前の4分（切り出しツールで作ったクリップなら全部）を、音声つきでそのまま切り抜く
# ・VR180（左に左目・右に右目が並んだ動画）は、左右それぞれ人物を切り抜いて名前に「_vr180」を付ける
#   VR180を長いままにすると、元の画質のまま「型紙つきの普通の動画（〜_vr180_packed.mp4）」にする
#   VR180を長いままにするときは10秒ごとに区切って保存するので、途中で落ちても、同じ動画でもう一度実行すれば続きから作れる
#   （Colabでは「マイドライブ/飛び出す写真ルーム_作業用」に保存。そのフォルダにしか書かない）
#   夜にまとめて作る：loop_tool.night()。「1_これから作る」に入れた動画を順番に作り、終わったら Pod を消す・Colab を切る
#   朝に受け取る（RunPod）：loop_tool.morning()
#   VR180の切り抜きAIは MatAnyone-E（新しい・おすすめ）と Robust Video Matting（これまで）から選べる
import os, re, json, subprocess, shutil, tempfile, base64, io, unicodedata
from concurrent.futures import ThreadPoolExecutor
import numpy as np
import ipywidgets as W
from IPython.display import display, HTML
from PIL import Image

BASE = '/content/drive/MyDrive/kirinuki'
IN_DIR = f'{BASE}/input_videos'
OUT_DIR = f'{BASE}/output_loops'
LONG_SIDE = 1280        # 出力の長辺（Questで軽く再生できる大きさ）
VR_LONG = 2880          # VR180の出力の横幅（左右合わせて。片目1440）
FPS = 24                # 出力のコマ数
MIN_LEN, MAX_LEN = 2.0, 30.0  # ループの長さ（秒）。つなぎ目がきれいな範囲で、できるだけ長くする
LOOP_SLACK = 0.15       # 一番きれいなつなぎ目より、どれだけ差が大きくても「きれい」とみなすか（15%）
FADE = 8                # 終わりを最初に溶け込ませるコマ数
LEN_MIN = 4.0           # 長いまま：選んだ時間（終わり）の手前、何分使うか
END_PAD = 1.0           # 「@16分30秒」なら、その1秒が終わるところまで入れる
VIDEO_EXT = ('.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi')
WHOLE_MAX_MIN = 5       # 「この動画をまるごと使う」ボタンを出す動画の長さ（分）。長い元動画をまちがって丸ごと作らないように
HINT_3D = True          # 普通の動画を選んだとき「video3d のほうが向いています」と出す（depth3d から開いたときは出さない）
UPLOAD = False


def _mount():
    if not os.path.isdir('/content/drive/MyDrive'):
        from google.colab import drive
        drive.mount('/content/drive')
    os.makedirs(IN_DIR, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)


def _upload():
    """ドライブを使わず、その場で動画をアップロードする"""
    global IN_DIR, OUT_DIR, UPLOAD
    UPLOAD = True
    IN_DIR, OUT_DIR = '/content/loop_in', '/content/loop_out'
    os.makedirs(IN_DIR, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)
    from google.colab import files
    print('動画を選んでください（何本でもOK。前にアップロードした分も残っています）')
    up = files.upload()
    for name, data in up.items():
        with open(os.path.join(IN_DIR, os.path.basename(name)), 'wb') as f:
            f.write(data)
        p = os.path.join('/content', name)
        if os.path.exists(p):
            os.remove(p)


def duration(path):
    r = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', path],
                       capture_output=True, text=True)
    return float(json.loads(r.stdout)['format']['duration'])


def thumb(path, t, w=200, raw=False):
    r = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{t:.2f}', '-i', path, '-frames:v', '1',
                        '-vf', ('' if raw else crop_vf(path)) + f'scale={w}:-2', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '5', 'pipe:1'],
                       capture_output=True)
    return r.stdout


_crops = {}
def crop_vf(path):
    """動画のまわりの黒い帯（縦動画を横長で保存したときの左右の黒など）を見つけて、切り落とす ffmpeg の指定を返す。
    なければ ''。VR180（横が縦の約2倍）は左右の目の並びが崩れるので切らない"""
    if path in _crops:
        return _crops[path]
    vf = ''
    try:
        W, H = Image.open(io.BytesIO(thumb(path, 1, 'iw', raw=True))).size     # 回転を直したあとの元の大きさ
        if W < 1.9 * H:
            dur = duration(path)
            boxes = []
            for t in (dur * 0.15, dur * 0.5, dur * 0.85):            # 暗い場面だけで判断しないよう、3か所で調べる
                r = subprocess.run(['ffmpeg', '-v', 'info', '-ss', f'{t:.2f}', '-i', path, '-t', '2',
                                    '-vf', 'cropdetect=limit=24:round=2:reset=0', '-an', '-f', 'null', '-'],
                                   capture_output=True, text=True)
                m = re.findall(r'crop=(\d+):(\d+):(\d+):(\d+)', r.stderr)
                if m:
                    boxes.append(tuple(map(int, m[-1])))
            if boxes:
                x0 = min(b[2] for b in boxes); y0 = min(b[3] for b in boxes)
                x1 = max(b[2] + b[0] for b in boxes); y1 = max(b[3] + b[1] for b in boxes)
                # 帯は左右（上下）同じ太さのはず。片側だけ黒いのは暗い場面なので切らない
                if not (W * 0.04 < x0 and abs(x0 - (W - x1)) < W * 0.03):
                    x0, x1 = 0, W
                if not (H * 0.04 < y0 and abs(y0 - (H - y1)) < H * 0.03):
                    y0, y1 = 0, H
                cw, ch = (x1 - x0) // 2 * 2, (y1 - y0) // 2 * 2
                if cw < W or ch < H:
                    vf = f'crop={cw}:{ch}:{x0}:{y0},'
    except Exception:
        vf = ''
    _crops[path] = vf
    return vf


def src_size(path, t=1):
    """黒い帯を切り落としたあとの、元の大きさ"""
    return Image.open(io.BytesIO(thumb(path, t, 'iw'))).size


def thumbs(path, times):
    with ThreadPoolExecutor(8) as ex:
        return list(ex.map(lambda t: thumb(path, t), times))


def fmt(t):
    t = int(round(float(t)))
    h, m, s = t // 3600, (t % 3600) // 60, t % 60
    return f'{h}:{m:02d}:{s:02d}' if h else f'{m}:{s:02d}'


_LEN = re.compile(r'(?<=[\d分秒間])\s*_\s*(\d+(?:\.\d+)?)\s*分間?$')     # 最後の「_6分」


def _stem(name):
    return unicodedata.normalize('NFKC', os.path.splitext(os.path.basename(name))[0]).strip()


def len_from_name(name):
    """「@16分30秒_6分」の「_6分」（長さ）を分で返す。なければ None"""
    m = _LEN.search(_stem(name))
    return float(m.group(1)) if m and float(m.group(1)) > 0 and time_from_name(name) is not None else None


def clip_span(path, t, dur):
    """長いまま作る範囲（始まりの秒, 長さの秒）。t が「終わり」（見どころ）で、その手前の LEN_MIN 分
       切り出しツールで作ったクリップ（〜_16-30@4分00秒.mp4）は、もう切ってあるので丸ごと"""
    named = time_from_name(path)
    if named is not None and (dur <= 125 or
                              (dur - named <= 10 and re.search(r'_\d+-\d{2}(?:-\d{2})?\s*@', _stem(path)))):
        return 0.0, dur
    L = (len_from_name(path) or LEN_MIN) * 60
    if named is None and dur <= L:
        return 0.0, dur
    t = min(t, dur)
    s = max(0.0, t - L)
    return s, min(dur, t + END_PAD) - s


def time_from_name(name):
    """ファイル名の最後の「@1分23秒」「@1時間2分3秒」「@83秒」「@1-23」「@1-02-03」を秒にする"""
    # 全角の「＠」「１」や、拡張子の前の空白があっても読めるようにそろえる
    n = _LEN.sub('', _stem(name)).strip()
    m = re.search(r'@\s*(?:(\d+)\s*時間)?\s*(?:(\d+)\s*分)?\s*(?:(\d+(?:\.\d+)?)\s*秒)?$', n)
    if m and any(m.groups()):
        h, mi, s = (float(x) if x else 0.0 for x in m.groups())
        return h * 3600 + mi * 60 + s
    m = re.search(r'@\s*(\d+)[:\-_](\d{1,2})(?:[:\-_](\d{1,2}))?$', n)
    if m:
        a, b, c = m.groups()
        return int(a) * 3600 + int(b) * 60 + int(c) if c else int(a) * 60 + int(b)
    return None


def frame_size(path, t, w):
    """幅 w にしたときの高さ（縦動画の回転も ffmpeg に任せる）"""
    return Image.open(io.BytesIO(thumb(path, t, w))).size


def read_frames(path, start, length, w, fps):
    w, h = frame_size(path, start, w)
    r = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{start:.3f}', '-t', f'{length:.3f}', '-i', path,
                        '-vf', crop_vf(path) + f'scale={w}:{h},fps={fps}', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
                       capture_output=True)
    n = len(r.stdout) // (w * h * 3)
    return np.frombuffer(r.stdout[:n * w * h * 3], np.uint8).reshape(n, h, w, 3)


def _seam_diff(x, ys, blk=8):
    """つなぎ目の差。画面を小さな区画に分けて、いちばん差が大きい区画で測る
       （画面全体の平均だと、人が少し動いた・ずれたくらいの差が背景に埋もれてしまうため）"""
    h, w = (x.shape[0] // blk) * blk, (x.shape[1] // blk) * blk
    dd = np.abs(ys[:, :h, :w] - x[None, :h, :w])
    dd = dd.reshape(len(ys), h // blk, blk, w // blk, blk).mean((2, 4)).reshape(len(ys), -1)
    return dd.max(axis=1)


def find_loop(path, t, dur):
    """選んだ時間 t をふくむ区間の中から、つなぎ目がきれいで、できるだけ長いループを探す
       ・場面が切り替わるところ（カット）はまたがない
       ・つなぎ目は「最初と最後のコマが似ている」だけでなく、その前後のコマも比べて、動きの流れも合わせる
       ・一番きれいなつなぎ目と同じくらいきれいなものの中で、いちばん長いものを選ぶ"""
    f = 8
    s = max(0.0, t - MAX_LEN)
    e = min(dur, t + MAX_LEN)
    fr = read_frames(path, s, e - s, 96, f).astype(np.float32).mean(-1)
    n = len(fr)
    lo, hi = int(MIN_LEN * f), int(MAX_LEN * f)
    if n <= lo + 2:
        return s, max(0.5, n / f), 0.0
    # 場面の切り替わり：となりのコマとの差が、ふだんより飛び抜けて大きいところ
    step = np.abs(fr[1:] - fr[:-1]).mean((1, 2))
    cut = step > max(25.0, 4.0 * float(np.median(step)))
    scene = np.concatenate([[0], np.cumsum(cut)])          # コマごとの「何番目の場面か」
    ti = int(round((t - s) * f))
    cands = []
    for a in range(1, n - lo - 1):
        if a > ti:
            break
        b_max = min(n - 2, a + hi)
        if b_max < a + lo:
            continue
        bs = np.arange(a + lo, b_max + 1)
        bs = bs[(bs >= ti) & (scene[bs] == scene[a])]       # 選んだ場面をふくみ、カットをまたがない
        if not len(bs):
            continue
        # つなぎ目の差：最初と最後、その1コマ前どうし・1コマ後どうしも比べる（動きの向きも合わせる）
        d = (_seam_diff(fr[a], fr[bs]) + _seam_diff(fr[a - 1], fr[bs - 1]) + _seam_diff(fr[a + 1], fr[bs + 1])) / 3
        for b, dv in zip(bs, d):
            cands.append((float(dv), a, int(b)))
    if not cands:
        return max(0.0, t - MIN_LEN / 2), MIN_LEN, 0.0
    dmin = min(c[0] for c in cands)
    ok = [c for c in cands if c[0] <= dmin * (1 + LOOP_SLACK) + 0.5]
    dv, a, b = max(ok, key=lambda c: (c[2] - c[1], -c[0]))
    return s + a / f, (b - a) / f, dv


_rvm = None
def _model():
    global _rvm
    if _rvm is None:
        import torch
        _rvm = torch.hub.load('PeterL1n/RobustVideoMatting', 'resnet50', trust_repo=True).eval().cuda()
    return _rvm


def matte(frames):
    """人物の切り抜き（透明度）。ループなので2周して、2周目の結果を使う（つなぎ目でも安定）"""
    import torch
    m = _model()
    h, w = frames.shape[1:3]
    ds = min(1.0, 512 / max(h, w))
    rec = [None] * 4
    with torch.no_grad():
        for _ in range(2):
            out = []
            for fr in frames:
                x = torch.from_numpy(np.ascontiguousarray(fr)).cuda().permute(2, 0, 1)[None].float() / 255
                fgr, pha, *rec = m(x, *rec, ds)
                out.append((pha[0, 0].clamp(0, 1) * 255).byte().cpu().numpy())
    return np.stack(out)


def loop_blend(rgb, a, k=FADE):
    """終わりの数コマを、最初のコマにじわっと溶け込ませる（長いループでもメモリを食わないよう、終わりのコマだけ計算する）"""
    rgb = np.array(rgb, np.uint8, copy=True)
    a = np.array(a, np.uint8, copy=True)
    n = len(rgb)
    k = min(k, n // 3)
    r0, a0 = rgb[0].astype(np.float32), a[0].astype(np.float32)
    for q in range(k):
        wgt = (q + 1) / (k + 1)
        i = n - k + q
        rgb[i] = (rgb[i].astype(np.float32) * (1 - wgt) + r0 * wgt).clip(0, 255).astype(np.uint8)
        a[i] = (a[i].astype(np.float32) * (1 - wgt) + a0 * wgt).clip(0, 255).astype(np.uint8)
    return rgb, a


def encode(rgb, a, out):
    tmp = tempfile.mkdtemp()
    try:
        for i, (c, al) in enumerate(zip(rgb, a)):
            Image.fromarray(np.dstack([c, al]), 'RGBA').save(f'{tmp}/{i:05d}.png', compress_level=1)
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-framerate', str(FPS), '-i', f'{tmp}/%05d.png',
                        '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '28',
                        '-row-mt', '1', '-auto-alt-ref', '0', '-an', out], check=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _out_size(path, s, vr):
    w0, h0 = frame_size(path, s, 64)
    if vr:
        return VR_LONG
    return LONG_SIDE if w0 >= h0 else int(round(LONG_SIDE * w0 / h0 / 2) * 2)


def _download(out, log, box):
    """できた動画をパソコンにダウンロードする。
    Colabの files.download は「ダウンロードの命令」を表示欄に書き込む。この表示欄は文字を書き足すたびに中身を全部描き直すので、
    命令が残っていると、描き直すたびに同じファイルが何度もダウンロードされてしまう。
    そこで命令を表示欄に書かずに取り出して、ブラウザで1回だけ実行する"""
    if not UPLOAD:
        return
    log('ダウンロードを始めます（始まらなければ、左のフォルダの loop_out から右クリックでダウンロード）')
    try:
        import IPython
        from google.colab import files, output
        js = []
        orig = IPython.display.display

        def catch(*objs, **kw):
            rest = [o for o in objs if not isinstance(o, IPython.display.Javascript)]
            js.extend(o.data for o in objs if isinstance(o, IPython.display.Javascript))
            if rest:
                orig(*rest, **kw)
        IPython.display.display = catch
        try:
            files.download(out)
        finally:
            IPython.display.display = orig
        if js:
            output.eval_js('\n'.join(js), ignore_result=True)
        else:                               # 取り出せなかったとき（Colabの仕組みが変わったとき）は前のやり方で
            with box:
                files.download(out)
    except Exception as e:
        log(f'自動ダウンロードできませんでした：左のフォルダの loop_out から右クリックでダウンロードしてください（{e}）')


def make(path, t, log, box, vr=False):
    dur = duration(path)
    t = min(t, max(0.0, dur - 3.0))         # 見どころが動画の終わりぎりぎりでも、ループを探せるように
    log(f'{fmt(t)} の前後で、きれいにループする区間を探しています…')
    s, L, d = find_loop(path, t, dur)
    log(f'{fmt(s)} から {L:.1f} 秒を使います（つなぎ目の差 {d:.1f}、小さいほどなめらか）')
    frames = read_frames(path, s, L, _out_size(path, s, vr), FPS)
    if vr:
        half = frames.shape[2] // 2
        frames = np.ascontiguousarray(frames[:, :, :half * 2])
        log(f'VR180：左目と右目をそれぞれ切り抜いています…（{len(frames)} コマ × 2）')
        a = np.concatenate([matte(frames[:, :, :half]), matte(frames[:, :, half:])], axis=2)
    else:
        log(f'人物を切り抜いています…（{len(frames)} コマ）')
        a = matte(frames)
    rgb, a = loop_blend(frames, a)
    stem = os.path.splitext(os.path.basename(path))[0].split('@')[0]
    tag = '_vr180' if vr else ''
    out = os.path.join(OUT_DIR, f'{stem}_{fmt(s).replace(":", "-")}{tag}_loop.webm')
    log('動画にしています…')
    encode(rgb, a, out)
    Image.fromarray(np.dstack([rgb[0], a[0]]), 'RGBA').save(out.replace('_loop.webm', '_loop_first.png'))
    log(f'完了しました：{out}')
    _download(out, log, box)
    b64 = base64.b64encode(open(out, 'rb').read()).decode()
    with box:
        display(HTML(
            '<div style="display:inline-block;padding:8px;'
            'background:repeating-conic-gradient(#bbb 0 25%,#eee 0 50%) 0 0/20px 20px">'
            f'<video src="data:video/webm;base64,{b64}" autoplay loop muted playsinline '
            'style="max-width:480px;max-height:480px;display:block"></video></div>'))


def make_full(path, t, log, box, vr=False, span=None):
    """ループにせず、長いまま切り抜く（1コマずつ処理して、そのまま動画に流し込むのでメモリを食わない）"""
    import torch
    dur = duration(path)
    s, L = span or clip_span(path, t, dur)
    w, h = frame_size(path, s, _out_size(path, s, vr))
    if vr:
        w = (w // 4) * 4
    half = w // 2
    stem = os.path.splitext(os.path.basename(path))[0].split('@')[0]
    tag = '_vr180' if vr else ''
    out = os.path.join(OUT_DIR, f'{stem}_{fmt(s).replace(":", "-")}{tag}_full.webm')
    total = int(L * FPS)
    _model()
    log(f'{fmt(s)} から {L:.0f} 秒を、長いまま切り抜きます（{total} コマ{" × 左右2" if vr else ""}。10分以上かかることがあります）')

    dec = subprocess.Popen(['ffmpeg', '-v', 'error', '-ss', f'{s:.3f}', '-t', f'{L:.3f}', '-i', path,
                            '-vf', ('' if vr else crop_vf(path)) + f'scale={w}:{h},fps={FPS}', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
                           stdout=subprocess.PIPE)
    enc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y',
                            '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', f'{w}x{h}', '-framerate', str(FPS), '-i', 'pipe:0',
                            '-ss', f'{s:.3f}', '-t', f'{L:.3f}', '-i', path,
                            '-map', '0:v', '-map', '1:a?',
                            '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '30',
                            '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-auto-alt-ref', '0',
                            '-c:a', 'libopus', '-b:a', '128k', '-shortest', out],
                           stdin=subprocess.PIPE)
    m = _model()
    ds = min(1.0, 512 / max(h, half if vr else w))
    recs = [[None] * 4, [None] * 4]
    fb = w * h * 3
    n = 0
    try:
        with torch.no_grad():
            while True:
                buf = dec.stdout.read(fb)
                if len(buf) < fb:
                    break
                fr = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
                parts = [fr[:, :half], fr[:, half:]] if vr else [fr]
                alphas = []
                for k, p in enumerate(parts):
                    x = torch.from_numpy(np.ascontiguousarray(p)).cuda().permute(2, 0, 1)[None].float() / 255
                    res = m(x, *recs[k], ds)
                    recs[k] = list(res[2:])
                    alphas.append((res[1][0, 0].clamp(0, 1) * 255).byte().cpu().numpy())
                rgba = np.dstack([fr, np.concatenate(alphas, axis=1)])
                if n == 0:
                    Image.fromarray(rgba, 'RGBA').save(out.replace('_full.webm', '_full_first.png'))
                enc.stdin.write(rgba.tobytes())
                n += 1
                if n % (FPS * 10) == 0:
                    log(f'  {n // FPS} / {L:.0f} 秒 まで切り抜きました')
    finally:
        enc.stdin.close()
        enc.wait()
        dec.wait()
    log(f'完了しました：{out}（{os.path.getsize(out) / 1048576:.0f} MB）')
    _download(out, log, box)


# =====================================================================
# VR180を長いまま・高画質で：「型紙つき」の普通の動画（MP4）にする
#   上 2/3：元の映像（左に左目・右に右目）
#   下 1/3：人がいるところが白、背景が黒の型紙（縦だけ半分の細かさ）
#   アプリがこの型紙で背景を消して表示する。普通の動画なので、Questが軽く再生できる
# =====================================================================
VR_MAX = 5760           # 元の画質のときの横幅の上限（左右合わせて。片目2880）
VR_LIGHT = 2880         # 軽めのときの横幅
VR_XL = 6720            # 最大（実験）の横幅。8K（8192）のままだと、下の型紙を足した動画が HEVC の決まりで再生できる大きさ
                        # （約3560万画素）を超えるので、収まるいちばん大きい幅にする（6720×5040＝約3390万画素）。Questで再生できるかは要確認
VR_FPS_MAX = 30         # コマ数の上限（60コマの動画は30コマにする）


def _probe(path):
    r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0',
                        '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'json', path],
                       capture_output=True, text=True)
    st = json.loads(r.stdout)['streams'][0]
    n, d = st['r_frame_rate'].split('/')
    fps = float(n) / float(d) if float(d) else 30.0
    return int(st['width']), int(st['height']), fps


def _video_encoder(light, log):
    if light:
        log('動画の形式：H.264（どの機器でも再生しやすい）')
        return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p']
    t = subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=512x512:d=0.2',
                        '-c:v', 'hevc_nvenc', '-f', 'null', '-'], capture_output=True)
    if t.returncode == 0:
        log('動画の形式：HEVC（GPUで高速に作ります）')
        return ['-c:v', 'hevc_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', '22', '-b:v', '0',
                '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1']
    log('動画の形式：HEVC（GPUのエンコーダが使えないので、少し時間がかかります）')
    return ['-c:v', 'libx265', '-preset', 'fast', '-crf', '20', '-x265-params', 'log-level=error',
            '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1']


# ---------- 途中から再開できるようにする（10秒ごとに区切って保存） ----------
#   Colab ：Googleドライブの「マイドライブ/飛び出す写真ルーム_作業用」に区切りを置く（ランタイムが落ちても残る）
#   RunPod：Global volume の「VR180/_途中」に置く（Podが消えても残る）。Global volume がないときは Podのディスク（/content/work）
#   同じ動画（名前と大きさが同じ）・同じ場面・同じ画質でもう一度実行すると、済んだ区切りを飛ばして続きから作る
#   全部できたら1本につないで、区切りは消す
CHUNK_SEC = 10          # 何秒ごとに区切って保存するか
WARM_SEC = 1.0          # 区切りの始めで切り抜きがちらつかないよう、少し前から切り抜きAIを流しておく秒数
WORK_DRIVE = '/content/drive/MyDrive/飛び出す写真ルーム_作業用'
WORK_LOCAL = '/content/work'
WORK_KEEP_DAYS = 14     # これより古い途中のもの（再開しなかったもの）は消す
WORK_DIR = None


def _on_runpod():
    return bool(os.environ.get('RUNPOD_POD_ID'))


def _gv_root():
    """RunPodの Global volume の中の、VR180の置き場所"""
    return ('/workspace-global' if os.path.isdir('/workspace-global') else '/workspace') + '/VR180'


def _fs_kind(path):
    """path が載っているディスクの種類（別のディスクでなければ None）"""
    try:
        for line in open('/proc/mounts'):
            _, mnt, fs = line.split()[:3]
            if mnt == path:
                return fs
    except Exception:
        pass
    return None


def _gv_ok():
    """RunPodで、Podを消しても残るディスク（Global volume など）がつながっているか。
    Podと一緒に消える Volume disk と取り違えると動画がなくなるので、はっきり分かるときだけ True"""
    if not _on_runpod():
        return False
    fs = _fs_kind(os.path.dirname(_gv_root())) or ''
    if re.match(r'(fuse|nfs|ceph|virtiofs|9p|lustre|beegfs|glusterfs)', fs):
        return True
    # 前の別のPodが書いた印が残っていれば、Podを消しても残るディスク
    try:
        pods = open(f'{_gv_root()}/_途中/pods.txt').read().split()
        return any(p != os.environ.get('RUNPOD_POD_ID') for p in pods)
    except Exception:
        return False


def _put(src, dst):
    """大事なファイルを置き場所に書く。Global volume は名前の付け替えが安全にできないので、
    直接書いて、大きさを確かめてから「.ok」の印を付ける。ほかの場所では、書き終わってから名前を付ける"""
    size = os.path.getsize(src)
    gv = _on_runpod() and os.path.abspath(dst).startswith(os.path.dirname(_gv_root()) + '/')
    to = dst if gv else dst + '.tmp'
    if gv and os.path.exists(dst + '.ok'):
        os.remove(dst + '.ok')
    with open(src, 'rb') as a, open(to, 'wb') as b:
        shutil.copyfileobj(a, b, 8 << 20)
        b.flush()
        try:
            os.fsync(b.fileno())
        except OSError:
            pass                                # この命令に対応していないディスク
    if os.path.getsize(to) != size:
        raise RuntimeError(f'保存した大きさが合いません：{os.path.basename(dst)}')
    if gv:
        with open(dst + '.ok', 'w') as f:
            f.write(str(size))
    else:
        os.replace(to, dst)


def _pod_mark():
    """どのPodで書いたかの印（次のPodで見えれば、消しても残るディスクだと分かる）"""
    p, me = f'{_gv_root()}/_途中/pods.txt', os.environ.get('RUNPOD_POD_ID', '')
    old = open(p).read().split() if os.path.exists(p) else []
    if me and me not in old:
        with open(p, 'w') as f:
            f.write('\n'.join(old[-4:] + [me]))


def _saved(p):
    """_put で最後まで書けているか"""
    if not os.path.exists(p):
        return False
    if _on_runpod() and os.path.abspath(p).startswith(os.path.dirname(_gv_root()) + '/'):
        try:
            return int(open(p + '.ok').read()) == os.path.getsize(p)
        except Exception:
            return False
    return True


def _work_setup(log=print):
    """途中の区切りを置く場所を決める。Colabではドライブにつなぐ（作業用フォルダにしか書かない）"""
    global WORK_DIR
    if WORK_DIR:
        return WORK_DIR
    if _gv_ok():
        WORK_DIR = f'{_gv_root()}/_途中'
        os.makedirs(WORK_DIR, exist_ok=True)
        _pod_mark()
    elif not _on_runpod():
        try:
            if not os.path.isdir('/content/drive/MyDrive'):
                log('途中から再開できるように、Googleドライブにつなぎます（「マイドライブ/飛び出す写真ルーム_作業用」にしか書きません）')
                from google.colab import drive
                drive.mount('/content/drive')
            os.makedirs(WORK_DRIVE, exist_ok=True)
            WORK_DIR = WORK_DRIVE
        except Exception as e:
            log(f'ドライブにつながらなかったので、途中の保存はColabの中にします（ランタイムが落ちると最初からになります：{e}）')
    if not WORK_DIR:
        os.makedirs(WORK_LOCAL, exist_ok=True)
        WORK_DIR = WORK_LOCAL
    # 古い途中のもの（再開しなかったもの）を片づける。作業用フォルダの中だけ
    import time
    for d in os.listdir(WORK_DIR):
        p = os.path.join(WORK_DIR, d)
        try:
            # 途中のものの名前（〜_英数字10文字）だけ。ほかのフォルダには絶対にさわらない
            if re.search(r'_[0-9a-f]{10}$', d) and os.path.isdir(p) and time.time() - os.path.getmtime(p) > WORK_KEEP_DAYS * 86400:
                shutil.rmtree(p, ignore_errors=True)
        except Exception:
            pass
    return WORK_DIR


# ---------- VR180の切り抜きAI ----------
#   'mae'：MatAnyone-E（2026年12月公開）。MatAnyone 2 の軽い版で、片目2880×2880の元の細かさのまま切り抜ける。
#          最初のコマで人を見つけて（Mask R-CNN）、その人を最後まで追いかけるので、体が欠けにくく、髪の毛の境目が細かい
#   'rvm'：Robust Video Matting（これまで）。軽くて速い。MatAnyone-E が動かないときも自動でこちらにする
VR_MATTE = 'mae'
MAE_SRC = '/content/MatAnyone-E'
MAE_URL = 'https://github.com/Shuyun-Wang/MatAnyone-E/releases/download/v1.0.0/matanyone_e.pth'
_mae = None
_seg = None
# 切り抜きAIを、使うGPUに合わせて組み直して速くする（公式の標準の動かし方。開発元の測定で約1.5倍）。最初に数分よけいにかかる。
# うまく動かないGPUでは、自動でオフにして続きから作り直す
MAE_FAST = True
_mae_fast_on = False
_interp0 = None


def _mae_speed_up(net):
    global _mae_fast_on, _interp0
    import torch
    import torch.nn.functional as F
    torch.set_float32_matmul_precision('high')
    torch.backends.cudnn.benchmark = True
    if _interp0 is None:
        _interp0 = F.interpolate
    base = _interp0

    def interpolate(input, size=None, scale_factor=None, mode='nearest', align_corners=None,
                    recompute_scale_factor=None, antialias=False):
        # 縮小（area）だけを、組み直しやすい同じ意味の計算に置き換える（公式と同じ）
        if mode == 'area' and input.dim() == 4 and not recompute_scale_factor and (size is None) != (scale_factor is None):
            H, W_ = input.shape[-2:]
            if size is not None:
                h, w = (size, size) if isinstance(size, int) else (int(size[0]), int(size[1]))
            else:
                sh, sw = (scale_factor, scale_factor) if isinstance(scale_factor, (int, float)) else scale_factor
                h, w = int(H * sh), int(W_ * sw)
            if 0 < h <= H and 0 < w <= W_ and (H > h or W_ > w):
                if H % h == 0 and W_ % w == 0:
                    return F.avg_pool2d(input, kernel_size=(H // h, W_ // w))
                x = F.adaptive_avg_pool2d(input, (H, w)) if W_ != w else input
                return F.adaptive_avg_pool2d(x, (h, w)) if H != h else x
        return base(input, size=size, scale_factor=scale_factor, mode=mode, align_corners=align_corners,
                    recompute_scale_factor=recompute_scale_factor, antialias=antialias)
    F.interpolate = interpolate
    for name in ('pixel_encoder', 'mask_decoder', 'mask_encoder', 'pix_feat_proj', 'key_proj',
                 'object_transformer', 'object_summarizer', 'pixel_fuser', 'temp_sparity'):
        setattr(net, name, torch.compile(getattr(net, name), dynamic=False))
    _mae_fast_on = True


def _mae_slow_down():
    """高速化をやめて、AIを読み込み直す"""
    global MAE_FAST, _mae_fast_on, _mae
    import gc, torch
    import torch.nn.functional as F
    if _interp0 is not None:
        F.interpolate = _interp0
    MAE_FAST, _mae_fast_on, _mae = False, False, None
    gc.collect()
    torch.cuda.empty_cache()


def _mae_model(log=print):
    """MatAnyone-E を準備する（プログラムを取ってきてそのまま読み込む。部品の版を勝手に変えないよう pip install -e はしない）"""
    global _mae
    if _mae is not None:
        return _mae
    import sys, torch, urllib.request
    if not os.path.isdir(os.path.join(MAE_SRC, 'matanyone_e')):
        log('MatAnyone-E を取ってきています…（初回だけ）')
        subprocess.run(['git', 'clone', '-q', '--depth', '1', 'https://github.com/Shuyun-Wang/MatAnyone-E.git', MAE_SRC], check=True)
    subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'hydra-core>=1.3.2', 'omegaconf', 'einops',
                    'av', 'imageio', 'huggingface_hub', 'safetensors', 'tqdm', 'requests'], check=True)
    if MAE_SRC not in sys.path:
        sys.path.insert(0, MAE_SRC)
    # 学習済みデータ（約120MB）。RunPodでは Global volume の AI置き場に置くので、2回目からはダウンロードしない
    wdir = os.path.join(os.environ.get('TORCH_HOME', '/content'), 'matanyone_e')
    os.makedirs(wdir, exist_ok=True)
    ckpt = os.path.join(wdir, 'matanyone_e.pth')
    if not os.path.exists(ckpt):
        log('MatAnyone-E の学習済みデータをダウンロードしています…')
        urllib.request.urlretrieve(MAE_URL, ckpt + '.tmp')
        os.replace(ckpt + '.tmp', ckpt)
    import importlib
    importlib.invalidate_caches()
    from hydra.core.global_hydra import GlobalHydra
    GlobalHydra.instance().clear()           # ほかのAI（MatAnyone 2 など）が先に設定を読んでいても止まらないように
    from matanyone_e.utils.get_default_model import get_matanyone_e_model
    _mae = get_matanyone_e_model(ckpt, torch.device('cuda'))
    if MAE_FAST:
        try:
            _mae_speed_up(_mae)
            log('切り抜きAIを速くする設定を入れました（最初の1区切りだけ、組み直しで数分よけいにかかります）')
        except Exception as e:
            log(f'速くする設定は使えなかったので、ふつうの速さで作ります（{e}）')
            _mae_slow_down()
            return _mae_model(log)
    return _mae


def _person_mask(frame):
    """人がいるところ（白＝人）。人が写っていなければ None"""
    import torch
    global _seg
    if _seg is None:
        from torchvision.models.detection import maskrcnn_resnet50_fpn_v2, MaskRCNN_ResNet50_FPN_V2_Weights
        _seg = maskrcnn_resnet50_fpn_v2(weights=MaskRCNN_ResNet50_FPN_V2_Weights.DEFAULT).to('cuda').eval()
    with torch.inference_mode():
        x = torch.from_numpy(np.ascontiguousarray(frame)).to('cuda').permute(2, 0, 1).float() / 255
        out = _seg([x])[0]
    keep = (out['labels'] == 1) & (out['scores'] > 0.6)          # 1＝人
    if not bool(keep.any()):
        return None
    return ((out['masks'][keep, 0] > 0.5).any(0).cpu().numpy() * 255).astype(np.uint8)


class _MaeEye:
    """片目ぶんを、1コマずつ MatAnyone-E で切り抜く。最初のコマで人を見つけて、あとは追いかける"""
    def __init__(self):
        self.core = None

    def reset(self):
        self.core = None

    def _start(self, f, img):
        import torch, cv2
        from matanyone_e import InferenceCore
        net = _mae_model()
        self.core = InferenceCore(net, cfg=net.cfg)
        mask = _person_mask(f)
        if mask is None:                    # 人が見つからないときは、これまでの切り抜きAIで最初のコマの人の範囲を作る
            m = _model()
            with torch.no_grad():
                x = img[None].float()
                ds = min(1.0, 512 / max(f.shape[:2]))
                mask = ((m(x, None, None, None, None, ds)[1][0, 0] > 0.5).byte() * 255).cpu().numpy()
        # 小さな穴や欠けを埋める（MatAnyone-E の使い方に合わせる：広げてから縮める）
        ker = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (21, 21))
        mask = cv2.erode(cv2.dilate((mask > 0).astype(np.uint8) * 255, ker), ker)
        mt = torch.from_numpy(mask).float().to('cuda')
        self.core.step(img, mt, objects=[1])
        for _ in range(10):                 # 最初のコマを何度か見せて、切り抜きを落ち着かせる（公式と同じ）
            self.core.step(img, first_frame_pred=True)

    def __call__(self, f):
        import torch
        with torch.inference_mode(), torch.amp.autocast(device_type='cuda'):
            img = torch.from_numpy(np.ascontiguousarray(f)).to('cuda').permute(2, 0, 1).float() / 255
            if self.core is None:
                self._start(f, img)
            prob = self.core.step(img)
            a = self.core.output_prob_to_mask(prob).float()
            return (a.clamp(0, 1) * 255).byte().cpu().numpy()


class _Ahead:
    """切り抜きAIが動いている間に、次のコマの読み込み・できたコマの書き出しを後ろで進める（AIを待たせない）"""
    def __init__(self, dec, size, n, enc):
        import queue, threading
        self.q_in, self.q_out, self.err = queue.Queue(4), queue.Queue(4), None
        self.quit = False

        def read():
            try:
                for _ in range(n):
                    buf = dec.stdout.read(size)
                    ok = len(buf) == size
                    while not self.quit:
                        try:
                            self.q_in.put(buf if ok else None, timeout=0.5)
                            break
                        except queue.Full:
                            pass
                    if not ok or self.quit:
                        return
            except Exception as e:
                self.err = self.err or e
            finally:
                while not self.quit:
                    try:
                        self.q_in.put(None, timeout=0.5)
                        break
                    except queue.Full:
                        pass

        def write():
            while True:
                b = self.q_out.get()
                if b is None:
                    return
                if self.err is None:
                    try:
                        enc.stdin.write(b)
                    except Exception as e:
                        self.err = e          # このあとは捨てるだけ（入れる側が止まらないように）
        self.t = [threading.Thread(target=read, daemon=True), threading.Thread(target=write, daemon=True)]
        for x in self.t:
            x.start()

    def get(self):
        return self.q_in.get()

    def put(self, b):
        if self.err is not None:
            raise RuntimeError(f'動画の読み書きに失敗しました（{self.err}）')
        self.q_out.put(b)

    def close(self):
        self.quit = True
        self.q_out.put(None)
        self.t[1].join()


def make_vr_packed(path, t, log, box, light=False, matte_fn=None, quality=None, ai=None, span=None, save_dir=None):
    """span：(始まりの秒, 長さの秒)。書かなければ t で終わる手前の4分（clip_span）
    save_dir：できた動画を、パソコンにダウンロードする代わりに保存する場所。保存した場所を返す"""
    try:
        return _make_vr_packed(path, t, log, box, light, matte_fn, quality, ai, span, save_dir)
    except Exception as e:
        if not _mae_fast_on:
            raise
        err = str(e).strip().splitlines()[0][:200] if str(e).strip() else type(e).__name__
    log(f'途中で止まりました（{err}）。切り抜きAIを速くする設定をやめて、続きから作り直します')
    _mae_slow_down()
    return _make_vr_packed(path, t, log, box, light, matte_fn, quality, ai, span, save_dir)


def _make_vr_packed(path, t, log, box, light, matte_fn, quality, ai, span, save_dir):
    import hashlib, time
    dur = duration(path)
    if span:
        s, L = max(0.0, span[0]), min(dur - max(0.0, span[0]), span[1])
    else:
        s, L = clip_span(path, t, dur)
    W0, H0, fps0 = _probe(path)
    fps = min(float(VR_FPS_MAX), fps0) if fps0 > 0 else 30.0
    quality = quality or ('light' if light else 'orig')
    light = quality == 'light'
    w = min(W0, {'light': VR_LIGHT, 'max': VR_XL}.get(quality, VR_MAX))
    w = (w // 4) * 4
    ai = ai or VR_MATTE
    if matte_fn is None and ai == 'mae':
        try:
            log('切り抜きAI：MatAnyone-E を準備しています…（初回は数分）')
            _mae_model(log)
        except Exception as e:
            log(f'MatAnyone-E を準備できなかったので、これまでの切り抜きAI（Robust Video Matting）で作ります（{e}）')
            ai = 'rvm'
    h = int(round(w * H0 / W0 / 4)) * 4
    half, hm = w // 2, h // 2
    stem = os.path.splitext(os.path.basename(path))[0].split('@')[0]
    out = os.path.join(OUT_DIR, f'{stem}_{fmt(s).replace(":", "-")}_vr180_packed.mp4')
    total = int(L * fps)
    per = max(1, int(round(CHUNK_SEC * fps)))          # 1区切りのコマ数
    nchunk = (total + per - 1) // per
    warm = int(round(WARM_SEC * fps))

    # 途中の置き場：動画の名前・大きさ・場面・画質が同じなら、同じ場所（続きから作れる）
    key = json.dumps([os.path.basename(path), os.path.getsize(path), round(s, 2), round(L, 2), w, h, round(fps, 3),
                      quality, ai if matte_fn is None else 'custom', CHUNK_SEC])
    wd = os.path.join(_work_setup(log), f'{stem[:40]}_{hashlib.md5(key.encode()).hexdigest()[:10]}')
    os.makedirs(wd, exist_ok=True)
    os.utime(wd)
    done = [_saved(f'{wd}/part_{i:04d}.mp4') for i in range(nchunk)]
    if all(done):
        log('前回、切り抜きは全部できていました。1本につなぎます')
    elif any(done):
        log(f'前回の続きから作ります（{sum(done)} / {nchunk} 区切り＝約{sum(done) * CHUNK_SEC} 秒ぶん できています）')

    enc_args = _video_encoder(light, log)
    if not all(done):
        if matte_fn is None and ai == 'rvm':
            log('切り抜きAI：Robust Video Matting を準備しています…')
            _model()
        log(f'{fmt(s)} から {L:.0f} 秒を、{w}×{h}・{fps:.0f}コマで切り抜きます'
            f'（{total} コマ × 左右2。{CHUNK_SEC}秒ごとに保存するので、途中で止まっても続きから作れます）')

    if matte_fn is None and ai == 'mae':
        eyes = [_MaeEye(), _MaeEye()]

        def matte_fn(k, p):
            return eyes[k](p)

        def reset():
            eyes[0].reset()
            eyes[1].reset()
    elif matte_fn is None:
        import torch
        m = _model()
        ds = min(1.0, 512 / max(h, half))
        recs = [[None] * 4, [None] * 4]

        def matte_fn(k, p):
            x = torch.from_numpy(np.ascontiguousarray(p)).cuda().permute(2, 0, 1)[None].float() / 255
            with torch.no_grad():
                res = m(x, *recs[k], ds)
            recs[k] = list(res[2:])
            return (res[1][0, 0].clamp(0, 1) * 255).byte().cpu().numpy()

        def reset():
            recs[0], recs[1] = [None] * 4, [None] * 4
    else:
        def reset():
            pass

    fb = w * h * 3
    tmp = tempfile.mkdtemp()
    t_start, n_new = time.time(), 0
    prev = None                     # 直前に作った区切りの番号（続けて作るときは、切り抜きAIの記憶をそのまま使う）
    try:
        for i in range(nchunk):
            part = f'{wd}/part_{i:04d}.mp4'
            if done[i]:
                continue
            a0 = i * per
            cnt = min(per, total - a0)
            # 前の区切りから続けて作るときは、AIの記憶がつながっているので助走はいらない
            pre = 0 if (prev == i - 1 or i == 0) else min(warm, a0)
            if pre or prev != i - 1:
                reset()
            f0 = a0 - pre
            dec = subprocess.Popen(['ffmpeg', '-v', 'error', '-ss', f'{s + f0 / fps:.4f}', '-t', f'{(pre + cnt + 2) / fps:.4f}', '-i', path,
                                    '-vf', f'scale={w}:{h}:flags=lanczos,fps={fps}', '-frames:v', str(pre + cnt),
                                    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
                                   stdout=subprocess.PIPE)
            loc = f'{tmp}/part.mp4'
            enc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y',
                                    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h + hm}', '-framerate', f'{fps}', '-i', 'pipe:0',
                                    '-an'] + enc_args + [loc], stdin=subprocess.PIPE)
            k = 0
            fr = None
            io_ = _Ahead(dec, fb, pre + cnt, enc)
            try:
                while k < pre + cnt:
                    buf = io_.get()
                    if buf is None:
                        break
                    fr = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
                    a = np.concatenate([matte_fn(0, fr[:, :half]), matte_fn(1, fr[:, half:])], axis=1)
                    k += 1
                    am = ((a[0::2].astype(np.uint16) + a[1::2]) // 2).astype(np.uint8)       # 縦だけ半分に
                    if k <= pre:
                        continue        # 助走：切り抜きAIを慣らすだけで、動画には入れない
                    io_.put(np.concatenate([fr, np.repeat(am[:, :, None], 3, axis=2)], axis=0).tobytes())
                    if a0 + k - pre == 1:
                        p = Image.fromarray(np.dstack([fr, a]), 'RGBA')
                        p.thumbnail((1440, 1440))
                        p.save(out.replace('_packed.mp4', '_packed_first.png'))
                # 元の動画の終わりで少し足りなかったときは、最後のコマをくり返して長さをそろえる（音とずれないように）
                if fr is not None:
                    while k - pre < cnt:
                        io_.put(np.concatenate([fr, np.repeat(am[:, :, None], 3, axis=2)], axis=0).tobytes())
                        k += 1
            finally:
                io_.close()
                try:
                    enc.stdin.close()
                except Exception:
                    pass
                enc.wait()
                dec.kill()                  # 読み終わっていれば何も起きない。途中で止まったときに、読む側が待ち続けないように
                io_.t[0].join()
                dec.stdout.close()
                dec.wait()
            if enc.returncode != 0 or fr is None or io_.err is not None:
                raise RuntimeError('動画を書き出せませんでした（上に英語のエラーが出ていたら教えてください）')
            _put(loc, part)                 # 最後まで書けたものだけを「できた」と数える（途中で落ちても壊れた区切りを使わない）
            done[i] = True
            prev = i
            n_new += 1
            left = nchunk - sum(done)
            el = time.time() - t_start
            msg = f'  {min(L, (i + 1) * CHUNK_SEC):.0f} / {L:.0f} 秒 まで切り抜いて保存しました'
            if left:
                msg += f'（残り 約{el / n_new * left / 60:.0f} 分）'
            log(msg)

        # 1本につなぐ（つなぐだけなので画質は落ちない）。音は元の動画から付ける
        log('区切りを1本につないでいます…')
        lst = f'{tmp}/list.txt'
        with open(lst, 'w') as f:
            for i in range(nchunk):
                f.write("file '" + f'{wd}/part_{i:04d}.mp4'.replace("'", "'\\''") + "'\n")
        r = subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', lst,
                            '-ss', f'{s:.3f}', '-t', f'{L:.3f}', '-i', path,
                            '-map', '0:v', '-map', '1:a?', '-c:v', 'copy'] +
                           (['-tag:v', 'hvc1'] if 'hvc1' in enc_args else []) +
                           ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-shortest', out],
                           capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(f'1本につなげませんでした（区切りは残っているので、もう一度実行すると続きから試せます）：{r.stderr[-400:]}')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    mb = os.path.getsize(out) / 1048576
    if save_dir:                                      # 保存できたのを確かめてから、途中の区切りを消す
        base, k = os.path.basename(out)[:-len('_vr180_packed.mp4')], 1
        dst = os.path.join(save_dir, f'{base}_vr180_packed.mp4')
        while _saved(dst):                            # 同じ名前の動画があれば上書きしない
            k += 1
            dst = os.path.join(save_dir, f'{base}_{k}_vr180_packed.mp4')
        log('できた動画を保存しています…')
        _put(out, dst)
        os.remove(out)
        out = dst
    shutil.rmtree(wd, ignore_errors=True)             # できたので、途中の区切りは消す
    log(f'完了しました：{out}（{mb:.0f} MB）')
    if not save_dir:
        _download(out, log, box)
    return out


# =====================================================================
# 夜にまとめて作る（VR180だけ）
#   RunPod：content/upload にドラッグした動画を Global volume の「VR180/1_これから作る」に移し、順番に作って「2_できた動画」に入れる。
#           全部終わったら Pod を消す。朝に別の Pod で morning() を実行して受け取る
#   Colab ：マイドライブ/飛び出す写真ルーム_作業用 の「1_これから作る」に入れた動画を作り、「2_できた動画」に入れる。
#           元の動画は「3_作り終わった元の動画」に移す（消さない）。全部終わったら接続を切る
#   途中で Pod が消えても・Colab が切れても、次に同じように実行すれば続きから作る
# =====================================================================
NIGHT_MAX_MIN = 20      # 名前に「@時間」がない動画を、丸ごと作ってよい長さ（分）。これより長いものは飛ばす
_IN, _OUT, _OLD = '1_これから作る', '2_できた動画', '3_作り終わった元の動画'


def _night_root():
    if _on_runpod():
        return _gv_root()
    if not os.path.isdir('/content/drive/MyDrive'):
        from google.colab import drive
        drive.mount('/content/drive')
    return WORK_DRIVE


def _videos(d):
    return sorted(f for f in os.listdir(d) if f.lower().endswith(VIDEO_EXT) and not f.startswith('.')) if os.path.isdir(d) else []


def _wait_upload(d, secs=15):
    """ドラッグしている途中の動画がなくなるまで待つ"""
    import time
    last, same, told = None, time.time(), False
    while True:
        sig = [(f, os.path.getsize(os.path.join(d, f))) for f in _videos(d)]
        # Jupyterが受け取っている途中のもの
        if sig != last:
            last, same = sig, time.time()
        if not sig or time.time() - same >= secs:
            return
        if not told:
            print('アップロードが終わっているか確かめています…', flush=True)
            told = True
        time.sleep(3)


def _dir_size(d):
    return sum(os.path.getsize(os.path.join(r_, f)) for r_, _, fs in os.walk(d) for f in fs)


def night(quality='orig', ai=None, stop=True, volume_ok=False, minutes=None):
    """「1_これから作る」の動画を全部作る。stop=True なら、終わったあと Pod を消す（Colabは接続を切る）
    volume_ok：Global volume をつないだのに「見つからない」と出るときだけ True にする"""
    global OUT_DIR, UPLOAD, WORK_DIR, LEN_MIN
    import time
    if minutes:
        LEN_MIN = float(minutes)
    pod = _on_runpod()
    if pod and not (_gv_ok() or volume_ok):
        print('⚠ Global volume がつながっているか確かめられなかったので、始めませんでした。\n'
              '  つながっていないと、Podを消したときに、できた動画もなくなります。\n'
              '  ・つないでいない → 「Add volume」で Global volume をつないだ Pod を作り直してください\n'
              '  ・たしかにつないだ → セルの中の Global_volumeをつないだ を True にして、もう一度実行してください')
        return
    root = _night_root()
    din, dout, dold = (f'{root}/{x}' for x in (_IN, _OUT, _OLD))
    for d in (din, dout, f'{root}/_途中') if pod else (din, dout, dold):
        os.makedirs(d, exist_ok=True)
    if pod:
        WORK_DIR = f'{root}/_途中'
        _pod_mark()
    local, OUT_DIR, UPLOAD = '/content/night_in', '/content/night_out', False
    os.makedirs(local, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)

    lines, rec = [], f'{root}/記録_{time.strftime("%m-%d_%H%M", time.gmtime(time.time() + 9 * 3600))}.txt'

    def log(m):
        m = str(m)
        print(m, flush=True)
        lines.append(time.strftime('%H:%M ', time.gmtime(time.time() + 9 * 3600)) + m)

    def save_log():
        try:
            with open(rec, 'w') as f:
                f.write('\n'.join(lines) + '\n')
        except Exception:
            pass

    if pod:                                 # ドラッグされた動画を Global volume に移す（8時間で Pod が消えても、次に続きから作れる）
        up = '/content/upload'
        _wait_upload(up)
        for f in _videos(up):
            p = os.path.join(up, f)
            log(f'受け取っています：{f}（{os.path.getsize(p) / 1048576:.0f} MB）')
            _put(p, os.path.join(din, f))
            shutil.move(p, os.path.join(local, f))

    names = _videos(din)
    if pod:
        broken = [f for f in names if not _saved(os.path.join(din, f))]
        for f in broken:
            log(f'⚠ 最後まで入っていないので飛ばします（もう一度入れてください）：{f}')
        names = [f for f in names if f not in broken]
    if not names:
        print('作る動画がありません。' + ('左のファイル欄で content → upload を開いて動画をドラッグし、終わってからもう一度実行してください' if pod
              else f'Googleドライブの「マイドライブ/飛び出す写真ルーム_作業用/{_IN}」に動画を入れて、もう一度実行してください'))
        return                              # 何も入っていないときは、Podは消さない

    jobs = []
    for f in names:
        try:
            p = os.path.join(din, f)
            w, h, _ = _probe(p)
            dur, t = duration(p), time_from_name(f)
            if w < 1.9 * h:
                log(f'⚠ VR180ではなさそうなので飛ばします：{f}')
            elif t is not None:
                sp = clip_span(p, t, dur)
                log(f'・{f}：{fmt(sp[0])} から {fmt(sp[0] + sp[1])} まで')
                jobs.append((f, sp))
            elif dur <= NIGHT_MAX_MIN * 60:
                jobs.append((f, (0.0, dur)))
            else:
                log(f'⚠ {fmt(dur)} と長くて、作る場面が分からないので飛ばします（名前の最後に「@12分30秒」のように書くと、そこで終わる手前の{LEN_MIN:g}分を作ります）：{f}')
        except Exception as e:
            log(f'⚠ 開けないので飛ばします：{f}（{e}）')
    if not jobs:
        log('作れる動画がありませんでした')
        save_log()
        return
    log(f'これから {len(jobs)} 本（合わせて {fmt(sum(j[1][1] for j in jobs))}）を作ります')
    for i, (f, sp) in enumerate(jobs, 1):
        log(f'  {i}. {f}（{fmt(sp[1])}）')
    if stop:
        log('全部終わったら、' + ('Podを自動で消します。ブラウザは閉じて大丈夫です' if pod
            else '接続を自動で切ります。Colab Proでは、パソコンとこのページは開いたままにしてください（スリープもしないように）'))
    save_log()

    done, bad, t0, sec = [], [], time.time(), 0.0
    try:
        for i, (f, sp) in enumerate(jobs, 1):
            log(f'―― {i} / {len(jobs)} 本目：{f}')
            src, lp = os.path.join(din, f), os.path.join(local, f)
            try:
                if not (os.path.exists(lp) and os.path.getsize(lp) == os.path.getsize(src)):
                    shutil.copyfile(src, lp)
                out = make_vr_packed(lp, None, log, None, quality=quality, ai=ai, span=sp, save_dir=dout)
                done.append(os.path.basename(out))
                if pod:                     # アップロードした写しなので、場所を空けるために消す
                    os.remove(src)
                    if os.path.exists(src + '.ok'):
                        os.remove(src + '.ok')
                else:
                    os.makedirs(dold, exist_ok=True)
                    q, k = os.path.join(dold, f), 1
                    while os.path.exists(q):
                        k += 1
                        q = os.path.join(dold, f'{os.path.splitext(f)[0]}_{k}{os.path.splitext(f)[1]}')
                    shutil.move(src, q)
            except Exception as e:
                bad.append(f)
                log(f'⚠ 作れませんでした（元の動画と途中までの分は残してあるので、次に実行すると続きから作ります）：{f}\n  {e}')
            finally:
                if os.path.exists(lp):
                    os.remove(lp)
            sec += sp[1]
            left = sum(j[1][1] for j in jobs[i:])
            if left:
                log(f'残り {len(jobs) - i} 本・約 {(time.time() - t0) / sec * left / 60:.0f} 分')
            save_log()
    except KeyboardInterrupt:
        log('■ で止めました。' + ('Podは消していません' if pod else '接続は切っていません') + '（もう一度実行すると続きから作ります）')
        save_log()
        return
    log(f'おわりました：できた {len(done)} 本' + (f'・作れなかった {len(bad)} 本（{"、".join(bad)}）' if bad else '') +
        f'・かかった時間 {(time.time() - t0) / 60:.0f} 分')
    if pod:
        gb = _dir_size(root) / 1024 ** 3
        log(f'Global volume の動画：{gb:.1f} GB（AIと合わせて100GBまで無料）。パソコンに保存したら morning() で消してください')
    save_log()
    if stop:
        _night_end(pod, log, save_log)


def _night_end(pod, log, save_log):
    import time
    try:
        os.sync()                           # 書き残しをディスクに送り出す
        print('1分後に' + ('Podを消します' if pod else '接続を切ります') + '。やめるときは ■ を押してください', flush=True)
        time.sleep(60)
    except KeyboardInterrupt:
        print('やめました。' + ('Podは動いたままです（料金がかかります）' if pod else '接続はつながったままです'))
        return
    if pod:
        import runpod_env
        runpod_env.delete_pod()
        return
    from google.colab import drive, runtime
    try:
        drive.flush_and_unmount(timeout_ms=30 * 60 * 1000)   # ドライブに送り終わるまで待つ
    except Exception as e:
        print(f'⚠ ドライブへの保存が終わったか確かめられなかったので、接続は切りませんでした（{e}）。ドライブに動画があるのを見てから切ってください')
        return
    runtime.unassign()


def morning():
    """できた動画のダウンロードのリンクと、保存できたものを消すボタンを出す（RunPod用）"""
    if not _on_runpod():
        print(f'できた動画は、Googleドライブの「マイドライブ/飛び出す写真ルーム_作業用/{_OUT}」にあります。そこから直接ダウンロードできます')
        return
    import runpod_env as R
    from html import escape
    from urllib.parse import quote
    d = f'{_gv_root()}/{_OUT}'
    vs = [f for f in _videos(d) if _saved(os.path.join(d, f))]
    left = _videos(f'{_gv_root()}/{_IN}')
    if left:
        print(f'まだ作っていない（途中の）動画が {len(left)} 本あります。「夜にまとめて作る」をもう一度実行すると、続きから作ります')
    if not vs:
        print('できた動画はまだありません')
        return
    base = R._server()['base'].rstrip('/')
    checks, rows = {}, []
    for f in vs:
        p = os.path.join(d, f)
        checks[f] = W.Checkbox(description='保存できた', indent=False, layout=W.Layout(width='110px'))
        rows.append(W.HBox([checks[f], W.HTML(f'<a href="{base}/files/{quote(R._rel(p))}?download=1" download="{escape(f)}" style="font-size:15px">'
                                             f'⬇ {escape(f)}（{os.path.getsize(p) / 1048576:.0f} MB）</a>')]))
    b1 = W.Button(description='印を付けた動画を消す', button_style='warning', layout=W.Layout(width='220px'))
    b2 = W.Button(description='本当に消す', button_style='danger', layout=W.Layout(width='140px', display='none'))
    msg = W.HTML('1本ずつ押してパソコンに保存し、開けるのを確かめたら「保存できた」に印を付けて消してください（無料の100GBを空けるため）')

    def ask(_):
        n = sum(c.value for c in checks.values())
        b2.layout.display = '' if n else 'none'
        msg.value = f'{n} 本を消します。消すと戻せません' if n else '消す動画に印を付けてください'

    def go(_):
        b2.layout.display = 'none'
        n = 0
        for f, c in checks.items():
            if c.value and not c.disabled:
                os.remove(os.path.join(d, f))
                if os.path.exists(os.path.join(d, f + '.ok')):
                    os.remove(os.path.join(d, f + '.ok'))
                c.disabled = True
                c.description = '消しました'
                n += 1
        msg.value = f'{n} 本を消しました'
    b1.on_click(ask)
    b2.on_click(go)
    display(W.VBox(rows + [W.HBox([b1, b2]), msg]))


def start(upload=False):
    if upload:
        _upload()
    else:
        _mount()
    try:
        from google.colab import output
        output.enable_custom_widget_manager()
    except Exception:
        pass
    vids = sorted(f for f in os.listdir(IN_DIR) if f.lower().endswith(VIDEO_EXT))
    if not vids:
        print('動画がありません。もう一度実行して動画を選んでください' if upload
              else f'{IN_DIR} に動画を入れてから、もう一度実行してください')
        return

    dd = W.Dropdown(options=vids, description='動画', layout=W.Layout(width='560px'))
    go = W.Button(description='サムネイルを出す', button_style='primary')
    name_btn = W.Button(button_style='success', layout=W.Layout(width='300px'))
    hint = W.HTML(layout=W.Layout(display='none'))
    hint.value = ('<div style="background:#fff3cd;color:#664d03;padding:8px 12px;border-radius:6px;line-height:1.6">'
                  '<b>普通の動画です。立体にするなら '
                  + ('video3d_runpod.ipynb' if _on_runpod() else '<a href="https://colab.research.google.com/github/noshukukangen-lgtm/pop-photo-room/'
                     'blob/main/colab/video3d_colab.ipynb" target="_blank">video3d_colab</a>')
                  + ' のほうが向いています。</b><br>そちらは全部のコマで立体になります。ここで作ると、最初のコマの形のままの立体になります。</div>')
    whole_btn = W.Button(button_style='success', layout=W.Layout(width='300px', display='none'))
    vrc = W.Checkbox(description='VR180（左に左目・右に右目が並んだ動画）', indent=False)
    full = W.Checkbox(description='長いまま（ループにしない・音声つき。選んだ時間で終わる）', indent=False)
    mins = W.BoundedFloatText(value=LEN_MIN, min=0.5, max=60, step=1, description='長さ（分）', layout=W.Layout(width='200px'))
    qual = W.Dropdown(options=[('元の画質（HEVC・横最大5760）', 'orig'), ('最大（HEVC・横6720。8Kの動画用の実験）', 'max'),
                               ('軽め（H.264・横2880。元の画質がカクつくとき）', 'light')],
                      description='VR180の画質', style={'description_width': 'initial'}, layout=W.Layout(width='560px'))
    mai = W.Dropdown(options=[('MatAnyone-E（新しい・おすすめ。髪の毛の境目が細かい）', 'mae'),
                              ('Robust Video Matting（これまで・軽い）', 'rvm')], value=VR_MATTE,
                     description='VR180の切り抜きAI', style={'description_width': 'initial'}, layout=W.Layout(width='560px'))
    area = W.VBox()
    box = W.Output()

    def log(m):
        with box:
            print(m)

    def path():
        return os.path.join(IN_DIR, dd.value)

    def on_mins(_=None):
        global LEN_MIN
        LEN_MIN = float(mins.value)
    mins.observe(on_mins, 'value')

    def on_opts(_=None):
        mins.layout.display = '' if full.value else 'none'
        hint.layout.display = '' if HINT_3D and not vrc.value else 'none'
        qual.layout.display = mai.layout.display = '' if (vrc.value and full.value) else 'none'
    vrc.observe(on_opts, 'value')
    full.observe(on_opts, 'value')

    def on_dd(_=None):
        t = time_from_name(dd.value)
        name_btn.layout.display = 'none' if t is None else ''
        if t is not None:
            name_btn.description = f'ファイル名の時間（{fmt(t)}）で作る'
        try:
            d = duration(path())
        except Exception:
            d = 0
        whole_btn.layout.display = '' if 0 < d <= WHOLE_MAX_MIN * 60 else 'none'
        whole_btn.description = f'この動画をまるごと使う（{fmt(d)}）'
        try:
            w, h = frame_size(path(), min(1, d / 2) if d else 1, 64)
            vrc.value = w >= 1.9 * h        # 横が縦の約2倍ならVR180とみなす（違えば外せる）
            full.value = vrc.value          # VR180は最初から「長いまま」
        except Exception:
            pass
        on_opts()
    dd.observe(on_dd, 'value')
    on_dd()

    def grid(times, imgs, on_pick):
        cells = []
        for t, b in zip(times, imgs):
            img = W.Image(value=b or b'', format='jpeg', layout=W.Layout(width='160px'))
            btn = W.Button(description=fmt(t), layout=W.Layout(width='160px'))
            btn.on_click(lambda _, t=float(t): on_pick(t))
            cells.append(W.VBox([img, btn]))
        return W.GridBox(cells, layout=W.Layout(grid_template_columns='repeat(6, 170px)'))

    def level1(_=None):
        p = path()
        dur = duration(p)
        long = dur > 120
        area.children = [W.HTML('サムネイルを作っています…')]
        times = list(np.arange(0, dur, 60.0 if long else 2.0))
        imgs = thumbs(p, times)
        msg = '1分ごと。近い場面をクリックすると、前後1分を2秒ごとに出します' if long else '2秒ごと。欲しい場面（長いままなら終わりにしたい場面）をクリック'
        area.children = [W.HTML(f'<b>{dd.value}</b>（{fmt(dur)}）：{msg}'), grid(times, imgs, level2 if long else confirm)]

    def level2(t):
        p = path()
        dur = duration(p)
        area.children = [W.HTML(f'{fmt(t)} の前後のサムネイルを作っています…')]
        times = list(np.arange(max(0.0, t - 60), min(dur, t + 60), 2.0))
        imgs = thumbs(p, times)
        back = W.Button(description='← 戻る')
        back.on_click(level1)
        area.children = [W.HBox([back, W.HTML(f'　{fmt(times[0])}〜{fmt(times[-1])}：2秒ごと。欲しい場面（長いままなら終わりにしたい場面）をクリック')]),
                         grid(times, imgs, confirm)]

    def confirm(t):
        p = path()
        big = W.Image(value=thumb(p, t, 640), format='jpeg', layout=W.Layout(width='480px'))
        ok = W.Button(description='この場面で作る', button_style='success', layout=W.Layout(width='240px'))
        back = W.Button(description='← 選び直す')
        back.on_click(lambda _: level2(t) if duration(p) > 120 else level1())
        ok.on_click(lambda _: run(t))
        area.children = [W.HTML(f'<b>{fmt(t)}</b> の場面'), big, W.HBox([ok, back])]

    def run(t):
        try:
            if full.value and vrc.value:
                make_vr_packed(path(), t, log, box, quality=qual.value, ai=mai.value)
            elif full.value:
                make_full(path(), t, log, box, vrc.value)
            else:
                make(path(), t, log, box, vrc.value)
        except Exception as e:
            log(f'失敗しました：{e}')

    def run_whole(_=None):
        """場面を選ばず、動画の最初から最後まで作る（ループにしない・音声つき）"""
        whole_btn.disabled = True           # 作っている間に2回押しても、2本作らないように
        try:
            p = path()
            d = duration(p)
            log(f'{dd.value} を、まるごと（{d:.1f} 秒）作ります')
            if vrc.value:
                make_vr_packed(p, d, log, box, quality=qual.value, ai=mai.value, span=(0.0, d))
            else:
                make_full(p, d, log, box, False, span=(0.0, d))
        except Exception as e:
            log(f'失敗しました：{e}')
        finally:
            whole_btn.disabled = False

    go.on_click(level1)
    whole_btn.on_click(run_whole)
    name_btn.on_click(lambda _: run(time_from_name(dd.value)))
    display(W.VBox([W.HBox([dd, go, name_btn]), hint, whole_btn, vrc, full, mins, qual, mai, area, box]))
