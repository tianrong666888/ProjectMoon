# -*- coding: utf-8 -*-
"""把 sketches/*.svg 光栅化为 PNG，用于人工核验草图几何。

路线：svglib -> reportlab(PDF) -> PyMuPDF 位图。纯 Python，不依赖浏览器。
（沙箱内 Edge/Chrome 无头截图会静默无输出，reportlab 的 renderPM C 后端也不可用。）

用法： python _render_sketches.py [名称...]
"""
import os
import re
import sys
import tempfile

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.graphics import renderPDF
from svglib.svglib import svg2rlg
from PIL import Image
import fitz

HERE = os.path.dirname(os.path.abspath(__file__))
SCALE = 2
FONT_NAME = "MSYH"
FONT_CANDIDATES = [
    r"C:/Windows/Fonts/msyh.ttc",
    r"C:/Windows/Fonts/simhei.ttf",
]


def register_cjk_font():
    for path in FONT_CANDIDATES:
        if os.path.exists(path):
            try:
                pdfmetrics.registerFont(TTFont(FONT_NAME, path, subfontIndex=0))
                pdfmetrics.registerFontFamily(FONT_NAME, normal=FONT_NAME, bold=FONT_NAME,
                                              italic=FONT_NAME, boldItalic=FONT_NAME)
                return path
            except Exception:
                continue
    return None


def force_font(obj):
    if hasattr(obj, "contents"):
        for c in obj.contents:
            force_font(c)
    if hasattr(obj, "fontName"):
        try:
            obj.fontName = FONT_NAME
        except Exception:
            pass


def render(name, outdir):
    svg = os.path.join(HERE, name)
    if not os.path.exists(svg):
        print("!! 缺少源文件:", name)
        return
    src = open(svg, encoding="utf-8").read()
    src = re.sub(r'font-family="[^"]*"', 'font-family="%s"' % FONT_NAME, src)
    tmpd = tempfile.mkdtemp(prefix="svg2png_")
    tmp_svg = os.path.join(tmpd, name)
    open(tmp_svg, "w", encoding="utf-8").write(src)

    dwg = svg2rlg(tmp_svg)
    if dwg is None:
        print("!! svg2rlg 解析失败:", name)
        return
    force_font(dwg)
    pdf = os.path.join(tmpd, name.replace(".svg", ".pdf"))
    renderPDF.drawToFile(dwg, pdf, autoSize=1)
    doc = fitz.open(pdf)
    pix = doc[0].get_pixmap(dpi=96 * SCALE, alpha=False)
    png = os.path.join(outdir, name.replace(".svg", ".png"))
    pix.save(png)
    Image.open(png).convert("RGB").save(png.replace(".png", ".jpg"), "JPEG", quality=92)
    doc.close()
    print("OK", name, "->", png, "(%dx%d)" % (pix.width, pix.height))


def main():
    reg = register_cjk_font()
    print("CJK font:", reg or "(未找到)")
    outdir = os.path.join(HERE, "_render")
    os.makedirs(outdir, exist_ok=True)
    names = sys.argv[1:]
    if not names:
        names = sorted(f for f in os.listdir(HERE) if f.endswith(".svg"))
    for n in names:
        render(n, outdir)


if __name__ == "__main__":
    main()
