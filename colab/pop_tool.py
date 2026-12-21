# pop_tool.py — 写真から、アプリ用の「〜_pop.png」を作る（Colab用）
#   左半分＝写真、右半分＝ 赤:奥行き上位8bit / 緑:奥行き下位8bit / 青:切り抜き
#   切り抜き：BiRefNet-V2（2026年11月・おすすめ）か BiRefNet_HR（これまで）。start(cut='v2') のように選ぶ
#     （顔の範囲で欠けた所は埋める。顔の範囲はPNGに書いておき、アプリが顔の形に使う）
#   アップスケール：長い辺が UPSCALE_BELOW より小さい写真（インスタ・LINEの写真など）だけ、AI（Real-ESRGAN x4plus）で
#     長い辺 UPSCALE_TO まで大きくしてから処理する。肌の質感が残るよう、自然寄りの設定1つにしてある（ノートに設定欄はなし）
#     変えたいときは下の UPSCALE_〜 の数字を直す（start(upscale=False) でオフにもできる）
#   奥行き：Depth Pro 2（Apple・2026年11月。くっきり・写真のカメラ情報も使う）か Depth-Anything-V2-Large（これまで）
#     start(depth='pro2', size='l') のように選ぶ。Depth Pro 2 の学習済みデータは研究目的の利用条件
#
# 使い方（Colabのセルで）:
#   !pip -q install timm kornia einops pillow-heif
#   !curl -sL https://raw.githubusercontent.com/noshukukangen-lgtm/pop-photo-room/main/colab/pop_tool.py -o /content/pop_tool.py
#   import sys, importlib; sys.path.insert(0, '/content'); import pop_tool; importlib.reload(pop_tool); pop_tool.start(upload=True)
#
#   upload=True ：その場で写真をアップロードして、できたものはまとめてzipでダウンロード（Googleドライブにはさわらない）
#   upload=False：マイドライブ/kirinuki/input_images の写真を処理して output_pop に保存
import os, io, sys, json, zipfile, subprocess, numbers
import numpy as np
from PIL import Image, ImageOps, PngImagePlugin

LONG_SIDE = 6144     # 出力の長辺の上限。これ以下の写真（スマホのふつうの写真・2400万画素まで）は縮めずに元の細かさのまま作る
                     # これより大きい写真（5000万画素など）だけ、Questのブラウザがメモリ不足で止まらないよう 6144 まで縮める
MODEL_SIZE = 2048    # 切り抜きAIに入れる大きさ
DEPTH_SIZE = 1022    # 奥行きAIに入れる大きさ（14の倍数）
SKIP_DONE = True     # もうできている写真は飛ばす
CUT_AI = 'v2'        # 切り抜きAI：'v2'（BiRefNet-V2・おすすめ）か 'hr'（BiRefNet_HR・これまで）
DEPTH_AI = 'pro2'    # 'pro2'（Depth Pro 2）か 'v2'（Depth-Anything-V2-Large）
PRO2_SIZE = 'l'      # Depth Pro 2 の大きさ：'s'・'b'・'l'（おすすめ）・'h'（最大）
FACE_FIX = True     # 顔の範囲は切り抜きで消さない（横顔の鼻や、肌と背景が似ている所が欠けないように）
UPSCALE = True       # 小さい写真をAIで大きくしてから立体にする（False でオフ＝これまでどおり）
UPSCALE_BELOW = 2000 # 長い辺がこれより小さい写真だけ大きくする（最近のスマホ写真＝4000くらいは、そのまま通す）
UPSCALE_TO = 4000    # 大きくしたあとの長い辺（AIは最大4倍まで。横1080の写真なら約4倍）
UPSCALE_MIX = 0.7    # AIの強さ（0〜1）。自然寄りのおすすめ：AIを7割、ふつうの拡大を3割混ぜて、肌がツルッとしすぎず、シワや質感が残るようにする
                     # 顔の補正AI（GFPGANなど）は使わない（顔が作り物っぽくなるため）
IMG_EXT = ('.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp')

try:
    from pillow_heif import register_heif_opener
    register_heif_opener()
except Exception:
    pass

_cut = _depth = _pro2 = _H = _U = None
_pro2_long = 1536    # Depth Pro 2 に渡す写真の長い辺（GPUのメモリで決める）


def _run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        tail = '\n'.join((r.stdout + r.stderr).strip().splitlines()[-15:])
        raise RuntimeError(f'部品を入れられませんでした：{" ".join(cmd[:6])}…\n{tail}')


def _fetch_pro2_weights(preset):
    """Depth Pro 2 の学習済みデータ（Hは約3GB）を、通信が切れても続きから自動で取り直してダウンロードする
    （ライブラリ任せだと途中で切れたら最初からやり直しになり、エラーで止まってしまうため）"""
    import time, urllib.request, torch
    from pathlib import Path
    from depth_pro_2.model import PRESETS
    cfg = PRESETS[preset]
    folder = Path(torch.hub.get_dir()) / 'checkpoints'
    folder.mkdir(parents=True, exist_ok=True)
    for url in [cfg.checkpoint_uri, cfg.fov_checkpoint_uri]:
        if not url:
            continue
        dst = folder / url.rsplit('/', 1)[-1]
        if dst.exists():
            continue
        part = dst.with_name(dst.name + '.part')
        total, fails, last = None, 0, -1
        while True:
            have = part.stat().st_size if part.exists() else 0
            try:
                req = urllib.request.Request(url, headers={'Range': f'bytes={have}-'} if have else {})
                with urllib.request.urlopen(req, timeout=60) as r:
                    if have and r.status != 206:      # 続きからに対応していないときは最初から
                        have = 0
                    size = r.headers.get('Content-Length')
                    total = have + int(size) if size else total
                    with open(part, 'ab' if have else 'wb') as f:
                        while True:
                            buf = r.read(8 << 20)
                            if not buf:
                                break
                            f.write(buf)
                            have += len(buf)
                            if total:
                                pct = have * 100 // total
                                if pct // 10 != last // 10:
                                    print(f'  学習済みデータ {dst.name}：{have / 2**30:.2f} / {total / 2**30:.2f} GB（{pct}%）')
                                last = pct
                if total is None or have >= total:
                    part.rename(dst)
                    break
                raise ConnectionError('途中で切れました')
            except Exception as e:
                if getattr(e, 'code', None) == 416:          # もう全部そろっていた
                    part.rename(dst)
                    break
                fails += 1
                if fails > 20:
                    raise RuntimeError(f'学習済みデータを何度やってもダウンロードできませんでした（{e}）。少し待ってからもう一度実行してください。'
                                       '途中まで取れた分は残っているので、続きから再開します') from e
                wait = min(60, 5 * fails)
                print(f'  通信が切れました（{type(e).__name__}）。{wait}秒後に続きから再開します…（{fails}回目）')
                time.sleep(wait)


def _pro2_model():
    """Depth Pro 2 を入れて読み込む（初回は数分）"""
    global _pro2, _pro2_long
    if _pro2 is None:
        import torch
        try:
            import depth_pro_2  # noqa: F401
        except ImportError:
            _run([sys.executable, '-m', 'pip', 'install', '-q', '--no-deps',
                  'git+https://github.com/apple-aiml-research/ml-depth-pro-2.git'])
            _run([sys.executable, '-m', 'pip', 'install', '-q', 'av>=14.1', 'pillow-heif', 'timm>=1.0.27,<1.1'])
            import importlib
            importlib.invalidate_caches()
        from depth_pro_2 import create_model_and_transforms
        p = torch.cuda.get_device_properties(0)
        mem = p.total_memory / 2**30
        bf16 = torch.cuda.get_device_capability(0)[0] >= 8      # T4 は bfloat16 に非対応なので float16
        _pro2_long = 2048 if mem >= 20 else 1536
        print(f'奥行きAI（Depth Pro 2・{PRO2_SIZE.upper()}）を準備中…（GPU：{p.name}・写真は長い辺 {_pro2_long} で計算）')
        _fetch_pro2_weights(f'depthpro2-{PRO2_SIZE}')
        _pro2 = create_model_and_transforms(f'depthpro2-{PRO2_SIZE}',
                                            precision=torch.bfloat16 if bf16 else torch.float16)
    return _pro2


def _heads():
    """顔の範囲を見つける部品（heads.py）を、いつも最新にして読み込む"""
    global _H
    if _H is None:
        import importlib, time, urllib.request
        p = '/content/heads.py'
        try:
            urllib.request.urlretrieve('https://raw.githubusercontent.com/noshukukangen-lgtm/pop-photo-room/main/colab/heads.py'
                                       f'?t={int(time.time())}', p)
        except Exception:
            if not os.path.exists(p):
                raise
        if '/content' not in sys.path:
            sys.path.insert(0, '/content')
        import heads
        _H = importlib.reload(heads)
        print('顔を見つけるAI（Keypoint R-CNN）を準備中…')
        _H._model()
    return _H


def _upscaler():
    """アップスケールの部品（upscale.py）を、いつも最新にして読み込む"""
    global _U
    if _U is None:
        import importlib, time, urllib.request
        p = '/content/upscale.py'
        try:
            urllib.request.urlretrieve('https://raw.githubusercontent.com/noshukukangen-lgtm/pop-photo-room/main/colab/upscale.py'
                                       f'?t={int(time.time())}', p)
        except Exception:
            if not os.path.exists(p):
                raise
        if '/content' not in sys.path:
            sys.path.insert(0, '/content')
        import upscale
        _U = importlib.reload(upscale)
        _U.model()
    return _U


def _models():
    global _cut, _depth
    import torch
    from transformers import AutoModelForImageSegmentation, AutoImageProcessor, AutoModelForDepthEstimation
    if _cut is None:
        if CUT_AI == 'v2':
            # BiRefNet-V2（DINOv3を土台にした新しい版）。float16 だと結果が壊れるので float32 のまま使う
            #（GPUの上では、中で自動的に bfloat16 で計算してくれる）。入れる大きさを MODEL_SIZE にそろえる
            print('切り抜きAI（BiRefNet-V2）を準備中…')
            _cut = AutoModelForImageSegmentation.from_pretrained('ZhengPeng7/BiRefNet-V2-HRSOD', trust_remote_code=True)
            try:
                _cut.config.size = [MODEL_SIZE, MODEL_SIZE]
                _cut.config.ir_size = [MODEL_SIZE, MODEL_SIZE]
            except Exception:
                pass
            _cut = _cut.eval().cuda()
            _cut._half = False
        else:
            print('切り抜きAI（BiRefNet_HR）を準備中…')
            _cut = AutoModelForImageSegmentation.from_pretrained('ZhengPeng7/BiRefNet_HR', trust_remote_code=True)
            _cut = _cut.eval().cuda().half()
            _cut._half = True
    if _depth is None and DEPTH_AI == 'v2':
        print('奥行きAI（Depth-Anything-V2-Large）を準備中…')
        name = 'depth-anything/Depth-Anything-V2-Large-hf'
        _depth = (AutoImageProcessor.from_pretrained(name),
                  AutoModelForDepthEstimation.from_pretrained(name).eval().cuda())
    return _cut, _depth


def _mask(img):
    import torch
    import torchvision.transforms as T
    cut, _ = _models()
    tf = T.Compose([T.Resize((MODEL_SIZE, MODEL_SIZE)), T.ToTensor(),
                    T.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225])])
    x = tf(img).unsqueeze(0).cuda()
    if getattr(cut, '_half', True):
        x = x.half()
    with torch.no_grad():
        p = cut(x)[-1].sigmoid()[0, 0].float().cpu().numpy()
    p = np.nan_to_num(p, nan=0.0)
    m = Image.fromarray((p * 255).astype(np.uint8)).resize(img.size, Image.BILINEAR)
    return np.asarray(m)


def _f35(path):
    """写真に記録された焦点距離（35mm換算）。なければ None"""
    try:
        from PIL import ExifTags
        f = Image.open(path).getexif().get_ifd(ExifTags.IFD.Exif).get(ExifTags.Base.FocalLengthIn35mmFilm)
        return float(f) if isinstance(f, numbers.Real) and f > 0 else None
    except Exception:
        return None


def _depthmap_pro2(img, f35):
    """Depth Pro 2 の奥行き。0〜1（大きいほど手前）と、本当の距離（メートル）の目安"""
    import torch
    import torch.nn.functional as F
    model, tf = _pro2_model()
    small = img.copy()
    small.thumbnail((_pro2_long, _pro2_long), Image.LANCZOS)
    a = np.asarray(small)
    f_px = None
    if f35:                                            # カメラの情報があれば、本当の距離がより正確になる
        f_px = f35 * np.hypot(a.shape[1], a.shape[0]) / np.hypot(36, 24)
    with torch.no_grad():
        p = model.infer(tf(a), f_px=f_px)
    inv = p['inverse_depth'].float()
    inv = F.interpolate(inv[None, None], size=(img.height, img.width), mode='bicubic', align_corners=False)[0, 0]
    d = np.nan_to_num(inv.cpu().numpy(), nan=0.0, posinf=0.0, neginf=0.0)
    lo, hi = np.percentile(d, 0.5), np.percentile(d, 99.5)
    d = np.clip((d - lo) / max(1e-9, hi - lo), 0, 1)
    meters = None
    if p.get('depth') is not None:
        m = p['depth'].float().cpu().numpy()
        m = m[np.isfinite(m)]
        if m.size:
            meters = {'near': float(np.percentile(m, 2)), 'far': float(np.percentile(m, 98)),
                      'focal_from_photo': bool(f35)}
    return d, meters


def _depthmap(img):
    import torch
    _, (proc, model) = _models()
    small = img.copy()
    small.thumbnail((DEPTH_SIZE, DEPTH_SIZE))
    inp = proc(images=small, return_tensors='pt', size={'height': DEPTH_SIZE, 'width': DEPTH_SIZE},
               do_resize=False).to('cuda') if False else proc(images=small, return_tensors='pt').to('cuda')
    with torch.no_grad():
        d = model(**inp).predicted_depth
    d = torch.nn.functional.interpolate(d[:, None], size=(img.height, img.width), mode='bicubic',
                                        align_corners=False)[0, 0].cpu().numpy()
    d = (d - d.min()) / max(1e-6, d.max() - d.min())   # 0〜1（大きいほど手前）
    return d


def make_pop(src_path, out_path):
    img = ImageOps.exif_transpose(Image.open(src_path)).convert('RGB')
    img.thumbnail((LONG_SIDE, LONG_SIDE), Image.LANCZOS)
    up = None
    if UPSCALE and max(img.size) < UPSCALE_BELOW:
        before = img.size
        img = _upscaler().upscale(img, min(UPSCALE_TO, LONG_SIDE), UPSCALE_MIX)
        if img.size != before:
            up = f'{before[0]}x{before[1]}->{img.size[0]}x{img.size[1]}'
            print(f'  アップスケール：{before[0]}×{before[1]} → {img.size[0]}×{img.size[1]}')
    w, h = img.size
    mask = _mask(img)
    H = _heads()
    heads = H.find(np.asarray(img))
    if heads and FACE_FIX:
        mask = H.fill(mask, heads)
    print(f'  顔：{len(heads)} 人' + ('（顔の範囲の欠けを埋めました）' if heads and FACE_FIX else ''))
    meters = None
    if DEPTH_AI == 'pro2':
        d, meters = _depthmap_pro2(img, _f35(src_path))
    else:
        d = _depthmap(img)
    d16 = (d * 65535).round().astype(np.uint16)
    right = np.dstack([(d16 >> 8).astype(np.uint8), (d16 & 255).astype(np.uint8), mask])
    out = Image.new('RGB', (w * 2, h))
    out.paste(img, (0, 0))
    out.paste(Image.fromarray(right, 'RGB'), (w, 0))
    info = PngImagePlugin.PngInfo()
    info.add_text('Software', 'pop-photo-room')
    info.add_text('pop-cut-ai', 'birefnet-v2' if CUT_AI == 'v2' else 'birefnet-hr')
    info.add_text('pop-depth-ai', 'depth-pro-2' if DEPTH_AI == 'pro2' else 'depth-anything-v2')
    # 顔の範囲（写真の幅・高さに対する割合）。アプリは、ここだけふくらみを弱めて奥行きAIの形を出す
    info.add_text('pop-heads', json.dumps([{'cx': round(cx / w, 5), 'cy': round(cy / h, 5), 'rx': round(rx / w, 5),
                                            'ry': round(ry / h, 5)} for cx, cy, rx, ry in heads]))
    if up:                                             # AIで大きくした写真の印（元の大きさ→大きくしたあと）
        info.add_text('pop-upscale', json.dumps({'ai': 'realesrgan-x4plus', 'size': up, 'mix': UPSCALE_MIX}))
    if meters:                                         # 本当の距離の目安（あとでアプリが実物どおりの厚みにするのに使う）
        info.add_text('pop-depth-meters', json.dumps(meters))
    out.save(out_path, pnginfo=info, compress_level=6)


def start(upload=False, depth=None, size=None, face=None, cut=None, upscale=None, below=None, to=None, mix=None):
    """upscale：True なら、長い辺が below より小さい写真を、AIで長い辺 to まで大きくしてから作る
    mix：アップスケールのAIの強さ（0〜1。1＝AIそのまま）
    depth：'pro2'（Depth Pro 2）か 'v2'（Depth-Anything-V2-Large）。size：Depth Pro 2 の大きさ 's'・'b'・'l'・'h'
    face：True なら顔の範囲は切り抜きで消さない
    cut：切り抜きAI。'v2'（BiRefNet-V2・おすすめ）か 'hr'（BiRefNet_HR・これまで）"""
    global DEPTH_AI, PRO2_SIZE, _pro2, FACE_FIX, CUT_AI, _cut, UPSCALE, UPSCALE_BELOW, UPSCALE_TO, UPSCALE_MIX
    if upscale is not None:
        UPSCALE = bool(upscale)
    if below:
        UPSCALE_BELOW = int(below)
    if to:
        UPSCALE_TO = int(to)
    if mix is not None:
        UPSCALE_MIX = float(mix)
    if cut and cut != CUT_AI:
        CUT_AI, _cut = cut, None
    if face is not None:
        FACE_FIX = bool(face)
    if depth:
        DEPTH_AI = depth
    if size and size != PRO2_SIZE:
        PRO2_SIZE, _pro2 = size, None
    if upload:
        in_dir, out_dir = '/content/pop_in', '/content/pop_out'
        os.makedirs(in_dir, exist_ok=True); os.makedirs(out_dir, exist_ok=True)
        from google.colab import files
        print('写真を選んでください（何枚でもOK）')
        for name, data in files.upload().items():
            with open(os.path.join(in_dir, os.path.basename(name)), 'wb') as f:
                f.write(data)
            p = os.path.join('/content', name)
            if os.path.exists(p):
                os.remove(p)
    else:
        if not os.path.isdir('/content/drive/MyDrive'):
            from google.colab import drive
            drive.mount('/content/drive')
        base = '/content/drive/MyDrive/kirinuki'
        in_dir, out_dir = f'{base}/input_images', f'{base}/output_pop'
        os.makedirs(in_dir, exist_ok=True); os.makedirs(out_dir, exist_ok=True)

    if DEPTH_AI == 'pro2':          # 部品の版の都合で、Depth Pro 2 を先に準備する
        _pro2_model()
    _models()
    _heads()
    if UPSCALE:
        _upscaler()
        print(f'アップスケール：オン（長い辺が {UPSCALE_BELOW} より小さい写真を、{min(UPSCALE_TO, LONG_SIDE)} まで大きくします）')
    names = sorted(f for f in os.listdir(in_dir) if f.lower().endswith(IMG_EXT))
    if not names:
        print('写真がありません')
        return
    done = []
    for i, n in enumerate(names, 1):
        tag = '_pro2' if DEPTH_AI == 'pro2' else ''
        out = os.path.join(out_dir, os.path.splitext(n)[0] + tag + '_pop.png')
        if SKIP_DONE and os.path.exists(out):
            print(f'[{i}/{len(names)}] {n}：できているので飛ばします'); done.append(out); continue
        try:
            print(f'[{i}/{len(names)}] {n}：処理中…')
            make_pop(os.path.join(in_dir, n), out)
            done.append(out)
        except Exception as e:
            print(f'  失敗しました：{e}')
    print(f'完了：{len(done)} 枚')
    if upload and done:
        z = '/content/pop_out.zip'
        with zipfile.ZipFile(z, 'w') as zf:
            for p in done:
                zf.write(p, os.path.basename(p))
        from google.colab import files
        files.download(z)
        print('zipのダウンロードを始めました（始まらなければ、左のフォルダの pop_out.zip を右クリックでダウンロード）')
