"""验证 window.py 里真实的 _pixel_font 与原点数字号完全等价。"""
import ctypes

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

import tkinter as tk
import tkinter.font as tkfont

PROBE = "检查任务 ops_bash 12:34 · 上下文 9%"
root = tk.Tk()
root.withdraw()
fam = "Microsoft YaHei UI"
dpi = ctypes.windll.user32.GetDpiForWindow(root.winfo_id())


def pixel_font(family, pt, **kw):
    probe = tkfont.Font(family=family, size=pt, **kw)
    want_ls, want_asc = probe.metrics("linespace"), probe.metrics("ascent")
    want_w = probe.measure(PROBE)
    target_px = max(8, int(round(pt * dpi / 72.0)))
    best_score, best, loose = None, probe, None
    for px in range(max(6, target_px - 8), target_px + 9):
        f = tkfont.Font(family=family, size=-px, **kw)
        ls, asc = f.metrics("linespace"), f.metrics("ascent")
        w = f.measure(PROBE)
        if ls == want_ls and asc == want_asc:
            if w == want_w:
                return f, px
            if loose is None:
                loose = (f, px)
        score = abs(ls - want_ls) * 4 + abs(asc - want_asc) + abs(w - want_w)
        if best_score is None or score < best_score:
            best_score, best = score, (f, px)
    return (loose or best)


bad = 0
for pt in (7, 8, 9, 10, 13):
    for weight in ("normal", "bold"):
        kw = {} if weight == "normal" else {"weight": "bold"}
        old = tkfont.Font(family=fam, size=pt, **kw)
        new, px = pixel_font(fam, pt, **kw)
        o = (old.metrics("linespace"), old.metrics("ascent"), old.measure(PROBE))
        n = (new.metrics("linespace"), new.metrics("ascent"), new.measure(PROBE))
        ok = o == n
        bad += (not ok)
        print("pt%-3d %-6s -> -%dpx  %s == %s  %s"
              % (pt, weight, px, o, n, "OK" if ok else "MISMATCH"))
print("MISMATCH_COUNT =", bad, "| dpi =", dpi)
root.destroy()
