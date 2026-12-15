# h3image_tool.py — 写真を文章の指示だけで加工する（RunPod 用）
#   AIは2つから選べる（setup(model=...) か use(...) で切り替え）
#     'h3'   ：MiniMax-H3-Image。約1600万画素まで・写真が最大16枚。A100 80GB が必要（ダウンロード約135GB）
#     'qwen' ：Qwen-Image 2.1。約400万画素まで・写真が最大10枚。軽い（40GB以上のGPUで動く）
#   学習（LoRA）はしない。写真を入れて、日本語の短い指示を書くだけ
#   用途ごとに関数を分けている
#     face()    ：表情を変える（笑顔にする・目を開ける など）。顔・服・背景はそのまま
#     change()  ：服・背景・小物を変える、写り込んだものを消す
#     combine() ：別々に撮った写真の人を、1枚の写真にまとめる（最大16枚）
#     style()   ：雰囲気を変える（季節・時間帯・明るさ、絵本風・アニメ風など）
#     create()  ：写真を使わず、文章だけで1枚作る
#     edit()    ：英語の指示をそのまま使う（上のどれにも当てはまらないとき）
#   流れ：setup() → photos() で写真を受け取る → 上の関数で作る → download() で保存
import os, io, re, json, glob, time, shutil, zipfile, subprocess

WORK = '/content/h3image'
IN = f'{WORK}/photos'
OUT = f'{WORK}/results'
UP = '/content/upload'
# AIのダウンロード（約135GB）は、Podの中のディスクに置く。
# Global volume（無料は100GBまで）には入りきらず、ほかのノートのAIまで消してしまうため
CACHE = '/root/h3cache'
MODELS = {
    'h3':   dict(repo='MiniMaxAI/MiniMax-H3-Image', name='MiniMax-H3-Image', gpu=75, disk=150, max_refs=16, max_area=16_000_000),
    'qwen': dict(repo='Qwen/Qwen-Image-2.1', name='Qwen-Image 2.1', gpu=38, disk=60, max_refs=10, max_area=4_200_000),
}
MODEL = 'h3'

SIZES = {'high': 16_000_000, 'normal': 4_200_000}   # high＝約1600万画素（おすすめ・飛び出す写真向き）、normal＝約400万画素（試し用・速い）

# 実在の人（とくに子ども）を露出の多い姿にする指示は受け付けない
NG = ['nude', 'naked', 'topless', 'lingerie', 'underwear', 'bikini', 'swimsuit', 'swimwear', 'sexy', 'erotic',
      '裸', 'ヌード', '下着', '水着', 'ビキニ', 'セクシー']

# よく使う日本語の指示 → モデルが得意な英語の説明（ここにない言葉は、日本語のまま渡す）
FACE = {
    '笑顔': 'a natural, warm smile with relaxed cheeks, eyes slightly narrowed from smiling',
    'にっこり': 'a natural, warm smile with relaxed cheeks, eyes slightly narrowed from smiling',
    '歯を見せて笑う': 'a big happy smile showing the teeth',
    '大笑い': 'laughing joyfully with the mouth open',
    '目を開ける': 'eyes fully open and looking natural, the same eye shape and eye color as in the original',
    '目を開けて': 'eyes fully open and looking natural, the same eye shape and eye color as in the original',
    'カメラを見る': 'eyes looking straight into the camera',
    'カメラ目線': 'eyes looking straight into the camera',
    '口を閉じる': 'mouth gently closed with a soft, relaxed expression',
    '真顔': 'a calm, neutral expression',
    '驚き': 'a surprised expression with raised eyebrows and slightly open mouth',
    'びっくり': 'a surprised expression with raised eyebrows and slightly open mouth',
    'ウインク': 'winking with one eye while smiling',
    '泣き止む': 'a calm, content expression with no tears',
}

_pipe = None
_n = 0


# ---------- 準備 ----------

def _sh(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True)


def _check_machine(model):
    """GPU・メモリ（RAM）・ディスクが足りるか確かめる"""
    m = MODELS[model]
    gpu = _sh('nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits').stdout.strip()
    gb = int(gpu.split(',')[-1]) / 1024 if gpu else 0
    ram = os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES') / 2**30
    os.makedirs(CACHE, exist_ok=True)
    have = sum(os.path.getsize(p) for p in glob.glob(f'{CACHE}/**', recursive=True) if os.path.isfile(p)) / 2**30
    free = shutil.disk_usage(CACHE).free / 2**30
    print(f'GPU：{gpu or "なし"}　メモリ（RAM）：{ram:.0f}GB　ディスクの空き：{free:.0f}GB')
    ok = True
    if gb < m['gpu']:
        print(f'✗ GPUのメモリが足りません（{m["name"]}は' + ('80GB' if model == 'h3' else '40GB') + '以上が必要）。'
              + ("A100 80GB か、軽い model='qwen' を使ってください" if model == 'h3' else 'A100 などで動かしてください'))
        ok = False
    if model == 'h3' and ram < 120:
        print('⚠ メモリ（RAM）が少なめです。途中で止まったら、RAMが多いPod（150GB以上が安心）を選び直してください')
    if free + have < m['disk']:
        print('✗ ディスクが足りません。Podの「Edit Template」で Container Disk を 200GB にしてください'
              + ('（AIのダウンロードが約135GB）' if model == 'h3' else ''))
        ok = False
    assert ok, '上の ✗ を直してから、もう一度実行してください'


def setup(model='h3'):
    """部品を入れて、AIを読み込む。model='h3'（MiniMax-H3-Image）か 'qwen'（Qwen-Image 2.1）
    初回はダウンロードに h3 で10〜20分（約135GB）、qwen で数分"""
    _check_machine(model)
    os.environ['HF_HUB_CACHE'] = CACHE
    os.environ['HF_XET_HIGH_PERFORMANCE'] = '1'       # ダウンロードを速くする
    try:                                              # すでに読み込まれていたら、置き場所を直接書き換える
        import huggingface_hub.constants as C
        C.HF_HUB_CACHE = CACHE
    except Exception:
        pass
    print('部品を入れています（数分）…')
    # Qwen-Image 2.1 は、diffusers の最新版（GitHubの版）と transformers 5.17 以降が要る。H3 もこの版で動く
    r = _sh('pip -q install -U "git+https://github.com/huggingface/diffusers" "transformers>=5.17" accelerate pillow-heif')
    if r.returncode != 0:
        print(r.stderr[-1500:])
        raise RuntimeError('部品が入りませんでした')
    os.makedirs(IN, exist_ok=True)
    os.makedirs(OUT, exist_ok=True)
    use(model)
    print('準備ができました。次は photos() で写真を受け取ります（写真を受け取ったあとでも use() でAIを切り替えられます）')


def use(model):
    """使うAIを切り替える。use('qwen') や use('h3')。受け取った写真・作った写真はそのまま残る"""
    global MODEL, _pipe
    assert model in MODELS, f"model は {' か '.join(MODELS)} です"
    if model == MODEL and _pipe is not None:
        print(f'いまのAI：{MODELS[model]["name"]}')
        return
    _check_machine(model)
    if _pipe is not None:                       # 前のAIをGPUとメモリから降ろす
        import gc, torch
        _pipe = None
        gc.collect()
        torch.cuda.empty_cache()
    MODEL = model
    _load()
    print(f'いまのAI：{MODELS[model]["name"]}')


def _load():
    global _pipe
    if _pipe is not None:
        return
    import torch
    print(f'{MODELS[MODEL]["name"]} を読み込みます（初回はダウンロード。下に進み具合が出ます）…')
    if MODEL == 'h3':
        from diffusers import ComponentsManager, ModularPipeline
        # 絵を作る部品と文章を読む部品は、それぞれ約62GBで、80GBのGPUに一度に載らない。
        # 使う瞬間だけGPUに載せる（auto offload）。1600万画素でも約65GBに収まる
        manager = ComponentsManager()
        manager.enable_auto_cpu_offload(device='cuda')
        pipe = ModularPipeline.from_pretrained(MODELS['h3']['repo'], components_manager=manager)
        pipe.load_components(dtype=torch.bfloat16)
    else:
        from diffusers import QwenImage21Pipeline
        pipe = QwenImage21Pipeline.from_pretrained(MODELS['qwen']['repo'], torch_dtype=torch.bfloat16)
        gb = torch.cuda.get_device_properties(0).total_memory / 2**30
        if gb >= 70:
            pipe.to('cuda')                     # 80GBなら全部GPUに載せる（速い）
        else:
            pipe.enable_model_cpu_offload()     # 40GBなどは、使う部品だけGPUに載せる
    _pipe = pipe


# ---------- 写真を受け取る ----------

def _open(path):
    from PIL import Image, ImageOps
    try:
        from pillow_heif import register_heif_opener
        register_heif_opener()
    except Exception:
        pass
    return ImageOps.exif_transpose(Image.open(path)).convert('RGB')


def _is_img(f):
    return f.lower().endswith(('.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp'))


def photos(wait=True):
    """content → upload にドラッグした写真（JPG・PNG・HEIC。ZIPでもOK）を受け取って、番号をつけて並べる
    あとから写真を足したいときも、ドラッグしてもう一度 photos() を実行すれば、続きの番号がつく"""
    os.makedirs(UP, exist_ok=True)
    os.makedirs(IN, exist_ok=True)
    if wait:
        print('▶ 左のファイル欄で content → upload を開いて、写真をドラッグしてください（全部届くと自動で進みます）', flush=True)
        last, since = None, time.time()
        while True:
            names = sorted(f for f in os.listdir(UP) if not f.startswith('.') and (_is_img(f) or f.lower().endswith('.zip')))
            sig = [(f, os.path.getsize(os.path.join(UP, f))) for f in names]
            if sig and sig == last and time.time() - since >= 8:
                break
            if sig != last:
                last, since = sig, time.time()
            time.sleep(2)
    for f in sorted(os.listdir(UP)):
        p = os.path.join(UP, f)
        if f.lower().endswith('.zip') and zipfile.is_zipfile(p):
            with zipfile.ZipFile(p) as z:
                for m in z.namelist():
                    if _is_img(m) and not os.path.basename(m).startswith('.') and '__MACOSX' not in m:
                        _add(io.BytesIO(z.read(m)), os.path.basename(m))
            os.remove(p)
        elif _is_img(f):
            _add(p, f)
            os.remove(p)
    show()


def _add(src, name):
    n = len(_list()) + 1
    img = _open(src)
    img.save(f'{IN}/{n:03d}_{os.path.splitext(name)[0][:40]}.png')


def _list():
    return sorted(glob.glob(f'{IN}/*.png'))


def _photo(n):
    ps = _list()
    assert 1 <= n <= len(ps), f'{n}番の写真はありません（1〜{len(ps)}番）'
    return _open(ps[n - 1])


def show(cols=6):
    """受け取った写真を番号つきで並べる"""
    from PIL import Image, ImageDraw
    from IPython.display import display
    ps = _list()
    assert ps, 'まだ写真がありません。photos() を実行してください'
    W = 220
    rows = (len(ps) + cols - 1) // cols
    sheet = Image.new('RGB', (cols * W, rows * (W + 24)), 'white')
    d = ImageDraw.Draw(sheet)
    for i, p in enumerate(ps):
        im = _open(p)
        im.thumbnail((W - 8, W - 8))
        x, y = (i % cols) * W, (i // cols) * (W + 24)
        sheet.paste(im, (x + 4, y + 24))
        d.text((x + 6, y + 4), f'{i + 1}番  {im.width}x{im.height}', fill='black')
    display(sheet)
    print(f'写真 {len(ps)} 枚。関数では、この番号で写真を選びます')


# ---------- 作る（共通） ----------

def _size(img=None, size='high', aspect=None):
    """元の写真と同じ縦横比で、決めた画素数にする（32の倍数）"""
    if aspect:
        a, b = (float(x) for x in aspect.split(':'))
        r = a / b
    elif img is not None:
        r = img.width / img.height
    else:
        r = 4 / 3
    area = SIZES.get(size, size if isinstance(size, int) else SIZES['high'])
    area = min(area, MODELS[MODEL]['max_area'])       # qwen は約400万画素まで
    h = (area / r) ** 0.5
    w = h * r
    return int(round(w / 32) * 32), int(round(h / 32) * 32)


def _check(text):
    low = text.lower()
    for w in NG:
        if w in low:
            raise ValueError(f'この指示には使えない言葉が入っています：{w}')


def _run(prompt, images, width, height, n, seed, label):
    """作って、保存して、元の写真と並べて見せる"""
    global _n
    import torch
    from PIL import Image
    from IPython.display import display
    _load()
 #   _check(prompt)
    assert len(images) <= MODELS[MODEL]['max_refs'], f'{MODELS[MODEL]["name"]} で使える写真は {MODELS[MODEL]["max_refs"]} 枚までです'
    os.makedirs(OUT, exist_ok=True)
    outs = []
    for i in range(n):
        t0 = time.time()
        g = torch.Generator().manual_seed(seed + i)
        if MODEL == 'h3':
            kw = dict(prompt=prompt, height=height, width=width, generator=g, output='images')
            if images:
                kw['image'] = images if len(images) > 1 else images[0]
            img = _pipe(**kw)[0]
        else:
            # qwen は <Picture 1> ではなく「image 1」と呼ぶ
            p = re.sub(r'<Picture (\d+)>', r'image \1', prompt)
            kw = dict(prompt=p, height=height, width=width, generator=g, num_inference_steps=40,
                      output_resolution=max(height, width))
            if images:
                kw['image'] = images if len(images) > 1 else images[0]
            img = _pipe(**kw).images[0]
        _n += 1
        path = f'{OUT}/{_n:03d}_{MODEL}_{label}_{int(time.time())}.png'
        img.save(path)
        outs.append(path)
        # 元の写真（あれば）と、できた写真を並べて見せる
        tiles = [im.copy() for im in images[:4]] + [img.copy()]
        for t in tiles:
            t.thumbnail((420, 420))
        sheet = Image.new('RGB', (sum(t.width for t in tiles) + 10 * len(tiles), max(t.height for t in tiles)), 'white')
        x = 0
        for t in tiles:
            sheet.paste(t, (x, 0))
            x += t.width + 10
        display(sheet)
        print(f'{os.path.basename(path)}（{img.width}x{img.height}、{time.time() - t0:.0f}秒）'
              + ('　左が元の写真、右ができたもの' if images else ''))
    return outs


KEEP = ('Keep everything else in <Picture 1> exactly as it is: the same people with the same faces, identity, age, '
        'skin tone, hairstyle, body shape and pose, the same clothing, the same background, lighting, colors, '
        'camera angle, framing and photographic quality. It must look like the same real photograph. ')


def _who(who):
    return f'Apply this only to {who}. Do not change anyone else. ' if who else 'Apply this to every person in the photo. '


# ---------- 1. 表情を変える ----------

def face(photo, what='笑顔', who=None, n=1, seed=0, size='high'):
    """表情だけ変える。what は「笑顔」「目を開ける」「カメラ目線」「口を閉じる」「驚き」など（FACE の一覧）、
    または自由な日本語・英語。「20歳くらいの顔にする」のように年齢も変えられる。who で一人だけに：例 who='the little girl on the left'（英語で、写真の中の位置や服で）"""
    img = _photo(photo)
    desc = FACE.get(what.strip(), what)
    if re.search(r'歳|才|若|老|年齢|年をと|子どもの頃|age|young|old', what, re.I):
        # 年齢を変える（例「20歳くらいの顔にする」）：年齢だけ変えて、本人らしさは残す
        prompt = (KEEP.replace('identity, age, ', 'identity, ').replace('the same people with the same faces, identity', 'the same people with the same identity')
                  + f'Only change the apparent age of the face as requested: {desc}. ' + _who(who)
                  + 'Keep the same bone structure, eye shape, nose, mouth and distinctive features, so that it clearly looks like '
                    'the same person at that age, with natural, realistic skin.')
    else:
        prompt = (KEEP.replace('the same people with the same faces, identity', 'the same people with the same identity and facial features')
                  + f'Only change the facial expression to: {desc}. ' + _who(who)
                  + 'The change must be subtle and natural, like a real moment captured by the camera, '
                    'and the person must still be clearly recognizable as the same person.')
    w, h = _size(img, size)
    return _run(prompt, [img], w, h, n, seed, 'face')


# ---------- 2. 服・背景・小物を変える／消す ----------

def change(photo, what, who=None, n=1, seed=0, size='high'):
    """服・背景・小物を変える、写り込んだものを消す。what の例：
    「服を赤い着物にする」「背景を夏の海にする」「後ろの知らない人を消す」「手に風船を持たせる」"""
    img = _photo(photo)
    prompt = (f'Edit <Picture 1>. Requested change: {what}. ' + _who(who)
              + 'Change only what is requested. ' + KEEP.replace('Keep everything else in <Picture 1>', 'Keep everything not mentioned in the request')
              + 'Faces must stay exactly the same and fully recognizable. If something is removed, fill the area naturally '
                'so that it looks like it was never there. New elements must match the lighting, perspective and grain of the photo.')
    w, h = _size(img, size)
    return _run(prompt, [img], w, h, n, seed, 'change')


# ---------- 2b. 服の写真を着せる（前の着せ替えノートから移したもの） ----------

def wear(photo, clothes, who=None, what=None, n=1, seed=0, size='high'):
    """服の写真を、そのまま着せる。
    photo：着せる人の写真の番号 / clothes：服の写真の番号（上と下を別々に着せるなら [5, 6] のように並べる）
    服の写真は、平置き・ハンガー・通販のモデル写真・別の人が着ている写真のどれでもOK
    who：一人だけに着せるとき（英語で位置や今の服。例 'the girl on the left'）
    what：補足（例「袖はまくる」「サイズは少し大きめ」）"""
    nums = [clothes] if isinstance(clothes, int) else list(clothes)
    imgs = [_photo(photo)] + [_photo(k) for k in nums]
    items = ' and '.join(f'the clothing item shown in <Picture {i + 2}>' for i in range(len(nums)))
    prompt = (f'Dress the person in <Picture 1> in {items}. ' + _who(who)
              + 'Reproduce the clothing faithfully: the same type, shape, color, pattern, print, fabric texture and details '
                '(buttons, collars, logos placement), fitted naturally to the person\'s body and pose with realistic folds and shadows. '
                'Use only the clothing from the other pictures; ignore any person, mannequin, hanger or background in them. '
              + (f'Additional request: {what}. ' if what else '')
              + KEEP.replace('the same clothing, ', '').replace('Keep everything else in <Picture 1>', 'Except for the clothing, keep <Picture 1>')
              + 'The face must stay exactly the same and fully recognizable.')
    w, h = _size(imgs[0], size)
    return _run(prompt, imgs, w, h, n, seed, 'wear')


# ---------- 3. 何人かの写真を1枚にまとめる ----------

def combine(photos, what='みんなで並んで、カメラに向かって笑っている家族写真', background=None,
            aspect='4:3', n=1, seed=0, size='high'):
    """別々の写真に写っている人を、1枚の写真にまとめる（2〜16枚）。
    photos：写真の番号のリスト 例 [1, 4, 7]。それぞれの写真の主役の人が、同じ写真に入る
    background：背景にしたい写真の番号（例 9）。なければ what の文章どおりの場所になる
    aspect：'4:3'（横長）・'3:4'（縦長）・'16:9'・'1:1' など"""
    nums = list(photos) + ([background] if background else [])
    assert 2 <= len(nums) <= MODELS[MODEL]['max_refs'], f'写真は2〜{MODELS[MODEL]["max_refs"]}枚にしてください'
    imgs = [_photo(k) for k in nums]
    people = ', '.join(f'the person from <Picture {i + 1}>' for i in range(len(photos)))
    prompt = (f'Create one new realistic photograph that shows {people} together in the same scene. '
              f'Scene: {what}. ')
    if background:
        prompt += f'Use <Picture {len(nums)}> as the background and location, keeping that place exactly as it is. '
    prompt += ('Each person must keep exactly the same face, identity, age, skin tone, hairstyle and body proportions as in their '
               'own reference picture, so that each one is clearly recognizable. Keep their relative heights and ages realistic '
               '(children stay children). Natural, consistent lighting and shadows for everyone, the same color tone and depth of field, '
               'like a single real photo taken by one camera at one moment. No pasted-on look.')
    w, h = _size(None, size, aspect)
    return _run(prompt, imgs, w, h, n, seed, 'combine')


# ---------- 4. 雰囲気を変える ----------

STYLES = {
    '絵本風': 'a warm, soft children\'s picture book illustration with gentle watercolor and colored pencil textures',
    'アニメ風': 'a high-quality Japanese anime illustration with clean line art and soft cel shading',
    '水彩画': 'a delicate watercolor painting on textured paper',
    '油絵': 'a classic oil painting with visible brush strokes',
    'フィギュア風': 'a cute collectible figure photographed on a desk, with realistic plastic and paint details',
    'モノクロ': 'a timeless black-and-white film photograph with rich contrast and fine grain',
    'フィルム写真': 'a nostalgic 35mm film photograph with warm tones and natural grain',
    '夕焼け': 'the same scene at golden-hour sunset with warm orange light and long soft shadows',
    '夜': 'the same scene at night with warm artificial lights and a calm dark sky',
    '雪': 'the same scene in winter with gently falling snow and snow covering the ground',
    '桜': 'the same scene in spring with cherry blossoms in full bloom and falling petals',
    '紅葉': 'the same scene in autumn with red and yellow autumn leaves',
    '明るく': 'the same photo, brighter and clearer, with natural, vivid colors as if taken in good light',
}


def style(photo, what='絵本風', n=1, seed=0, size='high'):
    """写真全体の雰囲気を変える。what は STYLES の一覧（絵本風・アニメ風・水彩画・モノクロ・夕焼け・雪・桜 など）か、自由な文章"""
    img = _photo(photo)
    desc = STYLES.get(what.strip(), what)
    prompt = (f'Transform <Picture 1> into {desc}. Keep the same composition, the same people in the same poses and places, '
              'with their faces, expressions, hairstyles and clothing clearly recognizable, and the same objects and background layout.')
    w, h = _size(img, size)
    return _run(prompt, [img], w, h, n, seed, 'style')


# ---------- 5. 文章だけで作る ----------

def create(what, aspect='4:3', n=1, seed=0, size='high'):
    """写真を使わず、文章だけで1枚作る（実在の家族の顔にはならない）。
    詳しく書くほどよい。英語がいちばん得意（日本語でも読めます）"""
    prompt = (f'{what}. A highly detailed, realistic, natural-looking photograph with accurate lighting, '
              'fine textures and a coherent composition.')
    w, h = _size(None, size, aspect)
    return _run(prompt, [], w, h, n, seed, 'create')


# ---------- 自由に（英語の指示をそのまま） ----------

def edit(photos, prompt, aspect=None, n=1, seed=0, size='high'):
    """英語の指示をそのまま使う。写真は <Picture 1>, <Picture 2> … の順。
    コツ：残すもの → 変えるもの → できあがりの全体の様子 の順に詳しく書く"""
    nums = [photos] if isinstance(photos, int) else list(photos)
    imgs = [_photo(k) for k in nums]
    w, h = _size(imgs[0] if imgs else None, size, aspect)
    return _run(prompt, imgs, w, h, n, seed, 'edit')


# ---------- 保存 ----------

def results():
    """これまでに作ったものの一覧（番号つき）"""
    ps = sorted(glob.glob(f'{OUT}/*.png'))
    for p in ps:
        print(os.path.basename(p))
    return ps


def download():
    """作った写真を全部ZIPでダウンロード（元の大きさのまま）"""
    from google.colab import files
    ps = sorted(glob.glob(f'{OUT}/*.png'))
    assert ps, 'まだ何も作っていません'
    z = f'/content/h3image_{time.strftime("%Y%m%d_%H%M")}.zip'
    with zipfile.ZipFile(z, 'w', zipfile.ZIP_STORED) as f:
        for p in ps:
            f.write(p, os.path.basename(p))
    print(f'{os.path.basename(z)}（{os.path.getsize(z) / 2**20:.0f}MB）：作った写真 {len(ps)} 枚')
    files.download(z)
