# -*- coding: utf-8 -*-
"""把 5 个原型文件内联成单个可玩 HTML。"""
import io, os, base64

BASE = os.path.dirname(os.path.abspath(__file__))

def read(name):
    with io.open(os.path.join(BASE, name), "r", encoding="utf-8") as f:
        return f.read()

html = read("index.html")
css = read("style.css")
physics = read("physics.js")
audio = read("audio.js")
app = read("app.js")

# 1. 内联 CSS
html = html.replace(
    '<link rel="stylesheet" href="style.css">',
    '<style>\n' + css + '\n</style>'
)

# 2. 内联真实配乐曲目（base64），使单文件版零外部引用、离线可播
#    audio.js 运行时优先取 window.__BGM_B64__，解成 Blob URL 交给 <audio> 直连播放。
bgm_path = os.path.join(BASE, "assets", "bgm", "wandering-earth.m4a")
bgm_b64 = ""
if os.path.exists(bgm_path):
    with open(bgm_path, "rb") as f:
        # b64encode 返回 bytes，需 decode 成 str 才能拼进 JS 字符串字面量
        bgm_b64 = base64.b64encode(f.read()).decode("ascii")
    bgm_script = '<script>window.__BGM_B64__="' + bgm_b64 + '";</script>\n'
    print("BGM", bgm_path, "b64_chars", len(bgm_b64))
else:
    bgm_script = '<script>window.__BGM_B64__="";</script>\n'
    print("BGM MISSING (将回落到程序化合成配乐):", bgm_path)

# 3. 按顺序内联三个 JS（保持 physics -> audio -> app 依赖顺序）
scripts = (
    '<script>\n' + physics + '\n</script>\n'
    + bgm_script
    + '<script>\n' + audio + '\n</script>\n'
    + '<script>\n' + app + '\n</script>'
)
html = html.replace(
    '<script src="physics.js"></script>\n'
    '<script src="audio.js"></script>\n'
    '<script src="app.js"></script>',
    scripts
)

out = os.path.join(BASE, "..", "广寒宫任务.html")
out = os.path.abspath(out)
with io.open(out, "w", encoding="utf-8") as f:
    f.write(html)

print("WROTE", out)
print("SIZE", len(html), "chars")
print("has_inline_css", "<style>" in html)
print("has_physics", "window.Physics" in html)
print("has_audio", "window.AudioEngine" in html)
print("has_bgm_b64", "window.__BGM_B64__" in html)
print("bgm_b64_len", len(bgm_b64))
print("external_refs", html.count('src="physics.js"') + html.count('href="style.css"'))
print("external_audio_refs", html.count('src="assets/') + html.count('.m4a"'))
