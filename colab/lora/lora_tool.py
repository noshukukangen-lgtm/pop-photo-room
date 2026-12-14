# lora_tool.py — 写真からLoRAを学習して、その人らしい（または架空の）人物の新しい画像を作る（Colab用）
#   写真はその場でZIPをアップロード（Googleドライブにはつながない）。人分けはNAS側で済んでいる前提
#   使い方は2つ
#     mode='person'  ：特定の人。呼び名（例 'rin'）をつけて顔をしっかり覚えさせる
#     mode='concept' ：架空の人物。いろんな人の共通点（雰囲気）だけを覚えさせ、誰か一人に似すぎないようにする
#   流れ：prepare()で写真を選ぶ → caption()で説明文をつける → train()で学習 → generate()で試しに作る → download()で保存
#   2回目からは：load()で保存したZIPを読み込む → generate()（学習しない）
import os, io, re, json, glob, shutil, zipfile, subprocess, time, random

WORK = '/content/lora_work'
RAW = f'{WORK}/raw'
DATA = f'{WORK}/dataset'
OUT = f'{WORK}/output'
TOOLKIT = '/content/ai-toolkit'

BASES = {
    # 土台のAI。qwen＝アジア系の顔に強い（おすすめ）、flux＝写真の質感に強い（Hugging Faceで利用規約の同意が必要）
    #   qwen は大きいので、L4（24GB）に収まるよう3ビットに縮めて、縮めた分の誤差を直す部品（ARA）を足す（ai-toolkit の24GB向けの設定）
    #   文章を読む部品は8ビットに縮める。縮め方は ai-toolkit 自身の float8（qfloat8＝quanto は今のColabのPyTorchだと
    #   GPUへ移すときに「Couldn't swap QLinear.weight」で止まる）
    'qwen': dict(name='Qwen/Qwen-Image', arch='qwen_image',
                 model={'qtype': 'uint3|ostris/accuracy_recovery_adapters/qwen_image_torchao_uint3.safetensors',
                        'qtype_te': 'float8_e4m3fn'}),
    'flux': dict(name='black-forest-labs/FLUX.1-dev', arch='flux',
                 model={'qtype': 'float8_e4m3fn', 'qtype_te': 'float8_e4m3fn'}),   # 同じ理由で quanto を使わない
}

# 実在の人を露出の多い姿にする指示は、作るときに受け付けない（子どものときは必ず。大人も本人の了解がないときは使わない）
NG_ALWAYS = ['nude', 'naked', 'topless', 'lingerie', 'underwear', 'sexy', 'erotic', '裸', '下着', 'セクシー']
NG_CHILD = ['bikini', 'swimsuit', 'swimwear', '水着']

_state_file = f'{WORK}/state.json'


def _state(**kw):
    s = json.load(open(_state_file)) if os.path.exists(_state_file) else {}
    s.update(kw)
    os.makedirs(WORK, exist_ok=True)
    json.dump(s, open(_state_file, 'w'), ensure_ascii=False)
    return s


def _install_toolkit():
    """ai-toolkit の部品を入れる。部品リストは古い版を指定していることがあり、今のColab（Python 3.13）に
    入らないものがある（scipy==1.12.0 など）。版の指定をはずして入れ直し、それでも入らないものは名前を出して先に進む"""
    reqs = []
    for f in ('requirements_base.txt', 'requirements.txt'):
        p = os.path.join(TOOLKIT, f)
        if os.path.exists(p):
            reqs += [l.strip() for l in open(p) if l.strip() and not l.strip().startswith(('#', '-r'))]
    loose = {'scipy'}                                    # 版の指定をはずすもの（新しい版でも動く）
    reqs = [re.split(r'[=<>~!]', r)[0] if re.split(r'[=<>~!]', r)[0].strip().lower() in loose else r for r in reqs]
    lst = os.path.join(TOOLKIT, '_reqs_colab.txt')
    open(lst, 'w').write('\n'.join(reqs) + '\n')
    r = subprocess.run(['pip', '-q', 'install', '-r', lst], capture_output=True, text=True)
    if r.returncode == 0:
        return
    print('まとめて入れられなかったので、1つずつ入れます…')
    bad = []
    for q in reqs:
        if subprocess.run(['pip', '-q', 'install', q], capture_output=True, text=True).returncode != 0:
            bad.append(q)
    if bad:
        print('入らなかった部品（学習に要らないものなら、このまま進めます）：' + '、'.join(bad))


def setup():
    """学習の部品（ai-toolkit）と、写真選び・説明文用の部品を入れる（初回10分前後）"""
    if not os.path.exists(TOOLKIT):
        subprocess.run(['git', 'clone', '-q', '--depth', '1', 'https://github.com/ostris/ai-toolkit.git', TOOLKIT], check=True)
    _install_toolkit()
    # 写真選び・説明文用の小さな部品だけ足す。transformers・diffusers などは ai-toolkit が決めた版のまま使う
    #（ここで新しい版に上げると、huggingface-hub などの版が合わなくなって学習で止まる）
    subprocess.run('pip -q install imagehash opencv-python-headless pillow-heif qwen-vl-utils', shell=True, check=True)
    # kernels（部品の高速版を取りに行くおまけ）は、新しい版だと transformers と合わず、説明文づけで
    #「Either a revision or a version must be specified」で止まる。なくても動くので外しておく
    subprocess.run('pip -q uninstall -y kernels', shell=True, capture_output=True)   # 入っていなければ何も出さない
    print('準備ができました')


# ---------- 1. 写真を選ぶ ----------

def _open(path):
    from PIL import Image, ImageOps
    try:
        from pillow_heif import register_heif_opener
        register_heif_opener()
    except Exception:
        pass
    return ImageOps.exif_transpose(Image.open(path)).convert('RGB')


def _sharpness(img):
    import cv2, numpy as np
    g = cv2.cvtColor(np.asarray(img.resize((512, int(512 * img.height / img.width)))), cv2.COLOR_RGB2GRAY)
    return cv2.Laplacian(g, cv2.CV_64F).var()


def _wait_upload(path, limit=3600):
    """左のファイル欄へのアップロードが終わるまで待つ。途中のZIPを読んで「File is not a zip file」で止まらないように、
    ファイルが現れて、大きさが止まり、ZIPとして最後まで読めるようになるまで待つ"""
    t0, last, shown = time.time(), -1, False
    while time.time() - t0 < limit:
        if os.path.exists(path):
            size = os.path.getsize(path)
            if size == last and size > 0 and (not path.lower().endswith('.zip') or zipfile.is_zipfile(path)):
                if shown:
                    print(f'アップロードが終わりました（{size / 2**30:.2f}GB）')
                return
            if not shown and last != -1:
                print('まだアップロード中です。終わるまで待ちます（このままにしておけばOK）…')
                shown = True
            last = size
        elif not shown:
            print(f'{path} がまだありません。左のファイル欄の content → upload にドラッグしてください。届くまで待ちます…')
            shown = True
        time.sleep(5 if shown else 2)
    raise TimeoutError(f'{path} のアップロードが1時間たっても終わりませんでした。消してからもう一度ドラッグしてください')


def prepare(name, mode='person', zip=None, max_photos=None, min_side=768, blur_cut=60, near_dup=6):
    """写真のZIP（または写真そのもの）から、学習に向いたものを自動で選ぶ
    name: 呼び名（英数字。例 'rin' / 'ojisan'） mode: 'person' か 'concept'
    zip: 左のファイル欄にアップロードしたZIPの場所（例 '/content/rin.zip'）。大きいZIPはこちらで（メモリを使わない）
         指定しなければ、選ぶ画面が出る（大きいZIPだとメモリが足りなくなって止まることがある）
    外すもの：小さすぎる写真、ぼやけた写真、ほぼ同じ写真の2枚目以降"""
    import imagehash
    assert re.fullmatch(r'[A-Za-z0-9_]+', name), '呼び名は英数字で（例 rin）'
    assert mode in ('person', 'concept')
    if zip:
        _wait_upload(zip)
    shutil.rmtree(RAW, ignore_errors=True)
    shutil.rmtree(DATA, ignore_errors=True)
    os.makedirs(RAW)
    os.makedirs(DATA)
    if zip:
        print(f'{os.path.basename(zip)}（{os.path.getsize(zip) / 2**30:.1f}GB）を展開しています…')
        with zipfile.ZipFile(zip) as z:          # ディスクから少しずつ読むので、大きくてもメモリを使わない
            z.extractall(RAW)
    else:
        from google.colab import files
        print('写真をまとめたZIP（または写真）を選んでください。大きいZIP（数百MB以上）は、'
              '左のファイル欄にドラッグしてから T.prepare(..., zip=\'/content/〜.zip\') で')
        for fn, data in files.upload().items():
            tmp = os.path.join('/content', fn)
            if fn.lower().endswith('.zip'):
                with zipfile.ZipFile(io.BytesIO(data)) as z:
                    z.extractall(RAW)
            else:
                open(os.path.join(RAW, os.path.basename(fn)), 'wb').write(data)
            data = None
            if os.path.exists(tmp):
                os.remove(tmp)
    paths = [p for p in glob.glob(f'{RAW}/**/*', recursive=True)
             if p.lower().endswith(('.jpg', '.jpeg', '.png', '.heic', '.webp')) and '__MACOSX' not in p]
    print(f'写真 {len(paths)} 枚を調べています')
    cands, small, blur = [], 0, 0
    for p in paths:
        try:
            img = _open(p)
        except Exception:
            continue
        if min(img.size) < min_side:
            small += 1
            continue
        s = _sharpness(img)
        if s < blur_cut:
            blur += 1
            continue
        cands.append((s, p, imagehash.phash(img)))
    cands.sort(key=lambda x: -x[0])          # くっきりした順
    kept, dup = [], 0
    for s, p, h in cands:
        if any(h - kh <= near_dup for _, _, kh in kept):
            dup += 1
            continue
        kept.append((s, p, h))
    if max_photos is None:
        max_photos = 40 if mode == 'person' else 150
    random.seed(0)
    if len(kept) > max_photos:
        kept = random.sample(kept, max_photos)  # 日付や場面がばらけるように、上位からではなくまんべんなく選ぶ
    for i, (s, p, h) in enumerate(kept):
        img = _open(p)
        img.thumbnail((1536, 1536))
        img.save(f'{DATA}/{name}_{i:03d}.jpg', quality=95)
    print(f'選んだ写真：{len(kept)} 枚（外したもの：小さい {small}・ぼやけ {blur}・ほぼ同じ {dup}）')
    if mode == 'person' and len(kept) < 15:
        print('写真が少なめです。20枚以上あると本人らしさが安定します')
    if mode == 'concept' and len(kept) < 50:
        print('架空の人物には、いろんな人の写真が50枚以上あると誰か一人に似にくくなります')
    _state(name=name, mode=mode, count=len(kept))
    show()


def show(cols=8):
    """選んだ写真を一覧で表示（外したい写真は remove([番号, ...]) で）"""
    from PIL import Image, ImageDraw
    from IPython.display import display
    ps = sorted(glob.glob(f'{DATA}/*.jpg'))
    if not ps:
        print('写真がありません')
        return
    t = 160
    rows = (len(ps) + cols - 1) // cols
    sheet = Image.new('RGB', (cols * t, rows * t), 'white')
    d = ImageDraw.Draw(sheet)
    for i, p in enumerate(ps):
        im = Image.open(p)
        im.thumbnail((t, t))
        x, y = (i % cols) * t, (i // cols) * t
        sheet.paste(im, (x, y))
        d.rectangle([x, y, x + 34, y + 18], fill='black')
        d.text((x + 3, y + 3), str(int(re.findall(r'_(\d+)\.jpg', p)[0])), fill='white')
    display(sheet)
    print(f'{len(ps)} 枚。外したい写真があれば T.remove([番号, 番号]) を実行')


def remove(nums):
    for n in nums:
        for p in glob.glob(f'{DATA}/*_{int(n):03d}.*'):
            os.remove(p)
    print(f'{len(nums)} 枚外しました。残り {len(glob.glob(DATA + "/*.jpg"))} 枚')


# ---------- 2. 説明文をつける ----------

def caption():
    """写真ごとに説明文をAI（Qwen2.5-VL）でつける
    person ：服・場所・ポーズだけを書き、顔だちは書かない → 顔は呼び名に結びつく
    concept：服・場所に加えて、一人ひとり違う点（髪型・眼鏡など）も書く → 個人の特徴は覚えず、共通の雰囲気だけが呼び名に残る"""
    import torch
    from transformers import Qwen2_5_VLForConditionalGeneration, AutoProcessor
    s = _state()
    name, mode = s['name'], s['mode']
    mid = 'Qwen/Qwen2.5-VL-7B-Instruct'
    model = Qwen2_5_VLForConditionalGeneration.from_pretrained(mid, torch_dtype=torch.bfloat16, device_map='cuda')
    proc = AutoProcessor.from_pretrained(mid, max_pixels=768 * 768)
    if mode == 'person':
        ask = ('Describe this photo in one English sentence for image-model training. Refer to the main person only as "the person". '
               'Describe clothing, pose, expression, setting, lighting and camera angle. Do NOT describe face shape, eyes, nose, '
               'skin, ethnicity, age or hair color.')
    else:
        ask = ('Describe this photo in one English sentence for image-model training. Refer to the main person only as "the man" or "the woman". '
               'Describe clothing, pose, expression, setting, lighting, camera angle, and any individual traits such as hairstyle, '
               'glasses, beard or accessories.')
    ps = sorted(glob.glob(f'{DATA}/*.jpg'))
    for i, p in enumerate(ps):
        msgs = [{'role': 'user', 'content': [{'type': 'image', 'image': p}, {'type': 'text', 'text': ask}]}]
        text = proc.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
        from qwen_vl_utils import process_vision_info
        imgs, vids = process_vision_info(msgs)
        inp = proc(text=[text], images=imgs, videos=vids, return_tensors='pt').to('cuda')
        out = model.generate(**inp, max_new_tokens=90, do_sample=False)
        cap = proc.batch_decode(out[:, inp.input_ids.shape[1]:], skip_special_tokens=True)[0].strip()
        cap = re.sub(r'\bthe (person|man|woman)\b', name, cap, count=1, flags=re.I)
        if name not in cap:
            cap = f'{name}, {cap}'
        open(p[:-4] + '.txt', 'w').write(cap)
        if i < 5:
            print(os.path.basename(p), '→', cap)
    model = proc = inp = out = None           # 学習の前に、説明文づけのAIをGPUから降ろす
    _free_gpu()
    print(f'{len(ps)} 枚に説明文をつけました（気になるものは dataset フォルダの .txt を直してOK）')


# ---------- 3. 学習する ----------

def _gpu_gb():
    try:
        import torch
        return torch.cuda.get_device_properties(0).total_memory / 2**30
    except Exception:
        return 0


def _free_gpu():
    """このノートの中でAI（説明文づけ・試しに作る）が使っていたGPUのメモリを空ける。
    学習は別のプログラムで動くので、ここが空いていないとメモリ不足で止まる"""
    global _pipe
    import gc
    _pipe = None
    gc.collect()
    try:
        import torch
        torch.cuda.empty_cache()
        free, total = torch.cuda.mem_get_info()
        return free / 2**30, total / 2**30
    except Exception:
        return None, None


def _run(path):
    """ai-toolkit で学習を1回動かす。(終わりの番号, メモリ不足だったか) を返す"""
    env = dict(os.environ, PYTORCH_CUDA_ALLOC_CONF='expandable_segments:True')   # メモリの細切れを減らす
    p = subprocess.Popen(['python', 'run.py', path], cwd=TOOLKIT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         text=True, env=env)
    oom, in_cfg = False, False
    for line in p.stdout:
        oom = oom or 'out of memory' in line
        if line.startswith('{') or line.startswith('    "'):       # 最初に出る設定の一覧は表示しない
            in_cfg = True
            continue
        if in_cfg and line.startswith(('    ', '}')):
            continue
        in_cfg = False
        if any(k in line for k in ('step', 'Error', 'error', 'Traceback', 'Saving', 'sample')) or line.startswith(' '):
            print(line, end='')
    p.wait()
    return p.returncode, oom


def train(base='qwen', steps=None, rank=16, adult=False, samples=None):
    """LoRAを学習する。土台 qwen は L4 だと一部をパソコン側のメモリに置くので遅め（A100 なら速く、仕上がりも少し良い）
    steps：学習の回数。指定しなければ枚数から決める（少ない写真を何度も回すと覚えすぎになるので控えめ）
    rank：どれだけ細かく調整できるか。大きいほどファイルも大きくなる（16で数十MB）
    adult：大人で、本人の了解があるときだけ True（作るときの服装の制限が少しゆるくなる）"""
    import yaml
    s = _state()
    name, mode, n = s['name'], s['mode'], len(glob.glob(f'{DATA}/*.jpg'))
    assert glob.glob(f'{DATA}/*.txt'), '先に caption() を実行してください'
    if steps is None:
        steps = min(3000, max(1200, n * 60)) if mode == 'person' else min(4000, max(2000, n * 15))
    b = BASES[base]
    model_extra = dict(b.get('model', {}))
    gpu_gb = _gpu_gb()
    if base == 'qwen' and gpu_gb >= 35:
        # A100（40GB以上）なら、土台を3ビットまで縮めずに8ビットで持てる（顔の細かさが少し良くなる）
        model_extra['qtype'] = 'float8_e4m3fn'
    elif base == 'qwen':
        # L4（22GB）では、土台と文章を読む部品をパソコン側のメモリに置いておき、使う瞬間だけGPUに運ぶ
        # （ai-toolkit の layer offloading）。文章を読む部品は最初に説明文を読むときしか使わないので全部置く。
        # 土台は、まず6割を置いてみて、それでも足りなければ全部置いてやり直す（全部置くと遅くなる）
        model_extra.update(layer_offloading=True, layer_offloading_transformer_percent=0.6,
                           layer_offloading_text_encoder_percent=1.0)
    if samples is None:
        samples = [f'{name} smiling at a park in autumn, natural light, photo',
                   f'{name} wearing a casual sweater at home, sitting on a sofa, photo',
                   f'{name} in a traditional Japanese yukata at a summer festival at night, photo']
    cfg = {'job': 'extension', 'config': {'name': name, 'process': [{
        'type': 'sd_trainer', 'training_folder': OUT, 'device': 'cuda:0', 'trigger_word': name,
        'network': {'type': 'lora', 'linear': rank, 'linear_alpha': rank},
        'save': {'dtype': 'float16', 'save_every': 500, 'max_step_saves_to_keep': 3},
        'datasets': [{'folder_path': DATA, 'caption_ext': 'txt', 'caption_dropout_rate': 0.05,
                      'cache_latents_to_disk': True, 'resolution': [512, 768, 1024]}],
        'train': {'batch_size': 1, 'steps': steps, 'cache_text_embeddings': base == 'qwen', 'gradient_accumulation_steps': 1, 'train_unet': True,
                  'train_text_encoder': False, 'gradient_checkpointing': True, 'noise_scheduler': 'flowmatch',
                  'optimizer': 'adamw8bit', 'lr': 1e-4 if mode == 'person' else 8e-5, 'dtype': 'bf16',
                  'ema_config': {'use_ema': True, 'ema_decay': 0.99}},
        'model': dict({'name_or_path': b['name'], 'arch': b['arch'], 'quantize': True, 'quantize_te': True,
                       'low_vram': gpu_gb < 35}, **model_extra),
        'sample': {'sampler': 'flowmatch', 'sample_every': 500, 'width': 768, 'height': 1024, 'prompts': samples,
                   'seed': 42, 'walk_seed': True, 'guidance_scale': 3.5 if base == 'flux' else 4.0, 'sample_steps': 25},
    }]}}
    os.makedirs(OUT, exist_ok=True)
    path = f'{WORK}/{name}.yaml'
    _state(base=base, adult=bool(adult), steps=steps)
    free, total = _free_gpu()
    if free is not None and free < total - 3:
        print(f'GPUのメモリが {total - free:.0f}GB 使われたままです（説明文づけのAIが残っています）。'
              '「ランタイム → セッションを再起動」のあと、1. 準備 と 4. 学習 だけをもう一度実行してください'
              '（選んだ写真と説明文は残っています）')
        return
    offload = base == 'qwen' and gpu_gb < 35
    if offload:
        print(f'GPUのメモリは {gpu_gb:.0f}GB です。土台の一部をパソコン側のメモリに置いて学習します（A100より遅め）')
    print(f'学習を始めます：土台 {base}・写真 {n} 枚・{steps} 回（500回ごとに試しの画像を作ります）')
    t0 = time.time()
    tries = [0.6, 1.0] if offload else [None]
    for k, pct in enumerate(tries):
        if pct is not None:
            cfg['config']['process'][0]['model']['layer_offloading_transformer_percent'] = pct
        yaml.safe_dump(cfg, open(path, 'w'), allow_unicode=True, sort_keys=False)
        code, oom = _run(path)
        if code == 0:
            break
        if oom and k + 1 < len(tries):
            print(f'\nGPUのメモリが足りなかったので、土台を全部パソコン側のメモリに置いてやり直します（さらに遅くなります）。'
                  '写真の下ごしらえは済んでいるので、そこは速く進みます')
            continue
        if oom:
            print('\nGPUのメモリが足りませんでした。ランタイムを A100 にして、1. 準備 から 4. 学習 までやり直してください'
                  '（A100 なら土台を8ビットで持てるので、仕上がりも少し良くなります）')
        else:
            print('\n学習が止まりました。上の英語のエラー（Traceback の下10行くらい）を教えてください')
        return
    print(f'\n学習が終わりました（{(time.time() - t0) / 60:.0f}分）')
    progress()


def progress():
    """学習の途中で作った試しの画像を、回数ごとに並べて表示（覚えすぎになっていないかの確認用）"""
    from IPython.display import display, Image as IPImage
    s = _state()
    ps = sorted(glob.glob(f'{OUT}/{s["name"]}/samples/*.jpg'))
    for p in ps[-9:]:
        print(os.path.basename(p))
        display(IPImage(filename=p, width=240))
    print('回数が進むほど本人に似ていきます。後半で服や背景まで学習写真そっくりになったら、覚えすぎのサインです')


def lora_files():
    """学習したファイルの一覧（回数の少ない順。いちばん最後が仕上がり）"""
    s = _state()
    def step(p):
        m = re.search(r'_(\d+)\.safetensors$', os.path.basename(p))
        return int(m.group(1)) if m else 10**9            # 回数のつかないファイル＝最後まで学習したもの
    return sorted(glob.glob(f'{OUT}/{s["name"]}/*.safetensors'), key=step)


def load(path=None, name=None, base=None, adult=False):
    """前に学習したLoRAを読み込んで、学習せずに generate() で画像を作れるようにする
    path：download() で保存したZIP（おすすめ。途中の回数のファイルも入っている）か、.safetensors のファイル
          左のファイル欄の content → upload にドラッグして、その場所を書く。書かなければ upload の中から探す
    name：呼び名。書かなければZIPの中の記録（なければファイル名の先頭）から決める
    base：学習したときの土台（'qwen' か 'flux'）。書かなければZIPの中の記録から（なければ 'qwen'）"""
    if path is None:
        found = sorted(glob.glob('/content/upload/*_lora*.zip') + glob.glob('/content/upload/*.safetensors')
                       + glob.glob('/content/*_lora*.zip') + glob.glob('/content/*.safetensors'),
                       key=os.path.getmtime)        # 写真のZIPを間違えて読まないよう、download() の名前（〜_lora.zip）だけ探す
        assert found, ('左のファイル欄（RunPodは content → upload、Colabはいちばん上）に、保存しておいたZIP（rin_lora.zip など）か .safetensors をドラッグしてから実行してください。'
                       '名前を変えたZIPなら T.load(\'/content/upload/〜.zip\') と場所を書く')
        path = found[-1]
    _wait_upload(path)
    info, tmp = {}, f'{WORK}/_load'
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    if path.lower().endswith('.zip'):
        with zipfile.ZipFile(path) as z:
            for m in z.namelist():
                if m.endswith('.safetensors') or os.path.basename(m) == 'lora_info.json':
                    with z.open(m) as fsrc, open(os.path.join(tmp, os.path.basename(m)), 'wb') as fdst:
                        shutil.copyfileobj(fsrc, fdst)
        if os.path.exists(f'{tmp}/lora_info.json'):
            info = json.load(open(f'{tmp}/lora_info.json'))
    else:
        shutil.copy(path, tmp)
    files_ = glob.glob(f'{tmp}/*.safetensors')
    assert files_, f'{os.path.basename(path)} の中に .safetensors が見つかりません'
    name = name or info.get('name') or re.split(r'[_.]', os.path.basename(files_[0]))[0]
    assert re.fullmatch(r'[A-Za-z0-9_]+', name), '呼び名は英数字で（例 name=\'rin\'）'
    base = base or info.get('base') or 'qwen'
    assert base in BASES, f"土台は {list(BASES)} のどれかで"
    dst = f'{OUT}/{name}'
    shutil.rmtree(dst, ignore_errors=True)
    os.makedirs(dst)
    for f in files_:
        shutil.move(f, dst)
    shutil.rmtree(tmp, ignore_errors=True)
    _state(name=name, mode=info.get('mode', 'person'), base=base, adult=bool(adult), steps=info.get('steps'))
    global _pipe
    _pipe = None
    fs = lora_files()
    print(f'読み込みました：呼び名 {name}・土台 {base}・ファイル {len(fs)} 個（{", ".join(os.path.basename(f) for f in fs)}）')
    print(f'このあと T.generate(\'{name} ...\') で作れます。いちばん最後のファイルを使います（途中のものは lora=T.lora_files()[-2] など）')


# ---------- 4. 試しに作る ----------

_pipe = None


def _check(prompt, adult):
    low = prompt.lower()
    for w in NG_ALWAYS + ([] if adult else NG_CHILD):
        if w in low:
            raise ValueError(f'この指示には使えない言葉が入っています：{w}')


def generate(prompt, n=4, lora=None, strength=1.0, seed=0, width=768, height=1024, negative=''):
    """学習したLoRAで画像を作る。prompt に呼び名を入れる（例 'rin wearing a kimono at a shrine, photo'）
    negative：出てほしくないもの（英語。例 'blurry, deformed hands, extra fingers'）。
              flux では入れると2倍ほど時間がかかる（入れたときだけ、出てほしくないものから離す計算をするため）
    lora：使うファイル。指定しなければ最後にできたもの。覚えすぎなら途中のファイル（lora_files() で一覧）を使う
    strength：LoRAの効きの強さ。顔が弱ければ 1.1、絵が崩れるなら 0.8 など"""
    global _pipe
    import torch
    from IPython.display import display
    s = _state()
    _check(prompt, s.get('adult', False))
    if s['name'] not in prompt:
        print(f'指示に呼び名「{s["name"]}」が入っていないので、先頭に足します')
        prompt = f'{s["name"]}, {prompt}'
    lora = lora or (lora_files() or [None])[-1]
    assert lora, '学習したファイルがありません'
    if _pipe is None:
        from diffusers import DiffusionPipeline
        base = s.get('base', 'qwen')
        _pipe = DiffusionPipeline.from_pretrained(BASES[base]['name'], torch_dtype=torch.bfloat16)
        _pipe._lora = None
        # GPUのメモリが足りれば、モデルを全部GPUに載せたままにする（速い）。
        # 足りなければ、GPUとCPUを行き来させる（offload。遅いが少ないメモリでも動く）
        # 目安：qwen は全部で約58GB → 80GBのGPU（A100 80GB・H100など）なら載る。flux は約33GB → 48GBのGPUで載る
        gb = torch.cuda.get_device_properties(0).total_memory / 2**30
        _pipe._all_gpu = gb >= {'qwen': 70, 'flux': 40}.get(base, 70)
        if _pipe._all_gpu:
            _pipe.to('cuda')
        print(f'GPUのメモリ {gb:.0f}GB：' + ('モデルを全部GPUに載せます（速いほう）' if _pipe._all_gpu
                                         else 'GPUとCPUを行き来させます（メモリ節約・遅いほう）'))
    if _pipe._lora != lora:
        # offload のときは、LoRAの付け外しの前にいったん仕組みを外し、あとで付け直す。
        # 付けたまま差し込むと、一部の部品だけCPUに取り残されて
        # 「Expected all tensors to be on the same device」で止まるため
        _pipe._lora = None
        if not _pipe._all_gpu:
            _pipe.remove_all_hooks()
        _pipe.unload_lora_weights()
        _pipe.load_lora_weights(lora, adapter_name='me')
        if not _pipe._all_gpu:
            _pipe.enable_model_cpu_offload()
        _pipe._lora = lora
    _pipe.set_adapters(['me'], adapter_weights=[strength])
    os.makedirs(f'{WORK}/generated', exist_ok=True)
    outs = []
    for i in range(n):
        g = torch.Generator('cpu').manual_seed(seed + i)
        kw = dict(prompt=prompt, width=width, height=height, num_inference_steps=30, generator=g)
        if s.get('base', 'qwen') == 'qwen':
            kw.update(negative_prompt=negative or ' ', true_cfg_scale=4.0)
        else:
            kw.update(guidance_scale=3.5)
            if negative:
                kw.update(negative_prompt=negative, true_cfg_scale=4.0)
        img = _pipe(**kw).images[0]
        path = f'{WORK}/generated/{s["name"]}_{int(time.time())}_{i}.png'
        img.save(path)
        outs.append(path)
        img.thumbnail((360, 480))
        display(img)
    return outs


def download():
    """学習したファイル（途中の回数のものも全部）・記録・作った画像をZIPでダウンロード
    このZIPを残しておけば、次は T.load() で読み込むだけで、学習せずに画像を作れる"""
    from google.colab import files
    s = _state()
    z = f'/content/{s["name"]}_lora.zip'
    with zipfile.ZipFile(z, 'w') as f:
        for p in lora_files():
            f.write(p, os.path.basename(p))
        info = {k: s.get(k) for k in ('name', 'mode', 'base', 'steps')}
        f.writestr('lora_info.json', json.dumps(info, ensure_ascii=False, indent=1))
        for p in glob.glob(f'{WORK}/generated/*.png'):
            f.write(p, 'generated/' + os.path.basename(p))
    print(f'{os.path.basename(z)}（{os.path.getsize(z) / 2**20:.0f}MB）：学習したファイル {len(lora_files())} 個と作った画像。'
          'パソコンに残しておけば、次は T.load() で読み込むだけで画像を作れます')
    files.download(z)


def download_images():
    """作った画像だけをZIPでダウンロード（学習したファイルは入れないので小さく速い）"""
    from google.colab import files
    s = _state()
    ps = sorted(glob.glob(f'{WORK}/generated/*.png'))
    assert ps, 'まだ画像を作っていません'
    z = f'/content/{s["name"]}_images_{int(time.time())}.zip'
    with zipfile.ZipFile(z, 'w') as f:
        for p in ps:
            f.write(p, os.path.basename(p))
    print(f'{os.path.basename(z)}（{os.path.getsize(z) / 2**20:.0f}MB）：作った画像 {len(ps)} 枚')
    files.download(z)
