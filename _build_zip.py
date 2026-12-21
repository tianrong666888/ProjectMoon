# -*- coding: utf-8 -*-
"""把《广寒宫任务》单文件成品打包成 ZIP，解压即可独立运行。"""
import os
import zipfile

BASE = r"D:/workbuddy_space/儿子作业/rocket_moon_game"
HTML = os.path.join(BASE, "广寒宫任务.html")
ZIP_PATH = os.path.join(BASE, "广寒宫任务_独立运行版.zip")
FOLDER = "广寒宫任务"

README = """《广寒宫任务》使用说明
====================

一、怎么开始
直接双击「广寒宫任务.html」，用浏览器打开即可开始游戏。
推荐 Chrome 或 Edge 浏览器。

二、你不需要
- 不需要联网
- 不需要安装任何软件
- 不需要其他文件：程序、画面、音乐全部内嵌在那一个 HTML 里

三、怎么玩
1. 先拼装火箭：选助推器数量、一级和二级的大小。
2. 第 1 步「送上去」：按住红色大按钮点火，按提示把角度从朝天慢慢扳到水平。
3. 第 2 步「飞向月球」：等窗口灯亮，按住按钮做奔月点火。
4. 第 3 步「落下去」：先刹车进环月轨道，再分离着陆器，用反推把下降率压进绿区软着陆。
游戏每一步都有大白话提示，跟着提示做就行。

四、小提示
- 浏览器若没自动放音乐，点一下页面即可。
- 想看更详细的仪表，飞行中点右上角「专业模式」开关。
- 关卡有难度，但提示会一直跟着当前状态变，多试几次就熟了。
"""

if __name__ == "__main__":
    if not os.path.isfile(HTML):
        raise SystemExit("MISSING: " + HTML)
    with zipfile.ZipFile(ZIP_PATH, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        z.writestr(FOLDER + "/使用说明.txt", README.encode("utf-8-sig"))
        z.write(HTML, FOLDER + "/广寒宫任务.html")
    print("ZIP_OK", ZIP_PATH)
    print("ZIP_BYTES", os.path.getsize(ZIP_PATH))
    with zipfile.ZipFile(ZIP_PATH) as z:
        bad = z.testzip()
        print("CRC_CHECK", "OK" if bad is None else "BAD:" + bad)
        for info in z.infolist():
            print("ENTRY", info.filename, info.file_size, "->", info.compress_size)
