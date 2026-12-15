# ai_video_tool.py — 写真1枚から、AIで数秒の動画を作って、全部のコマで立体になるループ動画にする（Colab・RunPod用）
#   AIは3つから選べる
#     h3    ：MiniMax H3（2026年・おすすめ）。公開されている動画AIでいちばん評価が高い。音つき・5〜15秒・短い辺768。
#             RunPod の A100 80GB（RAM 150GB以上・Container Disk 200GB）が必要
#     small ：Wan 2.2 TI2V-5B（これまで）。L4で動く
#     large ：Wan 2.2 I2V-A14B（これまで）
#
# 使い方は colab/ai_video_colab.ipynb を開いて上から実行するだけ。
# ・写真はその場でアップロード（Googleドライブにはさわらない）
# ・動きは「ほほえみとまばたき」などから選ぶか、自由に書く（日本語でもOK。英語の方が指示通りになりやすい）
# ・「ループにする」なら、最初と最後のコマを元の写真にして、つなぎ目が分からないようにする
# ・できるもの：〜_ai.mp4（AIが作った動画そのまま）と 〜_ai_3d.mp4（上に映像、下に切り抜き・奥行き・ふくらみ。
#   アプリの「動画」で読み込むと、全部のコマで立体になる）
# ・前に作った 〜_ai.mp4 を立体にし直すときは：depth3d.to_3d('/content/ai_out/〜_ai.mp4')
import os, gc, base64, subprocess, time
import numpy as np
import ipywidgets as W
from IPython.display import display, HTML
from PIL import Image, ImageOps

IN_DIR, OUT_DIR = '/content/ai_in', '/content/ai_out'
IMG_EXT = ('.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp')

MODELS = {
    'h3':    dict(name='H3（いちばん高品質・おすすめ。音つき。RunPod A100 80GB が必要）', repo='MiniMaxAI/MiniMax-H3',
                  short=768, fps=24),
    'small': dict(name='Wan 2.2 小さめ（これまで・TI2V-5B・L4で1本20〜25分くらい）', repo='Wan-AI/Wan2.2-TI2V-5B-Diffusers',
                  area=704 * 1280, frames=121, fps=24, steps=40, cfg=5.0),
    'large': dict(name='Wan 2.2 大きめ（これまで・I2V-A14B・1本30分以上。GPUはA100）', repo='Wan-AI/Wan2.2-I2V-A14B-Diffusers',
                  area=480 * 832, frames=81, fps=16, steps=40, cfg=3.5),
}
PRESETS = [
    ('ほほえみとまばたき', 'The person smiles gently and blinks once. Subtle, natural movement. The head stays almost still. Static camera.'),
    ('うなずく', 'The person nods slightly and smiles warmly. Subtle, natural movement. Static camera.'),
    ('手を振る', 'The person smiles and waves one hand at the camera. Natural movement. Static camera.'),
    ('楽しそうに笑う', 'The person laughs happily, shoulders moving slightly. Natural movement. Static camera.'),
    ('少し首をかしげる', 'The person tilts the head slightly to one side and smiles. Subtle movement. Static camera.'),
]
NEG = ('blurry, low quality, distorted face, changing face, deformed hands, extra fingers, morphing, '
       'flickering, camera movement, zoom, text, watermark')

try:
    from pillow_heif import register_heif_opener
    register_heif_opener()
except Exception:
    pass

# H3 で作る長さ（秒）→ コマ数（H3は「17の倍数＋5」コマ・24コマ/秒・5〜15秒）
H3_LENGTHS = {5: 124, 10: 243, 14: 345}
H3_CACHE = '/root/h3cache'   # H3のダウンロード（約130GB）は、Global volume（無料100GB）に入らないのでPodの中に置く

_pipe = None
_key = None


def _machine():
    """(GPUのメモリGB, RAMのGB, H3置き場の空きGB)"""
    import torch
    gb = torch.cuda.get_device_properties(0).total_memory / 2**30 if torch.cuda.is_available() else 0
    ram = os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES') / 2**30
    os.makedirs(H3_CACHE, exist_ok=True)
    import shutil
    free = shutil.disk_usage(H3_CACHE).free / 2**30
    return gb, ram, free


def _check_h3():
    gb, ram, free = _machine()
    import glob
    have = sum(os.path.getsize(p) for p in glob.glob(f'{H3_CACHE}/**', recursive=True) if os.path.isfile(p)) / 2**30
    bad = []
    if gb < 75:
        bad.append(f'GPUのメモリが {gb:.0f}GB です（80GBが必要。RunPodで A100 80GB を選ぶ）')
    if ram < 110:
        bad.append(f'RAMが {ram:.0f}GB です（150GB以上が安心。ColabのA100はRAMが足りないので RunPod で使う）')
    if free + have < 140:
        bad.append(f'ディスクの空きが {free:.0f}GB です（Podの「Edit Template」で Container Disk を 200GB にする）')
    if bad:
        raise RuntimeError('H3は、この環境では動かせません：' + '／'.join(bad) + '。Wan 2.2 を選べば今のままでも作れます')


def _load(key, log):
    """AIを読み込む（同じものなら使い回す）"""
    global _pipe, _key
    if _key == key and _pipe is not None:
        return _pipe
    import torch
    if _pipe is not None:
        _pipe = None
        gc.collect()
        torch.cuda.empty_cache()
    m = MODELS[key]
    if key == 'h3':
        _check_h3()
        os.environ['HF_HUB_CACHE'] = H3_CACHE
        os.environ['HF_XET_HIGH_PERFORMANCE'] = '1'
        try:
            import huggingface_hub.constants as C
            C.HF_HUB_CACHE = H3_CACHE
        except Exception:
            pass
        from diffusers import ComponentsManager, ModularPipeline
        log('AI「H3」を準備中…（初回はダウンロードに10〜20分。約130GB）')
        # 動画を作る部品と文章を読む部品は、それぞれ約62GBで、80GBのGPUに一度に載らない。使う瞬間だけGPUに載せる
        manager = ComponentsManager()
        manager.enable_auto_cpu_offload(device='cuda', memory_reserve_margin='12GB')
        p = ModularPipeline.from_pretrained(m['repo'], components_manager=manager)
        p.load_components(workflow='fl2va', dtype=torch.bfloat16)
        _pipe, _key = p, key
        return p
    from diffusers import WanImageToVideoPipeline, AutoencoderKLWan
    log(f'AI「{m["name"]}」を準備中…（初回はダウンロードに10分以上かかることがあります）')
    vae = AutoencoderKLWan.from_pretrained(m['repo'], subfolder='vae', torch_dtype=torch.float32)
    p = WanImageToVideoPipeline.from_pretrained(m['repo'], vae=vae, torch_dtype=torch.bfloat16)
    p.enable_model_cpu_offload()        # GPUのメモリが足りるように、使う部分だけGPUに載せる
    try:
        p.vae.enable_tiling()           # 最後に動画へ戻すところも、少しずつ処理してメモリを節約
    except Exception:
        pass
    _pipe, _key = p, key
    return p


def _size(img, pipe, area):
    """写真の縦横比を保ったまま、AIが扱える大きさにそろえる"""
    mod = pipe.vae_scale_factor_spatial * pipe.transformer.config.patch_size[1]
    ar = img.height / img.width
    h = max(mod, int(round(np.sqrt(area * ar))) // mod * mod)
    w = max(mod, int(round(np.sqrt(area / ar))) // mod * mod)
    return w, h


def _h3_size(img, short=768):
    """写真の縦横比のまま、短い辺を768にする（32の倍数。長い辺は1344まで）"""
    r = img.width / img.height
    if r >= 1:
        h = short
        w = min(1344, int(round(h * r / 32)) * 32)
    else:
        w = short
        h = min(1344, int(round(w / r / 32)) * 32)
    return w, h


def _add_audio(mp4, audio, rate):
    """H3が作った音を、動画に入れる"""
    import scipy.io.wavfile as wav
    a = audio.float().cpu().numpy() if hasattr(audio, 'cpu') else np.asarray(audio, np.float32)
    a = np.squeeze(a)
    if a.ndim == 2 and a.shape[0] in (1, 2):
        a = a.T
    wavp = mp4[:-4] + '.wav'
    wav.write(wavp, int(rate), (np.clip(a, -1, 1) * 32767).astype(np.int16))
    tmp = mp4[:-4] + '_a.mp4'
    r = subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', mp4, '-i', wavp, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
                        '-shortest', '-movflags', '+faststart', tmp])
    if r.returncode == 0:
        os.replace(tmp, mp4)
    os.remove(wavp)


def _gen_h3(pipe, img, prompt, loop, seconds, log, t0):
    """H3で動画（と音）を作る。ループなら最初と最後を同じ写真にする"""
    import torch
    w, h = _h3_size(img)
    img = img.resize((w, h), Image.LANCZOS)
    n = H3_LENGTHS.get(seconds, 124)
    log(f'動画を作っています…（{w}×{h}・約{n / 24:.0f}秒・音つき。A100で10〜20分くらい）')
    kw = dict(prompt=prompt, image=img, num_frames=n, height=h, width=w,
              generator=torch.Generator().manual_seed(0), output=['videos', 'audio', 'sampling_rate'], output_type='np')
    if loop:
        kw['last_image'] = img
    r = pipe(**kw)
    v = r['videos'][0]
    frames = np.asarray(v) if not isinstance(v, list) else np.stack([np.asarray(f) for f in v])
    if frames.dtype != np.uint8:
        frames = (np.clip(frames.astype(np.float32), 0, 1) * 255).round().astype(np.uint8)
    return frames, r['audio'][0], r['sampling_rate']


def _write_mp4(frames, path, fps):
    h, w = frames.shape[1:3]
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}',
                          '-framerate', str(fps), '-i', 'pipe:0', '-c:v', 'libx264', '-crf', '16',
                          '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path], stdin=subprocess.PIPE)
    p.stdin.write(np.ascontiguousarray(frames).tobytes())
    p.stdin.close()
    p.wait()


def generate(path, key, prompt, loop, log, box, seconds=5):
    m = MODELS[key]
    t0 = time.time()
    img = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
    pipe = _load(key, log)
    stem = os.path.splitext(os.path.basename(path))[0]
    if key == 'h3':
        frames, audio, rate = _gen_h3(pipe, img, prompt, loop, seconds, log, t0)
        mp4 = os.path.join(OUT_DIR, f'{stem}_h3_ai.mp4')
        _write_mp4(frames, mp4, m['fps'])
        try:
            _add_audio(mp4, audio, rate)
        except Exception as e:
            log(f'音を入れられませんでした（動画はできています）：{e}')
        log(f'AIの動画ができました：{mp4}（{(time.time() - t0) / 60:.0f}分）')
        return _finish(frames, mp4, f'{stem}_h3', m['fps'], loop, log, box, t0)
    w, h = _size(img, pipe, m['area'])
    img = img.resize((w, h), Image.LANCZOS)

    # 10ステップごとに進み具合を出す
    def on_step(p, i, t, kwargs):
        if (i + 1) % 10 == 0 or i == 0:
            log(f'  {i + 1} / {m["steps"]} ステップ（{(time.time() - t0) / 60:.0f}分経過）')
        return kwargs

    kw = dict(image=img, prompt=prompt, negative_prompt=NEG, height=h, width=w, num_frames=m['frames'],
              num_inference_steps=m['steps'], guidance_scale=m['cfg'], output_type='np',
              callback_on_step_end=on_step)
    log(f'動画を作っています…（{w}×{h}・{m["frames"] / m["fps"]:.0f}秒。{m["steps"]}ステップ）')
    if loop:
        try:
            frames = pipe(last_image=img, **kw).frames[0]
        except Exception as e:
            log(f'最初と最後を同じ写真にする指定は使えなかったので、普通に作ってからつなぎ目をならします（{e}）')
            frames = pipe(**kw).frames[0]
    else:
        frames = pipe(**kw).frames[0]
    frames = (np.clip(np.asarray(frames), 0, 1) * 255).round().astype(np.uint8)

    mp4 = os.path.join(OUT_DIR, f'{stem}_ai.mp4')
    _write_mp4(frames, mp4, m['fps'])
    log(f'AIの動画ができました：{mp4}（{(time.time() - t0) / 60:.0f}分）')
    return _finish(frames, mp4, stem, m['fps'], loop, log, box, t0)


def _finish(frames, mp4, stem, fps, loop, log, box, t0):
    """切り抜き・奥行きをつけて、立体になる 〜_ai_3d.mp4 にして、ダウンロードする"""
    import loop_tool as lt
    import depth3d
    log('人物を切り抜いています…')
    a = lt.matte(frames)
    if loop:
        frames, a = lt.loop_blend(frames, a)
    out = os.path.join(OUT_DIR, f'{stem}_ai_3d.mp4')
    depth3d.encode_3d(frames, a, out, fps, log, loop)
    log(f'完了しました：{out}（合計 {(time.time() - t0) / 60:.0f}分）')

    try:
        from google.colab import files
        with box:
            files.download(out)
            files.download(mp4)
        log('ダウンロードを始めました（始まらなければ、左のフォルダの ai_out から右クリックでダウンロード）')
    except Exception as e:
        log(f'自動ダウンロードできませんでした：左のフォルダの ai_out から右クリックでダウンロードしてください（{e}）')
    b64 = base64.b64encode(open(mp4, 'rb').read()).decode()
    with box:
        display(HTML(
            f'<video src="data:video/mp4;base64,{b64}" autoplay loop muted playsinline '
            'style="max-width:480px;max-height:480px;display:block"></video>'))


def start():
    os.makedirs(IN_DIR, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)
    from google.colab import files
    try:
        from google.colab import output
        output.enable_custom_widget_manager()
    except Exception:
        pass
    # 人物の切り抜きAIを、先に「信用する」と登録しておく（ボタンから動かすと確認に答えられず止まるため）
    try:
        import torch
        torch.hub.load('PeterL1n/RobustVideoMatting', 'resnet50', trust_repo=True)
    except Exception as e:
        print(f'切り抜きAIの準備で問題がありました（あとでもう一度試します）：{e}')
    print('写真を選んでください（何枚でもOK。前にアップロードした分も残っています）')
    for name, data in files.upload().items():
        with open(os.path.join(IN_DIR, os.path.basename(name)), 'wb') as f:
            f.write(data)
        p = os.path.join('/content', name)
        if os.path.exists(p):
            os.remove(p)
    names = sorted(f for f in os.listdir(IN_DIR) if f.lower().endswith(IMG_EXT))
    if not names:
        print('写真がありません。もう一度実行して選んでください')
        return

    photo = W.Dropdown(options=names, description='写真', layout=W.Layout(width='520px'))
    preview = W.Image(format='jpeg', layout=W.Layout(width='240px'))
    preset = W.Dropdown(options=[(n, p) for n, p in PRESETS] + [('自由に書く', '')],
                        description='動き', layout=W.Layout(width='520px'))
    text = W.Textarea(placeholder='自由に書く場合：例）ほほえんで、一回まばたきする（英語の方が指示通りになりやすい）',
                      layout=W.Layout(width='520px', height='70px'))
    model = W.Dropdown(options=[(v['name'], k) for k, v in MODELS.items()], description='AI',
                       layout=W.Layout(width='520px'))
    try:                                     # 80GBのGPUとRAMが足りれば、はじめから H3（おすすめ）を選んでおく
        gb, ram, _ = _machine()
        model.value = 'h3' if gb >= 75 and ram >= 110 else 'small'
    except Exception:
        model.value = 'small'
    length = W.Dropdown(options=[('5秒', 5), ('10秒', 10), ('14秒', 14)], value=5,
                        description='長さ（H3）', layout=W.Layout(width='260px'))
    loop = W.Checkbox(value=True, description='ループにする（最初と最後を元の写真にする）', indent=False)
    go = W.Button(description='動画を作る', button_style='success', layout=W.Layout(width='200px'))
    box = W.Output()

    def log(msg):
        with box:
            print(msg)

    def on_photo(_=None):
        img = ImageOps.exif_transpose(Image.open(os.path.join(IN_DIR, photo.value))).convert('RGB')
        img.thumbnail((480, 480))
        import io
        b = io.BytesIO()
        img.save(b, 'JPEG', quality=85)
        preview.value = b.getvalue()
    photo.observe(on_photo, 'value')
    on_photo()

    def run(_):
        prompt = text.value.strip() or preset.value or PRESETS[0][1]
        try:
            generate(os.path.join(IN_DIR, photo.value), model.value, prompt, loop.value, log, box, length.value)
        except Exception as e:
            log(f'失敗しました：{e}')
    go.on_click(run)
    display(W.VBox([photo, preview, preset, text, model, length, loop, go, box]))
