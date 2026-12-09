"""真实起一次 Hud，量它在副屏（96dpi）上的像素宽度。

修好之后应该是 404（设计宽），修之前是 323（=404×0.8 位图缩放）。
注意：用独立临时目录，绝不要碰真实的 ~/.dsh/task-hud（那里有用户的位置和状态）。
"""
import ctypes
import os
import shutil
import sys
import time

TMP = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".test-tmp", "dpi")
shutil.rmtree(TMP, ignore_errors=True)
os.makedirs(TMP, exist_ok=True)
sys.argv = [sys.argv[0], TMP]
sys.path.insert(0, ".")

import window as W


def rect_of(root):
    try:
        import ctypes
        r = W._RECT()
        ok = ctypes.windll.user32.GetWindowRect(root.winfo_id(), ctypes.byref(r))
        if ok:
            return int(r.right - r.left), int(r.bottom - r.top)
    except Exception as e:
        print("rect fail", e)
    return None


print("awareness =", W.enable_dpi_awareness())
W.boost_timer_resolution()

import tkinter as tk
root = tk.Tk()
root.title("hud-dpi-probe")

hud = W.Hud(root)
root.update()
time.sleep(0.3)
root.update()

w, h = rect_of(root) or (0, 0)
print("主屏 (x,y)=%d,%d  winfo_width=%d  rect=%dx%d"
      % (root.winfo_rootx(), root.winfo_rooty(), root.winfo_width(), w, h))
print("WIDTH 设计值 =", W.WIDTH, "| _dpi =", hud._dpi)
print("f_title =", hud.f_title.actual("size"), "linespace", hud.f_title.metrics("linespace"))
print("f_big   =", hud.f_big.actual("size"), "linespace", hud.f_big.metrics("linespace"))

# 搬到副屏（x 起点 2560）
root.geometry("%dx%d+%d+%d" % (W.WIDTH, 400, 2800, 200))
root.update()
time.sleep(0.35)
root.update()
w2, h2 = rect_of(root) or (0, 0)
print("搬到副屏后 rect = %dx%d" % (w2, h2))
print("PASS" if abs(w2 - W.WIDTH) <= 1 else "FAIL: 宽度 %d != 设计 %d" % (w2, W.WIDTH))

root.destroy()
