#!/usr/bin/env python3
"""dsh-task-hud 的悬浮窗：无边框、置顶、可拖动的一小块任务进度面板。

它不属于 DSH 的进程，只是一个 Python + tkinter 的小窗；数据从同目录的 state.json 读，
Host 半边负责写。这样窗和宿主彻底解耦：宿主崩了窗自己能发现并退出，窗挂了宿主会重拉。

argv[1] 指定状态目录（默认 ~/.dsh/task-hud），所有文件都在那里面：
  state.json        任务快照（Host 写，本窗只读）
  host-heartbeat    Host 每 1.5s 刷一次；太久没刷说明 DSH 关了，本窗自行退出
  window-heartbeat  本窗每 1s 刷一次；Host 据此判断窗还活着
  window-pos.json   上次的窗口位置（拖到哪下次就还在哪）
  dismissed         用户点过 ×；Host 看到它就不再自动拉窗（下次启动 DSH 会清掉）

样式参考 BV14A411k7LA 的视觉语言：暖白纸面、极黑粗体、荧光黄绿色小色标、
发丝细线、拉丁大字距小型大写（R H I N E · L A B 那种排版），圆角卡片。
"""

import ctypes
import json
import os
import sys
import time
import tkinter as tk
import tkinter.font as tkfont

DIR = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.expanduser("~"), ".dsh", "task-hud")
STATE = os.path.join(DIR, "state.json")
HOST_HB = os.path.join(DIR, "host-heartbeat")
WIN_HB = os.path.join(DIR, "window-heartbeat")
POS_FILE = os.path.join(DIR, "window-pos.json")
DISMISSED = os.path.join(DIR, "dismissed")
# 批准 / 拒绝写这里：decide/<approvalId>.json = {"id","decision":"allow|deny","at"}
# Host 半边每 500ms 扫一遍、替用户回答那次审批，然后把文件删掉。
DECIDE_DIR = os.path.join(DIR, "decide")
# 回答 ask_user_question 写这里：answer/<questionId>.json = {"id","selected":[标签...],"at"}
# Host 半边每 500ms 扫一遍、把它当成这次提问的回答，然后把文件删掉。
ANSWER_DIR = os.path.join(DIR, "answer")

WIDTH = 404
RADIUS = 16
# 用来核对「像素字号 == 原点数字号」的样本串：中英数混排，覆盖这窗真正会画的东西
FONT_PROBE = "检查任务 ops_bash 12:34 · 上下文 9%"

# ── 纸面色板 ────────────────────────────────────────────────────────────────
PAPER = "#ece9df"      # 暖白纸面
PAPER_HI = "#f1eee5"   # 纸面顶部的一点高光
PAPER_END = "#e3e0d4"  # 纸面底部稍微压暗，做出薄薄的渐变
PAPER_EDGE = "#e0ddd1" # 卡片边缘压暗一点
INK = "#141410"        # 近黑
INK2 = "#5f5d54"       # 次级文字
INK3 = "#9a988c"       # 微标签 / 弱化
META = "#7f7d70"       # 行内副标题（比微标签重一点，读得清）
RULE = "#d3d1c5"       # 发丝线
RULE_SOFT = "#d9d6c9"
LIME = "#c3e84a"       # 荧光黄绿（片子里的小色标）
LIME_DIM = "#d9ee92"
DONE = "#2e2e28"
ERR = "#b3402f"
WARN = "#c98a22"
TRACK = "#ffffff"      # 进度条底色：白，跟横梁同色，剩下的部分像一条留白的槽
RAIL = "#fbfaf6"       # 上下横梁：比纸面更白的一层，靠一条发丝线跟纸面分界
BAR_H = 6              # 进度条高度（扁平椭圆，两端半圆）

HOST_STALE = 9.0      # 秒；Host 心跳超过这个时间没动 = DSH 已经关了
POLL_MS = 400         # 读 state.json 的间隔
TICK_MS = 60          # 动画帧间隔

# 贴边（像网盘那种挂在桌面边上的小把手）
DOCK_SNAP = 26        # 拖到离屏幕边缘这么近就吸过去
STRIP_W = 12          # 吸住后露在外面的窄条宽度
STRIP_H = 132         # 竖着的窄条长度
STRIP_BAR = 232       # 贴上下边时横条的长度
STRIP_RADIUS = 9
HOVER_IN_MS = 150     # 鼠标在窄条上停这么久才展开（扫过去不算）
HOVER_OUT_MS = 700    # 鼠标离开后多久缩回窄条
EDGE = "#a6a394"      # 卡片边缘线
RAIL_H = 12           # 上下横梁的高度（像浏览器标题栏那样一条实心带）
RAIL_ACCENT = 34      # 横梁里那截荧光短标的宽度

# 完成提示条（左上角那个带数字的小条，缩成把手时也照样弹）
# 注意：它不自动消失——点一下才收起来，没点就一直挂着。
TOAST_W = 316
TOAST_H = 34
TOAST_GAP = 6                 # 两条提示条之间的缝
TOAST_SUB_MS = 2600           # 子任务提示条自己淡出的时间
TOAST_FADE_STEP_MS = 45
TOAST_FADE_STEPS = 6
TOAST_SLIDE_STEP_MS = 15        # 提示条换位的动画步长（15ms ≈ 66fps，够 60 帧）
TOAST_SLIDE_STEPS = 14          # 14 × 15ms ≈ 210ms
ROW_SLIDE_STEP_MS = 15          # 行划走 / 顶上来的动画（同样按 60fps 走）
ROW_SLIDE_STEPS = 14
TOAST_BG = "#1b1a16"
TOAST_FG = "#f4f1e7"
TOAST_DIM = "#9d9a8c"
TOAST_BADGE = "#c0392b"       # 会话完成：数字底红
TOAST_BADGE_SUB = "#5a5650"   # 子任务完成：数字底灰，一眼区分
PREFS_FILE = os.path.join(DIR, "prefs.json")
JUMP_FILE = os.path.join(DIR, "jump.json")   # 提示条被点过之后写给客户端插件看
SUB_BTN_Y = 2 + 12 + 42                      # 「显示子任务」按钮的中心 y（计数行右侧）

# 终端里跑 python 时中文也别炸
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


# ── 多显示器 ────────────────────────────────────────────────────────────────
# Tk 的 winfo_screenwidth()/height() 只报**主**显示器。这窗原来所有边界都用它算，
# 于是往副屏一拖就被钳回主屏（副屏坐标是负的或超出主屏宽度，全被 max/min 吃掉）。
# 这里直接问 Win32 要全部显示器的工作区，再按给定点挑出它落在哪一块。

class _RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


class _MONITORINFO(ctypes.Structure):
    _fields_ = [("cbSize", ctypes.c_ulong), ("rcMonitor", _RECT),
                ("rcWork", _RECT), ("dwFlags", ctypes.c_ulong)]


_MONITORS = None     # 缓存：(x, y, w, h) 的列表；显示器插拔/改分辨率后失效重取
_MONITORS_AT = 0.0


def _enum_monitors():
    """所有显示器的工作区（去掉任务栏那块）的 (x, y, w, h)。"""
    global _MONITORS, _MONITORS_AT
    now = time.time()
    if _MONITORS is not None and now - _MONITORS_AT < 5.0:
        return _MONITORS
    out = []
    try:
        user32 = ctypes.windll.user32
        proc = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p,
                                  ctypes.POINTER(_RECT), ctypes.c_double)

        def cb(hmon, hdc, rect, data):
            info = _MONITORINFO()
            info.cbSize = ctypes.sizeof(_MONITORINFO)
            if user32.GetMonitorInfoW(hmon, ctypes.byref(info)):
                r = info.rcWork
                out.append((int(r.left), int(r.top),
                            int(r.right - r.left), int(r.bottom - r.top)))
            else:
                r = rect.contents
                out.append((int(r.left), int(r.top),
                            int(r.right - r.left), int(r.bottom - r.top)))
            return 1

        user32.EnumDisplayMonitors(0, None, proc(cb), 0)
    except Exception as e:
        log("枚举显示器失败，退化为主屏", e)
    if not out:
        try:
            root = tk._default_root
            if root is not None:
                out = [(0, 0, root.winfo_screenwidth(), root.winfo_screenheight())]
        except Exception:
            pass
    _MONITORS = out
    _MONITORS_AT = now
    return out


def work_area_at(x, y):
    """包含 (x, y) 的那块显示器的工作区；都不包含就取最近的一块。"""
    mons = _enum_monitors()
    if not mons:
        return (0, 0, 2048, 1152)
    if isinstance(x, (int, float)) and isinstance(y, (int, float)):
        for (mx, my, mw, mh) in mons:
            if mx <= x < mx + mw and my <= y < my + mh:
                return (mx, my, mw, mh)
    # 落在所有显示器之外（比如被拖到缝里）：按中心点距离挑最近的
    cx = x if isinstance(x, (int, float)) else 0
    cy = y if isinstance(y, (int, float)) else 0
    return min(mons, key=lambda m: (m[0] + m[2] / 2.0 - cx) ** 2 + (m[1] + m[3] / 2.0 - cy) ** 2)


def clamp_rect(x, y, w, h):
    """把一块 (x, y, w, h) 钳到它所在显示器的工作区里，留 8px 缝。"""
    ax, ay, aw, ah = work_area_at(x + max(0, w) / 2.0 if isinstance(x, (int, float)) else x, y)
    nx = max(ax + 8, min(int(x), ax + aw - w - 8))
    ny = max(ay + 8, min(int(y), ay + ah - h - 8))
    return nx, ny


def read_json(path):
    try:
        # utf-8-sig：别的工具往这个目录里写过带 BOM 的文件时也别读挂
        with open(path, "r", encoding="utf-8-sig") as f:
            return json.load(f)
    except Exception:
        return None


LOG_PATH = os.path.join(DIR, "window.log")
LOG_LEVEL = (os.environ.get("DSH_TASK_HUD_DEBUG") or "").strip().lower()
_DEBUG = LOG_LEVEL in ("1", "true", "yes", "debug")


def log(*parts):
    """窗是独立进程，出问题没有控制台可看，所以写文件；默认只在出错时写。"""
    try:
        line = time.strftime("%H:%M:%S ") + " ".join(str(p) for p in parts)
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def debug(*parts):
    if _DEBUG:
        log(*parts)


def touch(path):
    try:
        with open(path, "a", encoding="utf-8"):
            pass
        os.utime(path, None)
    except Exception:
        pass


def fmt_dur(ms):
    if ms is None:
        return ""
    s = max(0, int(ms / 1000))
    if s < 60:
        return "%ds" % s
    m, s = divmod(s, 60)
    if m < 60:
        return "%d:%02d" % (m, s)
    h, m = divmod(m, 60)
    return "%d:%02d:%02d" % (h, m, s)


def fmt_tok(n):
    try:
        n = int(n)
    except Exception:
        return ""
    if n <= 0:
        return ""
    if n < 1000:
        return "%dB" % n
    if n < 1000000:
        return "%.1fk" % (n / 1000.0)
    return "%.1fM" % (n / 1000000.0)


def wrap_text(text, font, max_px):
    """把一段文字按**像素宽**折成多行。

    中文没有空格，按词折会整段折不动，所以这里逐字符累加：
    每加一个字就量一次宽度，超了就另起一行。英文单词如果正好被切断，
    退回到上一个空格处断开，避免把单词劈成两半。
    """
    text = str(text or "")
    if not text or max_px <= 0:
        return [text] if text else [""]
    lines = []
    cur = ""
    for ch in text:
        if ch == "\n":
            lines.append(cur)
            cur = ""
            continue
        trial = cur + ch
        if cur and font.measure(trial) > max_px:
            # 英文单词尽量整词换行：退到最近一个空格
            cut = cur.rfind(" ")
            if cut > 0 and all(c.isascii() for c in cur[cut:]):
                lines.append(cur[:cut])
                cur = cur[cut + 1:] + ch
            else:
                lines.append(cur)
                cur = ch
        else:
            cur = trial
    if cur:
        lines.append(cur)
    return lines or [""]


def track(text, gap=" ", word_gap="    "):
    """把拉丁字母拉开字距——Tk 没有 letter-spacing，只能手动插空格。

    词与词之间再宽一点，才有 R H I N E · L A B 那种排版的呼吸感。
    """
    out = []
    for word in str(text or "").split():
        out.append(gap.join(word))
    return word_gap.join(out)


def blend(c1, c2, t):
    """两个 #rrggbb 之间线性插值，t=0 得 c1、t=1 得 c2。"""
    t = max(0.0, min(1.0, t))
    a = tuple(int(c1[i:i + 2], 16) for i in (1, 3, 5))
    b = tuple(int(c2[i:i + 2], 16) for i in (1, 3, 5))
    return "#%02x%02x%02x" % tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


class ToastStack:
    """两条完成提示共用一块「抠像底」的画布窗。

    以前每条提示条是一个独立 Toplevel，换位时靠挪窗口 —— Windows 上每改一次
    geometry 都会整窗重绘，滚动时肉眼可见地闪。现在改成：一块 74px 高的窗，
    底色涂成 MAGIC 色并设 -transparentcolor，空着的那层直接透出桌面；提示条
    在画布内部上下移动，窗口只摆一次，动画期间不动窗口，就不闪了。

    - 键 0：会话完成（红色数字），常驻到点掉；
    - 键 1：子任务 / 后台命令完成（灰色数字），`TOAST_SUB_MS` 到点自己走。
    """

    MAGIC = "#010203"
    SLOT_H = TOAST_H + TOAST_GAP          # 一层占的行高（含层间缝）

    def __init__(self, hud):
        self.hud = hud
        self.top = None
        self.canvas = None
        self.alpha = 0.97
        self.meta = {
            0: {"row": None, "title": "", "sub": "", "count": 0, "y": None, "job": None},
            1: {"row": None, "title": "", "sub": "", "count": 0, "y": None, "job": None},
        }

    # ---- 建窗 -------------------------------------------------------------
    def ensure(self):
        if self.top is not None:
            try:
                if self.top.winfo_exists():
                    return
            except Exception:
                pass
        t = tk.Toplevel(self.hud.root)
        t.withdraw()
        t.overrideredirect(True)
        try:
            t.attributes("-topmost", True)
            t.attributes("-transparentcolor", self.MAGIC)
        except Exception:
            log("提示条透明底不可用", traceback.format_exc())
        t.configure(bg=self.MAGIC)
        c = tk.Canvas(t, width=TOAST_W, height=self.height(), bg=self.MAGIC,
                      highlightthickness=0, bd=0)
        c.pack()
        c.configure(cursor="hand2")
        # 标签绑定是「按 tag」生效的，之后重画的 item 自动继承，不用重绑。
        # 注意回调里不能直接重画（会删掉正在派发事件的 item，Tk 会 panic），延后一拍。
        for key in (0, 1):
            c.tag_bind("k%d" % key, "<Button-1>",
                       lambda e, k=key: self.hud.root.after(1, self.hud._toast_click, k))
        self.top = t
        self.canvas = c

    def height(self):
        return TOAST_H * 2 + TOAST_GAP

    def _visible(self):
        return [k for k in (0, 1) if self.meta[k]["title"]]

    # ---- 画 --------------------------------------------------------------
    def _draw(self, key):
        """把某一层画出来（先删掉这一层的旧 item）。"""
        c = self.canvas
        m = self.meta[key]
        c.delete("k%d" % key)
        if not m["title"] or m["y"] is None:
            return
        tag = "k%d" % key
        y0 = m["y"]
        badge = TOAST_BADGE if key == 0 else TOAST_BADGE_SUB
        hud = self.hud
        # 画布底色是抠像色（透明），所以整条底得自己画满
        c.create_rectangle(0, y0, TOAST_W, y0 + TOAST_H, fill=TOAST_BG, outline="", tags=(tag,))
        c.create_rectangle(0, y0, TOAST_H, y0 + TOAST_H, fill=badge, outline="", tags=(tag,))
        c.create_text(TOAST_H / 2.0, y0 + TOAST_H / 2.0 + 1, text=str(m["count"]),
                      fill="#ffffff", font=hud.f_toast_num, tags=(tag,))
        room = TOAST_W - TOAST_H - (hud.f_toast_sub.measure(m["sub"]) + 26 if m["sub"] else 22)
        c.create_text(TOAST_H + 10, y0 + TOAST_H / 2.0,
                      text=hud.ellipsize(m["title"], hud.f_toast, max(60, room)),
                      anchor="w", fill=TOAST_FG, font=hud.f_toast, tags=(tag,))
        if m["sub"]:
            c.create_text(TOAST_W - 12, y0 + TOAST_H / 2.0, text=m["sub"], anchor="e",
                          fill=TOAST_DIM, font=hud.f_toast_sub, tags=(tag,))

    # ---- 窗口摆放 ---------------------------------------------------------
    def _place_window(self):
        """窗口只按「底行落点」摆一次；上面那层空着就自然透明。"""
        bx, by = self.hud._toast_xy(0)
        ax, ay, aw, ah = work_area_at(bx + TOAST_W / 2.0, by + TOAST_H / 2.0)
        h = self.height()
        x = max(ax + 8, min(bx, ax + aw - TOAST_W - 8))
        # by 是底行左上角；整块窗往上多出一层，所以减去 SLOT_H
        y = by - self.SLOT_H
        if y < ay + 8 or by + TOAST_H > ay + ah - 8:
            y = by + TOAST_H + TOAST_GAP - h + TOAST_H  # 翻到卡片下方时整体下移
        y = max(ay + 8, min(y, ay + ah - h - 8))
        try:
            self.top.geometry("%dx%d+%d+%d" % (TOAST_W, h, int(x), int(y)))
        except Exception:
            pass

    def _show_window(self):
        t = self.top
        t.deiconify()
        # 顺序同主窗：先置顶再摆位置，否则无边框窗会被 Windows 丢回 (0,0)
        t.attributes("-topmost", True)
        t.attributes("-alpha", self.alpha)
        self._place_window()
        t.lift()

    # ---- 对外 ------------------------------------------------------------
    def notify(self, key, row, sub_text, title):
        self.ensure()
        m = self.meta[key]
        m["count"] += 1
        m["row"] = row
        m["title"] = title
        m["sub"] = sub_text
        if m["y"] is None:
            m["y"] = float(self.SLOT_H)        # 先落在底行，再由 relayout 归位
        self._show_window()
        self.relayout(animate=True)
        if key == 1:
            self._cancel(key)
            m["job"] = self.hud.root.after(TOAST_SUB_MS, self._expire, key)

    def relayout(self, animate=True):
        """会话条占底行；子任务条在它上面一层。位置变了就滑过去。"""
        vis = self._visible()
        if not vis:
            return
        target = {1: 0.0}                       # 子任务默认在上面那层
        target[0] = float(self.SLOT_H)           # 会话永远在底行
        if 1 in vis and 0 not in vis:
            target[1] = float(self.SLOT_H)       # 只有子任务时它也落底行
        for key in vis:
            want = target[key]
            cur = self.meta[key]["y"]
            if cur is None or abs(cur - want) < 0.5:
                self.meta[key]["y"] = want
                self._draw(key)
            elif animate and not self.meta[key].get("sliding"):
                self._slide(key, want)
            else:
                self.meta[key]["y"] = want
                self._draw(key)

    def _slide(self, key, target):
        m = self.meta[key]
        start = m["y"]
        delta = target - start
        steps = TOAST_SLIDE_STEPS
        m["sliding"] = True

        def frame(step):
            if self.top is None or not m["title"]:
                m["sliding"] = False
                return
            t = step / float(steps)
            ease = 1.0 - (1.0 - t) ** 2.2       # 和行划走同一套缓动
            m["y"] = start + delta * ease
            self._draw(key)
            if step < steps:
                self.hud.root.after(TOAST_SLIDE_STEP_MS, frame, step + 1)
            else:
                m["sliding"] = False

        frame(1)

    def hide(self, key):
        self._cancel(key)
        m = self.meta[key]
        m.update({"row": None, "title": "", "sub": "", "count": 0, "y": None})
        if self.canvas is not None:
            self.canvas.delete("k%d" % key)
        if not self._visible():
            self.hide_all()

    def hide_all(self):
        for key in (0, 1):
            self._cancel(key)
            m = self.meta[key]
            m.update({"row": None, "title": "", "sub": "", "count": 0, "y": None})
            if self.canvas is not None:
                self.canvas.delete("k%d" % key)
        if self.top is not None:
            try:
                self.top.withdraw()
            except Exception:
                pass

    def _cancel(self, key):
        job = self.meta[key].get("job")
        if job is not None:
            try:
                self.hud.root.after_cancel(job)
            except Exception:
                pass
            self.meta[key]["job"] = None

    def _expire(self, key):
        """子任务条到点：还有人陪着就往上滑出去，只剩它就整窗淡出。"""
        m = self.meta[key]
        m["job"] = None
        if not m["title"]:
            return
        others = [k for k in self._visible() if k != key]
        if not others:
            self._fade(0)
            return

        def frame(step):
            if not m["title"] or self.top is None:
                return
            t = step / float(TOAST_SLIDE_STEPS)
            m["y"] = self.SLOT_H - (self.SLOT_H + TOAST_H) * t
            self._draw(key)
            if step < TOAST_SLIDE_STEPS:
                self.hud.root.after(TOAST_SLIDE_STEP_MS, frame, step + 1)
            else:
                self.hide(key)

        frame(1)

    def _fade(self, step):
        """整窗淡出（只剩一条时用，纯改 alpha、不动窗口，不闪）。"""
        if self.top is None:
            return
        if step >= TOAST_FADE_STEPS:
            self.hide_all()
            return
        try:
            self.top.attributes("-alpha", max(0.05, self.alpha * (1 - (step + 1) / float(TOAST_FADE_STEPS))))
        except Exception:
            self.hide_all()
            return
        self.hud.root.after(TOAST_FADE_STEP_MS, self._fade, step + 1)


class Hud:
    def __init__(self, root):
        self.root = root
        self.snap = {"rows": [], "counts": {"running": 0, "done": 0}}
        self.rows = []
        self.sig = None
        self.items = {}        # row id -> dict(ids of canvas items)
        self.approval_slots = []   # 本帧「拒绝 / 批准」按钮的落点
        self.current_approval = None   # 这两个按钮当前在回答哪一条审批
        self.decided = {}              # 已点过的审批 id -> 时间，防止按钮复活
        # 提问（ask_user_question）：一行选项按钮，回答写进 answer/<id>.json
        self.question_slots = []       # 本帧选项按钮的落点
        self.current_question = None   # 这排按钮当前在回答哪一个问题
        self.answered = {}             # 已答过的提问 id -> 时间，防止按钮复活
        self.opt_buttons = []          # 用来画选项的子控件，每帧按需重建
        self.collapsed = False
        self.pos = {"x": None, "y": None}
        self.dock = None          # None | 'left' | 'right' | 'top' | 'bottom'
        self.docked = False       # True = 已经缩成贴边的窄条
        self.hover_job = None
        self.enter_job = None
        self.drag = None
        self.shown = False
        self.last_host_hb = time.time()
        self.phase = 0.0
        self.frame_no = 0
        self.destroyed = False
        self.last_sec = None
        self.height = 0
        self.content_h = 0
        self.wait_tick = None

        # 偏好（右键菜单里的开关）与完成提示状态
        prefs = read_json(PREFS_FILE)
        self.prefs = prefs if isinstance(prefs, dict) else {}
        self.show_sub = bool(self.prefs.get("showSub", True))
        self.prev_status = {}
        # 完成提示：会话一条（常驻到点掉）、子任务一条（自己走），共用一块透明底画布窗。
        self.toasts = ToastStack(self)
        # 行的「划走」动画：被删掉的行走时画成幽灵，下面的行往上顶
        self.ghost = None        # {"row","y","dx","fade"}
        self.anim_dy = {}        # rowId -> 额外下移像素（正在往上顶）
        self.anim_job = None
        # 主屏 DPI：_pixel_font 用它把点数换算成像素；Tk 自己算不了（PMv2 下
        # winfo_fpixels('1i') 永远只报主屏的值），所以进程启动时量一次存着。
        self._dpi = None

        self._setup_window()
        self._dpi = self._query_dpi()
        self._setup_fonts()
        self._build()
        self._restore_pos()
        # 常驻：一上来就把卡片画出来（没有任务时是「0 个任务在跑」的安静态）
        self.render()
        self.show()
        if self.dock:
            self._collapse_to_dock()

        touch(WIN_HB)
        self.root.after(50, self.poll)
        self.root.after(TICK_MS, self.tick)
        self.root.after(1000, self.beat)

    # ── 窗口骨架 ────────────────────────────────────────────────────────────

    def _setup_window(self):
        r = self.root
        r.overrideredirect(True)
        r.configure(bg=PAPER)
        try:
            r.attributes("-topmost", True)
        except Exception:
            pass
        r.withdraw()

    def _query_dpi(self):
        """问 Win32 主屏的真实 DPI。

        PMv2 生效后 Tk 的 `winfo_fpixels('1i')` 仍只报主屏，且用的是进程启动时的
        换算；这里直接问 `GetDpiForWindow`，拿不到就退回 96。
        """
        try:
            import ctypes
            hwnd = self.root.winfo_id()
            dpi = ctypes.windll.user32.GetDpiForWindow(hwnd)
            if dpi:
                return float(dpi)
        except Exception:
            pass
        try:
            return float(self.root.winfo_fpixels("1i"))
        except Exception:
            return 96.0

    def _pixel_font(self, family, pt, **kw):
        """按**像素**而不是点数定字号（负值 = 像素）。

        点值会被 Tk 用「进程启动那一刻主屏的 DPI」换算成像素，比例此后不变；
        窗口搬到另一块 DPI 不同的屏时，DWM 只能把整块窗当位图缩放（404px 的卡片
        在 96dpi 副屏上被压成 323px），字因此发虚。这里先量出该点数在主屏上的实际
        像素度量，再取等高同 ascent 的负值字号 —— 换到哪块屏都按真实像素直接画。
        """
        probe = None
        try:
            probe = tkfont.Font(family=family, size=pt, **kw)
            want_ls, want_asc = probe.metrics("linespace"), probe.metrics("ascent")
            # 光比行高不够：有些像素值行高相同、字宽却窄一截（14px 与 15px 都报
            # 20/16，但「检查任务」宽 56 对 60）。带上字串宽度一起比，才是真等价。
            want_w = probe.measure(FONT_PROBE)
        except Exception:
            return tkfont.Font(family=family, size=pt, **kw)
        dpi = self._dpi or 96.0
        target_px = max(8, int(round(pt * dpi / 72.0)))
        best_score, best = None, probe
        loose = None
        for px in range(max(6, target_px - 8), target_px + 9):
            try:
                f = tkfont.Font(family=family, size=-px, **kw)
            except Exception:
                continue
            ls, asc = f.metrics("linespace"), f.metrics("ascent")
            w = f.measure(FONT_PROBE)
            if ls == want_ls and asc == want_asc:
                if w == want_w:
                    return f
                if loose is None:
                    loose = f
            score = abs(ls - want_ls) * 4 + abs(asc - want_asc) + abs(w - want_w)
            if best_score is None or score < best_score:
                best_score, best = score, f
        return loose or best

    def _setup_fonts(self):
        fams = set()
        try:
            fams = set(tkfont.families(self.root))
        except Exception:
            pass

        def pick(*cands):
            for c in cands:
                if c in fams:
                    return c
            return "TkDefaultFont"

        # 汉字：优先思源黑体的 Black，其次是雅黑；拉丁：Bahnschrift 是几何无衬线，
        # 最接近片子里 Futura/Helvetica 那种瑞士格调。
        cjk_black = pick("Noto Sans SC Black", "Source Han Sans SC Heavy", "Microsoft YaHei UI", "Segoe UI")
        cjk = pick("Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei UI", "Segoe UI")
        cjk_light = pick("Noto Sans SC Light", "Noto Sans SC DemiLight", "Microsoft YaHei UI Light", cjk)
        latin = pick("Bahnschrift", "Segoe UI", "Arial")
        F = self._pixel_font

        self.f_big = F(cjk_black, 13)
        self.f_count = F(latin, 9, weight="bold")
        self.f_title = F(cjk_black, 10)
        self.f_meta = F(cjk_light, 8)
        self.f_num = F(latin, 8)
        self.f_micro = F(latin, 7)
        self.f_micro_b = F(latin, 7, weight="bold")
        # 审批按钮上的「批准 / 拒绝」：比第二行略大一号，得看得清、点得准
        self.f_btn = F(cjk, 8, weight="bold")
        # 完成提示条
        self.f_toast = F(cjk, 9)
        self.f_toast_num = F(latin, 10, weight="bold")
        self.f_toast_sub = F(latin, 8)

    def _build(self):
        self.canvas = tk.Canvas(self.root, bg=PAPER, highlightthickness=0, bd=0,
                                width=WIDTH, height=60)
        self.canvas.pack(fill="both", expand=True)
        self.canvas.bind("<Button-1>", self._drag_start)
        self.canvas.bind("<B1-Motion>", self._drag_move)
        self.canvas.bind("<ButtonRelease-1>", self._drag_end)
        # 吸附在屏幕边上时，鼠标碰一下就把卡片伸出来；离开一会儿再缩回窄条
        self.canvas.bind("<Enter>", self._on_enter)
        self.canvas.bind("<Leave>", self._on_leave)
        # 双击抬头 = 吸到最近的那条屏幕边（不想拖的话用这个）
        self.canvas.bind("<Double-Button-1>", self._on_double)
        # 右键 = 选项（目前只有「显示子任务」），选择结果记在 prefs.json 里
        self.var_sub = tk.BooleanVar(value=self.show_sub)
        self.menu = tk.Menu(self.root, tearoff=0)
        self.menu.add_checkbutton(label="显示子任务", variable=self.var_sub, command=self._toggle_sub)
        self.canvas.bind("<Button-3>", self._popup_menu)
        # 右上角两个按钮做成真正的子控件：挂在画布 item 上的绑定在 Tk 里点一下就会
        # 把解释器搞崩（alloc: invalid block），换成控件后走普通控件事件，稳。
        self.btn_collapse = self._mini_button("collapse", WIDTH - 40, 9, self.toggle_collapse)
        self.btn_close = self._mini_button("close", WIDTH - 24, 9, self.dismiss)
        # 「显示子任务」做成看得见的小按钮，挂在计数行右侧
        self.btn_sub = self._mini_button("sub", WIDTH - 26, SUB_BTN_Y, self._toggle_sub,
                                        active=self.show_sub)
        # 审批用的两个按钮：常驻，平时 place_forget，有审批时由 _patch_buttons 摆出来
        self.approval_slots = []
        self.btn_deny = self._approval_button("拒绝", "deny")
        self.btn_allow = self._approval_button("批准", "allow")

    def _approval_button(self, label, decision):
        """一个带底色的文字按钮；点了就把决定写进 decide/<id>.json。

        「批准」是主操作：实心荧光底 + 近黑字，落在最右侧；
        「拒绝」是次操作：纸底 + 发丝描边，悬停时字描线转成警示红。
        """
        f = self.f_btn
        bw, bh = f.measure(label) + 22, f.metrics("linespace") + 9
        primary = (decision == "allow")
        face = LIME if primary else PAPER_HI
        cv = tk.Canvas(self.root, width=bw, height=bh, bg=face,
                       highlightthickness=0, bd=0)
        txt = INK
        edge = LIME if primary else RULE
        self.rrect(cv, 1, 1, bw - 1, bh - 1, face)
        box = cv.create_rectangle(1, 1, bw - 2, bh - 2, outline=edge, width=1)
        t = cv.create_text(bw / 2.0, bh / 2.0, text=label, fill=txt, font=f)
        cv.box = box
        cv.label = t
        cv.decision = decision
        cv.face = face
        cv.want = bw, bh

        def on_click(_e=None):
            # 延后一拍：避免在事件派发过程中重建整张画布
            self.root.after(1, lambda: self._answer_approval(cv.decision))

        def hover(on):
            try:
                if primary:
                    cv.configure(bg=LIME_DIM if on else LIME)
                    cv.itemconfigure(box, outline=LIME_DIM if on else LIME)
                else:
                    cv.itemconfigure(box, outline=ERR if on else RULE)
                    cv.itemconfigure(t, fill=ERR if on else INK)
            except Exception:
                pass

        cv.bind("<Button-1>", on_click)
        cv.bind("<Enter>", lambda e: hover(True))
        cv.bind("<Leave>", lambda e: hover(False))
        # 按下时给一点下沉反馈（按钮是子控件，压暗底色比改字色更像实物）。
        # 注意：Tk 里 <Button-1> 与 <ButtonPress-1> 是**同一个事件**，不加 add="+"
        # 就等于把上面那条 on_click 覆盖掉 —— 按钮会变成只会变色、点了没反应。
        cv.bind("<ButtonPress-1>", lambda e: self._btn_press(cv, True), add="+")
        cv.bind("<ButtonRelease-1>", lambda e: self._btn_press(cv, False), add="+")
        return cv

    def _btn_press(self, cv, down):
        """按下/松开时把按钮底色压暗一档，给一次触感反馈。"""
        try:
            face = getattr(cv, "face", PAPER_HI)
            if down:
                cv.configure(bg=PAPER if face == PAPER_HI else LIME_DIM)
            else:
                cv.configure(bg=face)
        except Exception:
            pass

    def _answer_approval(self, decision):
        """把「批准 / 拒绝」写进 decide/ 目录，Host 半边下一拍就把它当成这次审批的回答。"""
        ap = self.current_approval or {}
        aid = ap.get("id")
        if not aid:
            return
        try:
            os.makedirs(DECIDE_DIR, exist_ok=True)
            path = os.path.join(DECIDE_DIR, "%s.json" % str(aid).replace("/", "_"))
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"id": str(aid), "decision": decision,
                           "at": int(time.time() * 1000)}, f)
            os.replace(tmp, path)      # 原子落盘：Host 侧不会读到半截文件
            log("approval-answer", aid, decision, path)
            # 记下已经回答过的：Host 那边把这条审批摘掉有几百毫秒延迟，
            # 期间快照里还带着它，不记的话按钮会重新冒出来让人点第二次。
            self.decided[str(aid)] = time.time()
            cut = time.time() - 120
            self.decided = {k: v for k, v in self.decided.items() if v >= cut}
        except Exception as e:
            log("写审批决定失败", e)
            return
        self.current_approval = None
        # 立刻把两个按钮收起来，别让用户以为还能再点一次
        for w in (getattr(self, "btn_allow", None), getattr(self, "btn_deny", None)):
            try:
                w.place_forget()
            except Exception:
                pass
        self.sig = None
        self.apply()

    # ── 提问（ask_user_question） ───────────────────────────────────────────

    def _option_button(self, label, question_id, primary=False, width=None):
        """一个可点的选项按钮；点了就把选中的标签写进 answer/<questionId>.json。

        选项是 DSH 那边给的标签，可能很短也可能是一整句方案名。太长的标签会自动
        折成多行（中文没有空格，按字符折），按钮高度跟着行数长高。
        """
        f = self.f_btn
        pad_x = 11                    # 文字与按钮边框之间的左右留白
        avail = None
        if width is not None:
            avail = max(40, int(width) - pad_x * 2)
        lines = wrap_text(str(label), f, avail) if avail else [str(label)]
        text_w = max(f.measure(line) for line in lines)
        line_h = f.metrics("linespace")
        # 给了宽度就占满那一行：选项竖排时参差不齐的按钮宽度很难看，
        # 统一成一条整栏才像一份可读的选项列表。
        bw = int(width) if width else text_w + pad_x * 2
        bh = line_h * len(lines) + 9
        face = LIME if primary else PAPER_HI
        cv = tk.Canvas(self.root, width=bw, height=bh, bg=face,
                       highlightthickness=0, bd=0)
        edge = LIME if primary else RULE
        self.rrect(cv, 1, 1, bw - 1, bh - 1, face)
        box = cv.create_rectangle(1, 1, bw - 2, bh - 2, outline=edge, width=1)
        # 文字左对齐：多行标签居中排会很乱，左对齐才像一份可读的选项列表
        t = cv.create_text(pad_x, (bh - line_h * len(lines)) / 2.0 + line_h / 2.0,
                           anchor="w", text="\n".join(lines), fill=INK, font=f,
                           justify="left")
        cv.box = box
        cv.label = t
        cv.option = str(label)
        cv.qid = str(question_id)
        cv.face = face
        cv.want = bw, bh
        cv.primary = primary

        def on_click(_e=None):
            self.root.after(1, lambda: self._answer_question(cv.qid, cv.option))

        def hover(on):
            try:
                if primary:
                    cv.configure(bg=LIME_DIM if on else LIME)
                    cv.itemconfigure(box, outline=LIME_DIM if on else LIME)
                else:
                    cv.itemconfigure(box, outline=INK if on else RULE)
            except Exception:
                pass

        cv.bind("<Button-1>", on_click)
        cv.bind("<Enter>", lambda e: hover(True))
        cv.bind("<Leave>", lambda e: hover(False))
        # 同 _approval_button：<ButtonPress-1> 与 <Button-1> 是同一事件，必须 add="+"
        cv.bind("<ButtonPress-1>", lambda e: self._btn_press(cv, True), add="+")
        cv.bind("<ButtonRelease-1>", lambda e: self._btn_press(cv, False), add="+")
        return cv

    def _answer_question(self, question_id, label):
        """把选中的选项写进 answer/ 目录，Host 半边下一拍就拿它回答 DSH 的问题。"""
        qid = str(question_id or "")
        if not qid or not label:
            return
        try:
            os.makedirs(ANSWER_DIR, exist_ok=True)
            path = os.path.join(ANSWER_DIR, "%s.json" % qid.replace("/", "_"))
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"id": qid, "selected": [str(label)],
                           "at": int(time.time() * 1000)}, f, ensure_ascii=False)
            os.replace(tmp, path)      # 原子落盘：Host 侧不会读到半截文件
            # 点了就落一行：出问题时能确认「窗真的写了文件」，把问题定位到 Host 那半边
            log("question-answer", qid, label, path)
            # 和审批同理：Host 摘掉这条提问有几百毫秒延迟，记下来免得按钮复活
            self.answered[qid] = time.time()
            cut = time.time() - 120
            self.answered = {k: v for k, v in self.answered.items() if v >= cut}
        except Exception as e:
            log("写提问回答失败", e)
            return
        self.current_question = None
        for w in getattr(self, "opt_buttons", []):
            try:
                w.place_forget()
            except Exception:
                pass
        self.sig = None
        self.apply()

    def _mini_button(self, kind, cx, cy, handler, active=None):
        size = 18
        cv = tk.Canvas(self.root, width=size, height=size, bg=PAPER_HI,
                       highlightthickness=0, bd=0)
        cv.place(x=cx - size // 2, y=cy - size // 2)
        mid = size // 2
        r = 3
        if kind == "close":
            marks = [cv.create_line(mid - r, mid - r, mid + r, mid + r, fill=INK3, width=1),
                     cv.create_line(mid + r, mid - r, mid - r, mid + r, fill=INK3, width=1)]
        elif kind == "sub":
            marks = [cv.create_text(mid, mid + 1, text="子",
                                    fill=INK if active else INK3, font=self.f_micro_b)]
        else:
            marks = [cv.create_line(mid - 4, mid - 1, mid, mid + 3, fill=INK3, width=1),
                     cv.create_line(mid, mid + 3, mid + 4, mid - 1, fill=INK3, width=1)]
        cv.marks = marks

        def on_click(_e=None):
            # 延后一拍：避免在事件派发过程中重建整个画布
            self.root.after(1, handler)

        def hover(on):
            if kind == "sub":
                return
            for it in marks:
                cv.itemconfigure(it, fill=INK if on else INK3)

        cv.bind("<Button-1>", on_click)
        cv.bind("<Enter>", lambda e: hover(True))
        cv.bind("<Leave>", lambda e: hover(False))
        return cv

    def _sync_sub(self):
        """按钮颜色跟着开关走：开着是墨色，关着是灰。"""
        w = getattr(self, "btn_sub", None)
        if w is None:
            return
        for it in getattr(w, "marks", []):
            try:
                w.itemconfigure(it, fill=INK if self.show_sub else INK3)
            except Exception:
                pass

    # ── 位置 / 拖动 / 圆角 ──────────────────────────────────────────────────

    def _restore_pos(self):
        p = read_json(POS_FILE) or {}
        x = p.get("x")
        y = p.get("y")
        if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
            # 没存过位置：落在主屏右上
            ax, ay, aw, ah = work_area_at(0, 0)
            x, y = ax + aw - WIDTH - 24, ay + 72
        # 拖到哪块屏就留在哪块屏：只钳进**那块**显示器的工作区
        ax, ay, aw, ah = work_area_at(x, y)
        x = max(ax - WIDTH + 60, min(int(x), ax + aw - 60))
        y = max(ay, min(int(y), ay + ah - 60))
        self.pos["x"], self.pos["y"] = int(x), int(y)
        dock = p.get("dock")
        if dock in ("left", "right", "top", "bottom"):
            self.dock = dock
        debug("pos", self.pos, "dock", self.dock, "area", (ax, ay, aw, ah))

    def _save_pos(self):
        try:
            with open(POS_FILE, "w", encoding="utf-8") as f:
                json.dump({"x": self.pos["x"], "y": self.pos["y"], "dock": self.dock}, f)
        except Exception:
            pass

    def _place(self):
        if self.docked:
            debug("place 跳过：正贴在边上")
            return
        if self.pos["x"] is None:
            debug("place 跳过：还没位置")
            return
        h = max(56, int(self.content_h or 56))
        x, y = int(self.pos["x"]), int(self.pos["y"])
        # 吸边用「当前这块显示器」的边界；主屏之外的副屏坐标是负的，用主屏尺寸钳会被拉回去
        ax, ay, aw, ah = work_area_at(x + WIDTH / 2.0, y + h / 2.0)
        # 吸在某条边上时，那条边上的坐标由屏幕决定，不由拖出来的位置决定
        if self.dock == "right":
            x = ax + aw - WIDTH
        elif self.dock == "left":
            x = ax
        elif self.dock == "top":
            y = ay
        elif self.dock == "bottom":
            y = ay + ah - h
        # 尺寸和位置都没变就别再调 geometry 了：动画每 16ms 一次，这一步很贵
        same = (self.height == h and self.pos["x"] == x and self.pos["y"] == y
                and self.root.winfo_width() == WIDTH and self.root.winfo_height() == h)
        self.pos["x"], self.pos["y"] = x, y
        if same:
            return
        self.root.update_idletasks()
        self.height = h
        self.canvas.configure(width=WIDTH, height=h)
        self.root.geometry("%dx%d+%d+%d" % (WIDTH, h, x, y))
        self.root.update_idletasks()
        round_window(self.root, RADIUS)
        debug("place", WIDTH, h, x, y, "dock", self.dock, "->", self.root.geometry())

    # ── 贴边（网盘那种小把手） ──────────────────────────────────────────────

    def _pointer_inside(self):
        try:
            px, py = self.root.winfo_pointerxy()
            x, y = self.root.winfo_rootx(), self.root.winfo_rooty()
            w, h = self.root.winfo_width(), self.root.winfo_height()
            if w < 4 or h < 4:
                return False
            return x <= px < x + w and y <= py < y + h
        except Exception:
            return False

    def _strip_rect(self):
        """窄条的 (宽, 高, x, y)：竖着贴左右边，横着贴上下边。"""
        ax, ay, aw, ah = work_area_at(int(self.pos["x"] or 0) + WIDTH / 2.0,
                                      int(self.pos["y"] or 0))
        if self.dock in ("left", "right"):
            h = min(STRIP_H, max(96, int(self.content_h or STRIP_H)))
            y = int(self.pos["y"] or ay + 80)
            y = max(ay + 24, min(y, ay + ah - h - 24))
            x = ax if self.dock == "left" else ax + aw - STRIP_W
            return STRIP_W, h, x, y
        w = min(STRIP_BAR, WIDTH)
        x = int(self.pos["x"] or ax + 80)
        x = max(ax + 24, min(x, ax + aw - w - 24))
        y = ay if self.dock == "top" else ay + ah - STRIP_W
        return w, STRIP_W, x, y

    def _nearest_edge(self):
        x, y = int(self.pos["x"] or 0), int(self.pos["y"] or 0)
        h = max(56, int(self.content_h or 56))
        ax, ay, aw, ah = work_area_at(x + WIDTH / 2.0, y + h / 2.0)
        cx, cy = x + WIDTH / 2.0, y + h / 2.0
        cand = {"left": cx - ax, "right": ax + aw - cx,
                "top": cy - ay, "bottom": ay + ah - cy}
        return min(cand, key=cand.get)

    def _collapse_to_dock(self):
        if not self.dock:
            return
        self.docked = True
        for b in (getattr(self, "btn_collapse", None), getattr(self, "btn_close", None),
                  getattr(self, "btn_sub", None), getattr(self, "btn_allow", None),
                  getattr(self, "btn_deny", None)):
            if b is not None:
                try:
                    b.place_forget()
                except Exception:
                    pass
        w, h, x, y = self._strip_rect()
        self.pos["x"], self.pos["y"] = x, y
        self.canvas.configure(width=w, height=h)
        self.root.geometry("%dx%d+%d+%d" % (w, h, x, y))
        self.root.update_idletasks()
        round_window(self.root, STRIP_RADIUS)
        self.canvas.delete("paper")     # 纸面尺寸变了，重画
        self._render_strip()
        self._save_pos()
        self.shown = True
        debug("dock-collapse", self.dock, self.root.geometry())

    def _expand_from_dock(self):
        self.enter_job = None
        if not self.docked:
            return
        self._cancel_hover(self.hover_job)
        self.hover_job = None
        self.docked = False
        self.canvas.configure(width=WIDTH, height=60)
        self.canvas.delete("paper")     # 从 12px 宽把手回到整张卡，纸面要按新尺寸重画
        self.render()          # 卡片内容重排，末尾会按 dock 贴回屏幕边
        debug("dock-expand", self.dock, self.root.geometry())

    def _dock_here(self, edge):
        self.dock = edge
        if not self.docked:
            self._place()
        self._collapse_to_dock()

    def _on_enter(self, _e=None):
        self._cancel_hover(self.hover_job)
        self.hover_job = None
        if not self.docked or self.enter_job:
            return
        # 擦着边扫过去不算，停一下才展开
        self.enter_job = self.root.after(HOVER_IN_MS, self._expand_from_dock)

    def _on_leave(self, _e=None):
        self._cancel_hover(self.enter_job)
        self.enter_job = None
        if not self.dock or self.docked:
            return
        self._cancel_hover(self.hover_job)
        self.hover_job = self.root.after(HOVER_OUT_MS, self._maybe_collapse)

    def _cancel_hover(self, job):
        if not job:
            return
        try:
            self.root.after_cancel(job)
        except Exception:
            pass

    def _maybe_collapse(self):
        self.hover_job = None
        if not self.dock or self.docked:
            return
        # 鼠标其实还在卡片上（比如在子控件按钮上）就别收
        if self._pointer_inside():
            self.hover_job = self.root.after(HOVER_OUT_MS, self._maybe_collapse)
            return
        self._collapse_to_dock()

    def _on_double(self, _e=None):
        if self.docked:
            self._expand_from_dock()
            return
        self._dock_here(self._nearest_edge())

    def _drag_start(self, e):
        if self.docked:
            return
        self.drag = (e.x_root, e.y_root, self.pos["x"], self.pos["y"])
        debug("drag-start", e.x_root, e.y_root, self.pos)

    def _drag_move(self, e):
        if not self.drag:
            return
        sx, sy, ox, oy = self.drag
        self.dock = None       # 一拖就脱离吸附
        self.pos["x"] = int(ox + (e.x_root - sx))
        self.pos["y"] = int(oy + (e.y_root - sy))
        self.root.geometry("+%d+%d" % (self.pos["x"], self.pos["y"]))
        debug("drag-move", self.pos)

    def _drag_end(self, e=None):
        if not self.drag:
            return
        self.drag = None
        x, y = int(self.pos["x"]), int(self.pos["y"])
        h = max(56, int(self.content_h or 56))
        ax, ay, aw, ah = work_area_at(x + WIDTH / 2.0, y + h / 2.0)
        dock = None
        if x <= ax + DOCK_SNAP:
            dock = "left"
        elif x + WIDTH >= ax + aw - DOCK_SNAP:
            dock = "right"
        elif y <= ay + DOCK_SNAP:
            dock = "top"
        elif y + h >= ay + ah - DOCK_SNAP:
            dock = "bottom"
        self.dock = dock
        debug("drag-end", self.pos, "dock", self.dock)
        if dock:
            self._collapse_to_dock()
        else:
            self._save_pos()
            self._place()

    # ── 交互 ────────────────────────────────────────────────────────────────

    def dismiss(self):
        try:
            with open(DISMISSED, "w", encoding="utf-8") as f:
                f.write(str(int(time.time())))
        except Exception:
            pass
        # 不在鼠标回调里直接销毁解释器（Tk 在回调中销毁窗口容易崩），下一拍再关
        try:
            self.root.after(10, self.shutdown)
        except Exception:
            self.shutdown()

    def toggle_collapse(self):
        if self.docked:
            return
        self.collapsed = not self.collapsed
        self.render()
        if self.shown:
            self._place()

    def shutdown(self):
        if self.destroyed:
            return
        self.destroyed = True
        try:
            self.root.destroy()
        except Exception:
            pass

    # ── 心跳 ────────────────────────────────────────────────────────────────

    def beat(self):
        if self.destroyed:
            return
        touch(WIN_HB)
        try:
            self.last_host_hb = os.path.getmtime(HOST_HB)
        except Exception:
            pass
        if time.time() - self.last_host_hb > HOST_STALE:
            # DSH 已经退出，窗没必要还挂着
            self.shutdown()
            return
        self.root.after(1000, self.beat)

    # ── 读快照 ──────────────────────────────────────────────────────────────

    def poll(self):
        if self.destroyed:
            return
        snap = read_json(STATE)
        if isinstance(snap, dict) and isinstance(snap.get("rows"), list):
            self.snap = snap
            self.apply()
        self.root.after(POLL_MS, self.poll)

    def apply(self):
        rows = [r for r in self.snap.get("rows", []) if isinstance(r, dict) and r.get("id")]
        if not self.show_sub:
            # 关掉子任务后只剩顶层会话：子代理行和后台命令行都收起来，
            # 计数也只算会话，免得「已完成」里混着 pwsh 之类的小任务。
            rows = [r for r in rows if not r.get("sub") and r.get("kind") == "session"]

        self._watch_done(rows)

        # 动画进行中先不重排，等这一拍走完再对齐快照
        if self.anim_job is not None:
            return

        # 审批出现/消失也要算结构变化，否则新挂起的审批不会把那对按钮画出来
        sig = tuple((r.get("id"), r.get("status"), r.get("title"), r.get("kind"),
                     ((r.get("approval") or {}).get("id")),
                     ((r.get("question") or {}).get("id")),
                     tuple((r.get("question") or {}).get("options") or ()))
                    for r in rows)
        structural = sig != self.sig
        if structural:
            gone = [r for r in self.rows
                    if r.get("id") not in {x.get("id") for x in rows}]
            self.sig = sig
            if gone and self.shown and not self.collapsed:
                # 有行要消失：先让它往左划走，下面的行往上顶，最后再重排
                self._slide_out(gone[0], rows)
            else:
                self.rows = rows
                self.render()

        self.update_live()

        # 常态显示：没有任务也挂在屏幕上，只把内容换成「0 个任务在跑」。
        if not self.shown:
            self.show()

    # ── 行的离场动画 ────────────────────────────────────────────────────────

    def _slide_out(self, gone_row, rows):
        """让消失的那一行往左划走、逐渐褪色，它下面的行同时往上顶。

        实现上**不重画行**，而是移动已经画好的 item：每帧 delete + 重建整块行，
        在 DWM 合成的窗口上会看到擦除/重绘的闪；move 只改坐标，画面是连续的。
        """
        rid = gone_row.get("id")
        info = self.items.get(rid) or {}
        gh = float(info.get("h", 76))
        old_ids = [r.get("id") for r in self.rows]
        try:
            idx = old_ids.index(rid)
        except ValueError:
            idx = 0
        below = [k for k in old_ids[idx + 1:] if k in self.items]
        c = self.canvas
        gone_items = list(c.find_withtag("row:%s" % rid))
        if not gone_items:
            # 没找到这一行的 item（比如刚重排过），直接跳到终态
            self.rows = rows
            self.render()
            return

        for k in below:
            c.addtag_withtag("rise", "row:%s" % k)
        c.addtag_withtag("rise", "foot")
        c.addtag_withtag("gone", "row:%s" % rid)
        self.items.pop(rid, None)
        self.rows = rows

        # 记下幽灵行的原始颜色，褪色时从原色往纸色混，避免逐帧互相污染
        cols = []
        for iid in gone_items:
            for opt in ("fill", "outline"):
                try:
                    v = c.itemcget(iid, opt)
                except Exception:
                    continue
                if isinstance(v, str) and len(v) == 7 and v.startswith("#"):
                    cols.append((iid, opt, v))

        steps = ROW_SLIDE_STEPS
        st = {"dx": 0.0, "dy": 0.0}
        self.ghost = {"h": gh, "h_total": self.content_h}

        def frame(step):
            if self.destroyed:
                return
            if step > steps:
                c.delete("gone")
                self.ghost = None
                self.anim_job = None
                self.render()
                return
            t = step / float(steps)
            # 前 12% 顿一下再走，之后 ease-out（1-(1-x)^3）：起步快、收尾缓
            ease = 0.0 if t < 0.12 else 1.0 - (1.0 - (t - 0.12) / 0.88) ** 3
            # 起点先往左让 24px，别让幽灵行和顶上来的那行文字叠在一起
            want_dx = -(24 + (WIDTH + 60) * ease)
            want_dy = gh * ease
            dx, dy = want_dx - st["dx"], want_dy - st["dy"]
            st["dx"], st["dy"] = want_dx, want_dy
            if dx:
                c.move("gone", dx, 0)
            if dy:
                c.move("rise", 0, -dy)
                for k in below:
                    it = self.items.get(k)
                    if it:
                        # 条形填充是按 items[k]["cy"] 定位的，这里必须同步，
                        # 否则每 60ms 的 draw_bars() 会把进度条拽回旧位置 —— 那才是「进度条闪」
                        it["cy"] = it.get("cy", 0) - dy
            f = min(1.0, 0.18 + ease * 1.5)
            if f > 0.02:
                for iid, opt, v in cols:
                    try:
                        c.itemconfigure(iid, **{opt: blend(v, PAPER, f)})
                    except Exception:
                        pass
            if step % 3 == 0:
                debug("anim step", step, "dx", round(st["dx"], 1), "dy", round(st["dy"], 1))
            self.anim_job = self.root.after(ROW_SLIDE_STEP_MS, frame, step + 1)

        self.anim_job = self.root.after(ROW_SLIDE_STEP_MS, frame, 1)

    def _toast_ok(self, row):
        """该不该为这一行弹提示：关掉子任务反馈后，只报「整个会话」的完成。"""
        kind = row.get("kind") or ("sub" if row.get("sub") else "session")
        if not self.show_sub:
            return kind == "session"
        return True

    def _watch_done(self, rows):
        """比对上一拍的状态：running → done/error 就弹一次完成提示。"""
        prev = self.prev_status
        cur = {}
        for r in rows:
            rid = r.get("id")
            st = r.get("status")
            cur[rid] = st
            if prev.get(rid) == "running" and st in ("done", "error") and self._toast_ok(r):
                self._notify(r)
        self.prev_status = cur

    # ── 完成提示条 ──────────────────────────────────────────────────────────

    def _popup_menu(self, event):
        try:
            self.menu.tk_popup(event.x_root, event.y_root)
        finally:
            try:
                self.menu.grab_release()
            except Exception:
                pass

    def _toggle_sub(self):
        # 按钮点击与右键菜单都走这里：先以按钮按下的意图为准，再同步菜单勾选
        self.show_sub = not self.show_sub
        try:
            self.var_sub.set(self.show_sub)
        except Exception:
            pass
        self.prefs["showSub"] = self.show_sub
        try:
            with open(PREFS_FILE, "w", encoding="utf-8") as f:
                json.dump(self.prefs, f)
        except Exception:
            pass
        self._sync_sub()
        # 立刻按新设置重排一次
        self.sig = None
        self.apply()

    def _toast_xy(self, rank=0):
        """提示条栈的**底行**落点（最贴近卡片的那一条）；再往上叠由 _layout_toasts 决定。"""
        try:
            x, y = self.root.winfo_rootx(), self.root.winfo_rooty()
            w, h = self.root.winfo_width(), self.root.winfo_height()
        except Exception:
            x, y, w, h = 0, 0, WIDTH, 100
        ax, ay, aw, ah = work_area_at(x + w / 2.0, y + h / 2.0)
        tx = x
        if self.dock == "right":
            tx = x + w - TOAST_W
        step = (TOAST_H + TOAST_GAP) * rank
        ty = y - TOAST_H - 8 - step
        if ty < ay + 8:
            ty = y + h + 8 + step
        tx = max(ax + 8, min(tx, ax + aw - TOAST_W - 8))
        ty = max(ay + 8, min(ty, ay + ah - TOAST_H - 8))
        return tx, ty

    def _layout_toasts(self, animate=True):
        """排提示条：新的一条永远在最下面那行，旧的被顶上去（排版逻辑在 ToastStack 里）。"""
        self.toasts.relayout(animate)

    def _notify(self, row):
        """完成一条就弹提示：会话走第 0 条（常驻到点掉），子任务/后台命令走第 1 条（自己走）。"""
        started = row.get("startedAt")
        finished = row.get("finishedAt")
        dur = fmt_dur(finished - started) if started and finished and finished >= started else ""
        if row.get("status") == "error":
            dur = dur or "出错"
        key = 1 if self._is_sub(row) else 0
        if key == 1:
            dur = (dur + " · ") if dur else ""
            dur += "子任务"
        self.toasts.notify(key, row, dur, row.get("title") or "任务")

    def _is_sub(self, row):
        return bool(row.get("sub")) or row.get("kind") in ("sub", "job")

    def _toast_click(self, key):
        """点提示条：把目标会话记进 jump.json（客户端插件会读它并切过去），再把应用拉到前台。"""
        row = (self.toasts.meta.get(key) or {}).get("row") or {}
        sid = str(row.get("id") or "")
        if sid.startswith("s:"):
            sid = sid[2:]
        try:
            payload = json.dumps({"id": sid, "at": int(time.time() * 1000)}, ensure_ascii=False)
            with open(JUMP_FILE, "w", encoding="utf-8") as fh:
                fh.write(payload)
            debug("toast-click", sid)
        except Exception:
            log("写 jump.json 失败", traceback.format_exc())
        self._focus_app()
        self.toasts.hide(key)

    def _hide_toast(self, slot=None):
        """不给 key 就全收（退出/重置时用）。"""
        if slot is None:
            self.toasts.hide_all()
        else:
            self.toasts.hide(slot)

    def _focus_app(self):
        """把 DSH 主窗口拉到前台（不改变它的内部导航）。"""
        try:
            import ctypes
            user32 = ctypes.windll.user32
            found = []

            @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
            def cb(hwnd, _):
                if not user32.IsWindowVisible(hwnd):
                    return True
                n = user32.GetWindowTextLengthW(hwnd)
                if n <= 0:
                    return True
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                title = buf.value or ""
                if ("DeepSeek Harness" in title and "task-hud" not in title
                        and "Microsoft" not in title and "和另外" not in title):
                    found.append(hwnd)
                    return False
                return True

            user32.EnumWindows(cb, 0)
            if found:
                hwnd = found[0]
                user32.ShowWindow(hwnd, 9)      # SW_RESTORE：最小化过也能拉回来
                # Windows 默认不允许后台进程抢前台，先轻敲一下 Alt 骗过前台锁，
                # 否则 SetForegroundWindow 会静默失败（任务栏图标闪一下但窗口不上来）。
                VK_MENU = 0x12
                user32.keybd_event(VK_MENU, 0, 0, 0)
                ok = user32.SetForegroundWindow(hwnd)
                user32.keybd_event(VK_MENU, 0, 2, 0)
                debug("focus", "hwnd=%s ok=%s" % (hwnd, ok))
        except Exception:
            log("聚焦主窗失败", traceback.format_exc())

    def show(self):
        self.shown = True
        prev = None
        try:
            import ctypes
            prev = ctypes.windll.user32.GetForegroundWindow()
        except Exception:
            prev = None
        self.root.deiconify()
        # 顺序不能换：Windows 上对无边框窗口再设一次 -topmost 会把窗口位置打回 (0,0)，
        # 所以先置顶、再摆位置。
        try:
            self.root.attributes("-topmost", True)
        except Exception:
            pass
        self._place()
        try:
            self.root.lift()
        except Exception:
            pass
        # 别把焦点从用户正在打字的窗口抢走
        try:
            if prev:
                import ctypes
                ctypes.windll.user32.SetForegroundWindow(prev)
        except Exception:
            pass
        debug("show", self.root.geometry(), "viewable=" + str(self.root.winfo_viewable()))

    # ── 排版 ────────────────────────────────────────────────────────────────

    def ellipsize(self, text, font, maxpx):
        text = str(text or "")
        if font.measure(text) <= maxpx:
            return text
        lo, hi = 0, len(text)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if font.measure(text[:mid] + "…") <= maxpx:
                lo = mid
            else:
                hi = mid - 1
        return text[:lo] + "…" if lo else "…"

    def row_meta(self, row):
        """第二行文字：放得下就全给，放不下就从尾巴开始丢，只丢整段不截字。"""
        stage = row.get("stage") or ""
        dl = row.get("dl") or ""
        limit = WIDTH - 30 - 18
        if row.get("kind") == "job":
            bits = []
            if stage:
                bits.append(str(stage))
            if row.get("meta"):
                bits.append(str(row["meta"]))
            return " · ".join(bits), limit
        bits = ([str(dl)] if dl else []) + ([str(stage)] if stage else [])
        turn, step = row.get("turn") or 0, row.get("step") or 0
        tok = fmt_tok(row.get("tokensOut"))
        ctx = row.get("ctx") or {}
        ctx_bit = "上下文 %d%%" % round(float(ctx["pct"])) if ctx.get("pct") is not None else ""
        if not turn:
            parts = bits + ([str(row.get("dlSize"))] if row.get("dlSize") else [])
            return " · ".join(parts), limit
        step_bit = "轮 %d/步 %d" % (turn, step) if step else "轮 %d" % turn
        dl_size = str(row.get("dlSize") or "")
        # 从长到短试一遍：先全都给，再依次丢掉体积、轮步、token、上下文
        ladder = [
            [dl_size, step_bit, tok + " tok" if tok else "", ctx_bit],
            [step_bit, tok + " tok" if tok else "", ctx_bit],
            [step_bit, ctx_bit],
            [step_bit],
            [],
        ]
        text = " · ".join(bits)
        for extra in ladder:
            cand = " · ".join([p for p in bits + extra if p])
            if not cand:
                continue
            text = cand
            if self.f_meta.measure(cand) <= limit:
                break
        return text, limit

    def _paper(self, height=900, steps=72, width=None):
        """一层很淡的纸面渐变：顶部略亮、底部略暗，避免整块死白。

        只在第一次画；之后 render() 只删 "content" 标签的东西，纸面留着，
        动画帧里就不用反复重建这 73 个矩形了。
        """
        c = self.canvas
        w = width or WIDTH
        c.create_rectangle(0, 0, w, height, fill=PAPER, outline="", tags="paper")
        for i in range(steps):
            t = i / float(steps - 1)
            y0 = int(height * i / steps)
            y1 = int(height * (i + 1) / steps) + 1
            c.create_rectangle(0, y0, w, y1, fill=blend(PAPER_HI, PAPER_END, t),
                               outline="", tags="paper")

    def _edges(self, h, width=None):
        """上下各一条横梁，各嵌一截荧光短标（上面在左、下面在右），把卡片上下「收住」。
        梁本身用比纸面更白的一层，靠内侧一条发丝线跟纸面分开；
        Windows 那圈圆角描边会盖住最外 2px，所以都往里让开 2px。

        这些图形必须挂 `content` 标签：收起态的分支里没有统一的打标签收尾，
        漏掉的话每渲染一次就多留一对横梁，展开后就会在卡片中间看到多余的下边界。
        """
        w = width or WIDTH
        c = self.canvas
        mark = set(c.find_all())
        top = 2
        c.create_rectangle(2, top, w - 2, top + RAIL_H, fill=RAIL, outline="")
        c.create_line(2, top + RAIL_H, w - 2, top + RAIL_H, fill=RULE, width=1)
        c.create_rectangle(10, top + 3, 10 + RAIL_ACCENT, top + RAIL_H - 3, fill=LIME, outline="")
        bottom = h - 2 - RAIL_H
        if bottom > top + RAIL_H + 10:
            c.create_rectangle(2, bottom, w - 2, bottom + RAIL_H, fill=RAIL, outline="")
            c.create_line(2, bottom, w - 2, bottom, fill=RULE, width=1)
            c.create_rectangle(w - 10 - RAIL_ACCENT, bottom + 3,
                               w - 10, bottom + RAIL_H - 3, fill=LIME, outline="")
        for iid in c.find_all():
            if iid not in mark:
                c.addtag_withtag("content", iid)

    def _render_strip(self):
        """贴边收起后的窄把手：一小截荧光色标 + 三点，鼠标碰一下就展开。"""
        c = self.canvas
        c.delete("all")
        self.items = {}
        self.wait_tick = None
        w, h = (int(c.cget("width")), int(c.cget("height")))
        self._paper(height=h, steps=24, width=w)
        before = set(c.find_all())
        if self.dock in ("left", "right"):
            c.create_rectangle(w // 2 - 2, 12, w // 2 + 2, 38, fill=LIME, outline="")
            cy = h // 2
            for dy in (-8, 0, 8):
                c.create_line(3, cy + dy, w - 3, cy + dy, fill=INK3, width=1)
            c.create_rectangle(w // 2 - 2, h - 38, w // 2 + 2, h - 12, fill=LIME_DIM, outline="")
            edge_x = 0.5 if self.dock == "right" else w - 0.5
            c.create_line(edge_x, 0, edge_x, h, fill=EDGE, width=1)
        else:
            c.create_rectangle(12, h // 2 - 2, 38, h // 2 + 2, fill=LIME, outline="")
            cx = w // 2
            for dx in (-8, 0, 8):
                c.create_line(cx + dx, 3, cx + dx, h - 3, fill=INK3, width=1)
            c.create_rectangle(w - 38, h // 2 - 2, w - 12, h // 2 + 2, fill=LIME_DIM, outline="")
            edge_y = h - 0.5 if self.dock == "top" else 0.5
            c.create_line(0, edge_y, w, edge_y, fill=EDGE, width=1)
        self._edges(h, w)
        for iid in c.find_all():
            if iid not in before:
                c.addtag_withtag("content", iid)


    def render(self):
        if self.docked:
            self._render_strip()
            return
        c = self.canvas
        # 纸面只画一次，之后每帧只换 "content"，动画期间省下 70+ 个矩形的重绘
        if not c.find_withtag("paper"):
            self._paper()
        c.delete("content")
        # 动画帧画的行只挂了 rowpart（为了只重画行那一块），整块重画时得一起清掉，
        # 否则上一帧的行会留在画布上，和新画的重叠成「文字叠影」。
        c.delete("rowpart")
        c.delete("ghost")
        before = set(c.find_all())
        self.items = {}
        self.wait_tick = None
        # 每帧重排前清掉上一帧的审批/提问按钮落点；有审批行时 draw_row 会重新填
        self.approval_slots = []
        self.current_approval = None
        self.question_slots = []
        self.current_question = None
        rows = [] if self.collapsed else self.rows
        running = sum(1 for r in self.rows if r.get("status") == "running")
        done = len(self.rows) - running
        pad = 20

        # 顶部横梁之上不再放东西；内容从横梁下面开始
        y = 2 + RAIL_H + 12
        c.create_text(pad, y, anchor="nw", font=self.f_micro, fill=INK3,
                      text=track("DSH · TASK HUD"))
        state_txt = "LIVE" if running else ("DONE" if self.rows else "IDLE")
        c.create_text(WIDTH - pad - 42, y + 1, anchor="ne", font=self.f_micro_b,
                      fill=INK2 if running else INK3, text=track(state_txt))
        # 注意：_patch_buttons() 会 place() 子控件，那会把待重绘的队列冲刷出去；
        # 如果这时候整块内容还没画完（前面刚 delete 过），屏幕上就会看到一闪而空的卡片。
        # 所以它只能在 render() 的最后调用。

        # 主计数行：数字反白压在一个黑块上（片子里「黑底白字」的那种强调）
        y = 2 + RAIL_H + 34
        if running:
            big, tail = "%d" % running, "个任务在跑" + (" · %d 已完成" % done if done else "")
        elif self.rows:
            big, tail = "%d" % done, "个已完成"
        else:
            big, tail = "0", "个任务在跑"
        box_h = self.f_big.metrics("linespace")
        big_w = self.f_big.measure(big)
        if running:
            c.create_rectangle(pad - 6, y - 2, pad + big_w + 10, y + box_h + 2, fill=INK, outline="")
            c.create_text(pad, y, anchor="nw", font=self.f_big, fill=PAPER, text=big)
            base = y + self.f_big.metrics("ascent")
            c.create_text(pad + big_w + 20, base, anchor="sw", font=self.f_meta, fill=INK2, text=tail)
        else:
            c.create_text(pad, y, anchor="nw", font=self.f_big,
                          fill=INK3 if self.rows else INK2, text=big)
            base = y + self.f_big.metrics("ascent")
            c.create_text(pad + big_w + 10, base, anchor="sw", font=self.f_meta, fill=INK2, text=tail)

        # 标题下的一道极细黑线 + 右侧灰线（片子里的「标题压线」排版）
        y = base + 16
        c.create_line(pad, y, pad + 96, y, fill=INK, width=1)
        c.create_line(pad + 96, y, WIDTH - pad - 30, y, fill=RULE, width=1)

        if self.collapsed:
            # 只留抬头 + 计数行：数字已经把「有几个」说清楚了，不再重复一行 N TASKS
            y += 18
            y += RAIL_H + 10
            self.content_h = y
            self._edges(y)
            self._patch_buttons()
            self._place()
            return

        y += 14
        # 行太多（比如并行跑了一堆子代理）时按屏幕高度截断，别让窗长出屏幕
        ay, ah = work_area_at(self.pos["x"] or 0, self.pos["y"] or 0)[1::2]
        limit = ay + ah - (self.pos["y"] or 0) - 40
        hidden = 0
        self.rows_top = y
        before_rows = set(c.find_all())
        for i, row in enumerate(rows):
            if y + 76 > limit and i > 0:
                hidden = len(rows) - i
                break
            ny = self.draw_row(row, y, pad, last=(i == len(rows) - 1))
            y = ny

        for iid in c.find_all():
            if iid not in before_rows:
                c.addtag_withtag("rowpart", iid)

        if hidden:
            c.create_text(pad, y - 6, anchor="nw", font=self.f_micro, fill=INK3,
                          text=track("+%d MORE" % hidden))

        # 空闲态：卡片常驻，但不要空得发慌，给一行「等着呢」的微标签
        if not rows:
            y += 8
            c.create_text(pad, y, anchor="nw", font=self.f_micro, fill=INK3,
                          text=track("WAITING FOR A TASK"))
            self.wait_tick = c.create_rectangle(pad + 2, y + 16, pad + 12, y + 19,
                                                fill=LIME_DIM, outline="")
            y += 30

        # 底部：微标签脚注（横梁里已经有荧光色标，这里不再重复）
        # 划走动画期间脚注留在原位（否则会被顶上来的那一行压住），高度也不急着缩
        if self.ghost:
            y = max(y, self.ghost.get("h_total", 0) - (8 + 24 + RAIL_H + 10))
        y += 8
        foot = c.create_text(pad, y + 2, anchor="nw", font=self.f_micro, fill=INK3,
                             text=track("TASK HUD · V1.0"))
        # 脚注跟着「顶上来的行」一起走，动画期间才不会和行错位
        c.addtag_withtag("foot", foot)
        y += 24
        y += RAIL_H + 10
        self.content_h = y
        self._edges(y)

        # 这一帧新画的都归到 "content"，下一帧整体换掉（纸面留着不动）
        for iid in c.find_all():
            if iid not in before:
                c.addtag_withtag("content", iid)

        # 进度条刚创建时只有 2px 的占位段，真正的长度要等 draw_bars() 按数据摆；
        # 而 draw_bars() 原本只在 60ms 的 tick() 里跑 —— 于是每次整块重绘后，
        # 屏幕上会先出现一排短短的光标再弹回正常长度，看着就是「进度条闪一下」。
        # 所以这里立刻同步一次，让重绘的那一帧就已经是正确的长度。
        self.draw_bars()

        # 先摆按钮（会冲刷重绘队列）再调 _place()，保证被冲刷时画面已经完整
        self._patch_buttons()
        self._place()

    def _patch_buttons(self):
        """按钮是挂在 root 上的子控件，位置固定，渲染时顺手摆好并抬到最上层即可。"""
        size = 18
        for kind, w in (("collapse", getattr(self, "btn_collapse", None)),
                        ("close", getattr(self, "btn_close", None))):
            if w is None:
                continue
            cx = WIDTH - (40 if kind == "collapse" else 24)
            try:
                w.place(x=cx - size // 2, y=RAIL_H + 2)
                w.lift()
            except Exception:
                pass
        sub = getattr(self, "btn_sub", None)
        if sub is not None:
            try:
                sub.place(x=WIDTH - 26 - size // 2, y=SUB_BTN_Y - size // 2)
                sub.lift()
            except Exception:
                pass
        self._sync_sub()

        # 审批按钮：只有当前行挂着审批时才摆出来
        slots = {s[0]: s for s in (self.approval_slots or [])}
        for kind, w in (("ask-allow", getattr(self, "btn_allow", None)),
                        ("ask-deny", getattr(self, "btn_deny", None))):
            if w is None:
                continue
            s = slots.get(kind)
            try:
                if not s:
                    w.place_forget()
                    continue
                _, _label, x0, bw, cy, _aid = s
                bw_real, bh_real = w.want
                w.place(x=int(x0), y=int(cy - bh_real / 2.0))
                w.lift()
            except Exception:
                pass

        # 提问的选项按钮：每帧按 slots 重建（标签是 DSH 给的，长度不可预知，
        # 提前常驻一批反而会占着不用的控件）。多余的旧控件先收起来。
        slots_q = list(self.question_slots or [])
        pool = list(getattr(self, "opt_buttons", []))
        used = []
        for slot in slots_q:
            label, x0, y0, bw, qid = slot[:5]
            btn = None
            # 复用条件里带上宽度：同一标签换行后按钮尺寸变了，得重建
            for cand in pool:
                if (getattr(cand, "option", None) == label
                        and getattr(cand, "qid", None) == qid
                        and getattr(cand, "want", (0, 0))[0] == bw):
                    btn = cand
                    pool.remove(cand)
                    break
            if btn is None:
                btn = self._option_button(label, qid,
                                          primary=(label == slots_q[0][0]), width=bw)
            used.append(btn)
            try:
                btn.place(x=int(x0), y=int(y0))
                btn.lift()
            except Exception:
                pass
        # 本帧没用上的旧按钮收起来，留在池子里下次复用
        for btn in pool:
            try:
                btn.place_forget()
            except Exception:
                pass
        self.opt_buttons = used + pool

    def draw_row(self, row, y, pad, last):
        c = self.canvas
        mark_set = set(c.find_all())
        status = row.get("status")
        bar = row.get("bar") or {}
        mode = bar.get("mode")
        if mode == "aborted":
            mark, mcol = "abort", WARN
        elif status == "running":
            mark, mcol = "run", LIME
        elif status == "error":
            mark, mcol = "err", ERR
        else:
            mark, mcol = "done", DONE

        bar_w = WIDTH - pad - 16 - 14

        # 方形状态标（瑞士网格里那种小方块，比方点更贴片子的气质）
        sq = c.create_rectangle(pad, y + 4, pad + 7, y + 11, fill=mcol, outline="")
        if mark == "done":
            # 完成的用「空心方框」，跟运行中的实心块拉开层次
            c.itemconfigure(sq, fill=PAPER, outline=mcol, width=1)

        # 右侧时长
        now = time.time() * 1000
        started, finished = row.get("startedAt"), row.get("finishedAt")
        if status == "running" and started:
            dur, dcol = fmt_dur(now - started), INK2
        elif finished and started:
            dur, dcol = fmt_dur(finished - started), INK3
        else:
            dur, dcol = "", INK3
        num = c.create_text(WIDTH - pad - 14, y + 3, anchor="ne", font=self.f_num, fill=dcol, text=dur)

        # 标题
        room = WIDTH - pad - 16 - 14 - (self.f_num.measure(dur) + 10) - 14
        title = c.create_text(pad + 14, y + 2, anchor="nw", font=self.f_title,
                              fill=INK if status == "running" else (INK2 if status == "done" else ERR),
                              text=self.ellipsize(row.get("title") or "", self.f_title, room))

        # 第二行
        meta_text, limit = self.row_meta(row)
        y2 = y + 3 + self.f_title.metrics("linespace")
        meta = c.create_text(pad + 14, y2, anchor="nw", font=self.f_meta, fill=META,
                             text=self.ellipsize(meta_text, self.f_meta, limit))

        # 审批挂起时，第二行右侧换成「拒绝 / 批准」两个开关；
        # 因为按钮是子控件、必须绝对定位，这里先把它的落点记下来，
        # 等 render() 末尾的 _patch_buttons() 统一 place。
        # 一对按钮只服务一条行：多条同时挂起时，先来先得，其余行照常显示第二行。
        ap = row.get("approval")
        if ap and ap.get("id") and not self.approval_slots \
                and str(ap.get("id")) not in self.decided:
            btn_y = y2 + self.f_meta.metrics("linespace") / 2.0
            ax1 = WIDTH - pad - 8
            apx = []
            for kind, label in (("ask-allow", "批准"), ("ask-deny", "拒绝")):
                bw = self.f_btn.measure(label) + 16
                apx.append((kind, label, ax1 - bw, bw, btn_y, str(ap.get("id"))))
                ax1 -= bw + 6
            # 第二行让开按钮，别被压在底下：从尾巴一段一段丢，
            # 只丢整段（「· 上下文 9%」整条消失），不把最后一段截成半个词
            ap_room = (ax1 + 6) - (pad + 14) - 4
            if self.f_meta.measure(meta_text) > ap_room:
                segs = [s for s in meta_text.split(" · ") if s]
                while len(segs) > 1 and self.f_meta.measure(" · ".join(segs)) > ap_room:
                    segs.pop()
                c.itemconfigure(meta, text=self.ellipsize(" · ".join(segs) or meta_text,
                                                          self.f_meta, max(20, ap_room)))
            self.approval_slots = apx
            self.current_approval = {"id": str(ap.get("id")),
                                     "tool": ap.get("tool") or ""}

        # 扁平椭圆进度条：轨道 + 填充都是圆头粗线，填充条在 tick 里动画
        by = y2 + self.f_meta.metrics("linespace") + 8
        cy = by + BAR_H / 2.0
        bx0 = pad + 14 + BAR_H / 2.0
        bx1 = pad + 14 + bar_w - BAR_H / 2.0
        c.create_line(bx0, cy, bx1, cy, fill=TRACK, width=BAR_H, capstyle="round")
        fill = c.create_line(bx0, cy, bx0 + 2, cy, fill=LIME, width=BAR_H, capstyle="round")

        bottom = by + BAR_H

        # 提问：单独占一块（问题原文 + 一排可点选项），比审批那对开关更需要地方。
        # 一条会话同时只画一次，先来先得；点完写 answer/<id>.json。
        q = row.get("question")
        if q and q.get("id") and not self.question_slots  \
                and str(q.get("id")) not in self.answered  \
                and q.get("options"):
            bottom = self.draw_question(row, q, bottom, pad)

        if not last:
            c.create_line(pad, bottom + 10, WIDTH - pad, bottom + 10, fill=RULE_SOFT, width=1)

        self.items[row.get("id")] = {
            "sq": sq, "title": title, "num": num, "dur": dur, "dcol": dcol,
            "meta": meta, "fill": fill, "by": by, "cy": cy, "x0": bx0, "bw": bx1 - bx0,
            "mark": mark, "data": row, "status": status, "meta_text": meta_text, "limit": limit,
            "y": y, "h": bottom + 22 - y,
        }
        # 记下这一行由哪些 item 组成：划走动画靠整组 move 完成，不重画
        row_tag = "row:%s" % row.get("id")
        for iid in c.find_all():
            if iid not in mark_set:
                c.addtag_withtag(row_tag, iid)
        return bottom + 22

    @staticmethod
    def rrect(canvas, x0, y0, x1, y1, color):
        x0, y0, x1, y1 = float(x0), float(y0), float(x1), float(y1)
        if x1 - x0 < 1:
            return
        r = min(1.5, (y1 - y0) / 2.0, (x1 - x0) / 2.0)
        canvas.create_rectangle(x0 + r, y0, x1 - r, y1, fill=color, outline="")
        canvas.create_rectangle(x0, y0 + r, x1, y1 - r, fill=color, outline="")
        canvas.create_oval(x0, y0, x0 + 2 * r, y1, fill=color, outline="")
        canvas.create_oval(x1 - 2 * r, y0, x1, y1, fill=color, outline="")

    def draw_question(self, row, q, top, pad):
        """画一条待回答的提问：问题原文（可换行）+ **每行一个选项**，返回新的 bottom。

        选项竖着排，一个占一行：横排时只要标签长一点就会挤成一团，
        而且中文标签没法靠空格断行，读起来很费劲。太长的标签在按钮内部折行。
        落点先记进 question_slots，由 render() 末尾的 _patch_buttons() 统一 place。
        """
        c = self.canvas
        qid = str(q.get("id"))
        y = top + 10
        room = WIDTH - pad - 14 - 8
        label = q.get("question") or "DSH 想问你一件事"
        # 问句本身也可能很长，按像素宽折行，不能只截断
        q_lines = wrap_text(label, self.f_meta, room)
        c.create_text(pad + 14, y, anchor="nw", font=self.f_meta, fill=INK,
                      text="\n".join(q_lines), justify="left")
        y += self.f_meta.metrics("linespace") * len(q_lines) + 7

        slots = []
        options = [str(o) for o in (q.get("options") or []) if str(o)][:6]
        # 按钮统一占满可用宽度，视觉上是一份整齐的选项列表
        btn_w = WIDTH - pad - 14 - 8
        for opt in options:
            bw = btn_w
            # 高度按折行后的行数算：这里先量一次，_patch_buttons 建出来的按钮会一样高
            inner = max(40, bw - 11 * 2)
            n_lines = len(wrap_text(opt, self.f_btn, inner))
            bh = self.f_btn.metrics("linespace") * n_lines + 9
            slots.append((opt, pad + 14, y, bw, qid, bh))
            y += bh + 5
        if q.get("askedCount", 1) > 1:
            c.create_text(pad + 14, y + 2, anchor="nw", font=self.f_micro, fill=INK3,
                          text=track("+%d MORE QUESTIONS" % (q["askedCount"] - 1)))
            y += 2 + self.f_micro.metrics("linespace")
        self.question_slots = slots
        self.current_question = {"id": qid, "question": label}
        return y + 8

    # ── 动画 ────────────────────────────────────────────────────────────────

    def update_live(self):
        """每秒刷一次时长文字；进度条每帧刷。"""
        # 运行中的小方标轻轻呼吸一下，让人一眼看出这块是活的
        alive = LIME if (self.frame_no // 14) % 2 == 0 else LIME_DIM
        for it in self.items.values():
            if it.get("mark") == "run":
                self.canvas.itemconfigure(it["sq"], fill=alive)
        if self.wait_tick:
            try:
                self.canvas.itemconfigure(self.wait_tick, fill=alive)
            except Exception:
                self.wait_tick = None
        sec = int(time.time())
        if sec != self.last_sec:
            self.last_sec = sec
            now = time.time() * 1000
            for it in self.items.values():
                row = it["data"]
                started, finished = row.get("startedAt"), row.get("finishedAt")
                if row.get("status") == "running" and started:
                    dur, dcol = fmt_dur(now - started), INK2
                elif finished and started:
                    dur, dcol = fmt_dur(finished - started), INK3
                else:
                    dur, dcol = "", INK3
                if dur != it["dur"] or dcol != it["dcol"]:
                    it["dur"], it["dcol"] = dur, dcol
                    if sec % 4 == 0 and self.anim_job is None:
                        self.render()
                        return
                    self.canvas.itemconfigure(it["num"], text=dur, fill=dcol)
        self.draw_bars()

    def draw_bars(self):
        c = self.canvas
        for it in self.items.values():
            data = it["data"]
            bar = data.get("bar") or {}
            mode, pct = bar.get("mode"), bar.get("pct")
            x0, x1, cy, bw = it["x0"], it["x0"] + it["bw"], it["cy"], it["bw"]
            if mode == "determinate" and pct is not None:
                p = max(0.0, min(100.0, float(pct)))
                col = LIME if p < 70 else (WARN if p < 90 else ERR)
                c.coords(it["fill"], x0, cy, x0 + max(2.0, bw * p / 100.0), cy)
                c.itemconfigure(it["fill"], fill=col)
            elif mode == "indeterminate":
                band = max(30.0, bw * 0.3)
                pos = (self.phase % 1.0) * (bw + band) - band
                a = x0 + max(0.0, pos)
                b = x0 + min(bw, pos + band)
                if b - a < 2:
                    b = a + 2
                c.coords(it["fill"], a, cy, b, cy)
                c.itemconfigure(it["fill"], fill=LIME_DIM)
            elif mode == "full":
                c.coords(it["fill"], x0, cy, x1, cy)
                c.itemconfigure(it["fill"], fill=DONE)
            elif mode == "aborted":
                c.coords(it["fill"], x0, cy, x0 + bw * 0.55, cy)
                c.itemconfigure(it["fill"], fill=WARN)
            elif mode == "error":
                c.coords(it["fill"], x0, cy, x1, cy)
                c.itemconfigure(it["fill"], fill=ERR)
            else:
                c.coords(it["fill"], x0, cy, x0, cy)

    def tick(self):
        if self.destroyed:
            return
        self.frame_no += 1
        self.phase += 0.011
        if self.frame_no % 20 == 0:
            debug("geo", self.root.geometry(), "shown=" + str(self.shown))
        if self.shown:
            self.update_live()
        self.root.after(TICK_MS, self.tick)


# ── Windows 圆角 ──────────────────────────────────────────────────────────────

def round_window(root, radius):
    """Win11 优先用 DWM 的圆角（自带抗锯齿和阴影）；不行就退回窗口区域裁剪。"""
    try:
        import ctypes
    except Exception:
        return
    try:
        hwnd = root.winfo_id()
        parent = ctypes.windll.user32.GetParent(hwnd)
        if parent:
            hwnd = parent
        pref = ctypes.c_int(2)  # DWMWCP_ROUND
        hr = ctypes.windll.dwmapi.DwmSetWindowAttribute(
            ctypes.c_void_p(hwnd), ctypes.c_int(33), ctypes.byref(pref), ctypes.sizeof(pref))
        if hr == 0:
            return
    except Exception:
        pass
    try:
        w, h = root.winfo_width(), root.winfo_height()
        if w < 4 or h < 4:
            return
        rgn = ctypes.windll.gdi32.CreateRoundRectRgn(0, 0, w + 1, h + 1, radius * 2, radius * 2)
        ctypes.windll.user32.SetWindowRgn(ctypes.c_void_p(hwnd), rgn, True)
    except Exception:
        pass


def enable_dpi_awareness():
    """让进程按**每块显示器各自的 DPI** 直接渲染。

    原来用的是 `SetProcessDpiAwareness(1)`（系统级）：进程只知道主屏的 DPI，
    窗口一旦被拖到另一块屏，DWM 就把整块窗当位图按下 96/主屏DPI 的比例缩放
    （404px 的卡片在 96dpi 副屏上变成 323px），字因此发虚。
    换成 per-monitor v2 后，窗口在每块屏上都按真实像素画，字是清晰的。
    """
    try:
        import ctypes
    except Exception:
        return "none"
    # PER_MONITOR_AWARE_V2 = -4；必须赶在 Tk 建窗之前设
    try:
        if ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
            return "per-monitor-v2"
    except Exception:
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)   # PER_MONITOR_DPI_AWARE
        return "per-monitor"
    except Exception:
        pass
    try:
        ctypes.windll.user32.SetProcessDPIAware()        # 系统级，只能算兜底
        return "system"
    except Exception:
        return "none"


def boost_timer_resolution():
    """把系统定时器精度提到 1ms，Windows 上 `after(16)` 才会真的 ~16ms（默认 15.6ms 粒度）。"""
    try:
        import ctypes
        ctypes.windll.winmm.timeBeginPeriod(1)
        return True
    except Exception:
        return False


def main():
    enable_dpi_awareness()
    boost_timer_resolution()
    # 起来就先记一行：多个旧窗同时在跑时，日志时间戳能看出是哪一个在干活
    log("window-start pid=%d dir=%s ver=1.0" % (os.getpid(), DIR))
    root = tk.Tk()
    root.title("dsh-task-hud")

    def log_tk_exc(exc, val, tb):
        import traceback
        log("tk 回调异常:", "".join(traceback.format_exception(exc, val, tb)))

    root.report_callback_exception = log_tk_exc
    try:
        Hud(root)
        debug("start", "dir=" + DIR, "python=" + sys.executable)
        root.mainloop()
        debug("mainloop 结束")
    except BaseException:
        import traceback
        log("崩溃:", traceback.format_exc())
        raise
    finally:
        try:
            import ctypes
            ctypes.windll.winmm.timeEndPeriod(1)
        except Exception:
            pass


if __name__ == "__main__":
    main()
