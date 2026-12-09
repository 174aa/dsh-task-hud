# -*- coding: utf-8 -*-
"""离线自测：提问在窗上画得出来、点得下去。

只验窗这一侧：
1. 快照里带 question 时，会生成选项按钮落点（question_slots 有落点，每个选项一个）；
2. 点一下会把选中的标签写进 answer/<questionId>.json，内容合法；
3. 点完按钮收起来，不会让人重复点；
4. 没有选项的提问不画按钮。

跑法：python _test_question.py
"""
import json
import os
import shutil
import sys
import time

TMP = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".test-tmp", "qwin")
shutil.rmtree(TMP, ignore_errors=True)
os.makedirs(TMP, exist_ok=True)
sys.argv = [sys.argv[0], TMP]

# 脚本在 test/ 子目录，把插件根目录加进 sys.path 才能 import window
TO_PLUGIN_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if TO_PLUGIN_ROOT not in sys.path:
    sys.path.insert(0, TO_PLUGIN_ROOT)

import window as W   # noqa: E402

ok = []
bad = []


def check(name, cond, extra=""):
    (ok if cond else bad).append(name + (" " + str(extra) if extra and not cond else ""))


def write_state(rows, counts=None):
    snap = {"v": 2, "ts": int(time.time() * 1000),
            "counts": counts or {"running": len(rows), "done": 0, "waiting": 0},
            "rows": rows}
    with open(W.STATE, "w", encoding="utf-8") as f:
        json.dump(snap, f, ensure_ascii=False)


def row_with_question(qid="q-1", options=None):
    return {
        "id": "s:session-qqqq",
        "kind": "session",
        "title": "测试会话",
        "stage": "等你的回答 · 选择方式",
        "status": "running",
        "startedAt": int(time.time() * 1000) - 5000,
        "finishedAt": None,
        "turn": 1,
        "step": 2,
        "tokensOut": 100,
        "ctx": {"used": 1000, "window": 200000, "pct": 0.5},
        "bar": {"mode": "determinate", "pct": 0.5},
        "sub": False,
        "approval": None,
        "question": {
            "id": qid,
            "header": "选择方式",
            "question": "要我用哪种方式改这个插件？",
            "options": options if options is not None
            else ["直接改代码 (Recommended)", "先给方案", "只解释不动手"],
            "multiSelect": False,
            "askedCount": 1,
        },
    }


import tkinter as tk  # noqa: E402

W.enable_dpi_awareness()
root = tk.Tk()
root.withdraw()
hud = W.Hud(root)

write_state([row_with_question()])
root.update()
hud.poll()
root.update()
hud.render()
root.update()

slots = list(hud.question_slots or [])
check("问了就有选项落点", len(slots) == 3, slots)
check("每个落点带选项标签", [s[0] for s in slots][:1] == ["直接改代码 (Recommended)"])
check("落点带问题 id", all(s[4] == "q-1" for s in slots))
check("current_question 指到这条提问",
      (hud.current_question or {}).get("id") == "q-1", hud.current_question)
check("选项按钮的 x 都在窗内", all(0 <= s[1] < W.WIDTH for s in slots), slots)
check("选项按钮的 y 都在窗内", all(0 <= s[2] < max(400, hud.content_h) for s in slots))
check("生成了选项子控件", len(hud.opt_buttons) >= 3, len(hud.opt_buttons))

# 每行一个选项：竖直排列（同一 x，y 递增且不重叠）
check("选项纵向排列（同一 x）", len({s[1] for s in slots}) == 1, [s[1] for s in slots])
ys = [(s[2], s[2] + s[5]) for s in slots]
overlap = any(ys[i][1] > ys[i + 1][0] for i in range(len(ys) - 1))
check("选项行之间不重叠", not overlap, ys)
check("选项按钮占满可用宽度", all(s[3] > W.WIDTH * 0.8 for s in slots), [s[3] for s in slots])

# 点第二个选项
target = slots[1][0]
hud._answer_question("q-1", target)
root.update()
f = os.path.join(W.ANSWER_DIR, "q-1.json")
check("回答文件落在 answer/", os.path.exists(f), f)
body = json.load(open(f, encoding="utf-8")) if os.path.exists(f) else {}
check("回答内容 id 正确", body.get("id") == "q-1", body)
check("回答内容是选中的标签", body.get("selected") == [target], body)
check("点完把按钮收起来了", len(hud.opt_buttons) == 0 or
      all(not b.winfo_ismapped() for b in hud.opt_buttons))
check("点完 current_question 清空", hud.current_question is None)

# 已答过的 id 不该再画
hud.render()
root.update()
check("已答过的提问不再画按钮", not hud.question_slots)

# 没有选项的提问不画
hud.answered = {}
write_state([row_with_question(qid="q-2", options=[])])
hud.poll()
root.update()
hud.render()
root.update()
check("无选项时不画按钮", not hud.question_slots)

# 关掉这个开关也不该画
write_state([row_with_question(qid="q-3")])
hud.poll()
root.update()
hud.render()
root.update()
check("有选项时又画回来了", len(hud.question_slots) == 3, hud.question_slots)

# 长选项必须折行：一个长句子塞进一个按钮，按钮会变高而不是被截断
LONG = ("先给你一份完整的改造方案，把审批、提问、副屏缩放和版本号四件事分开做，"
        "每改完一件就让你确认一次，再继续下一件")
hud.answered = {}
write_state([row_with_question(qid="q-long", options=[LONG, "短选项"])])
hud.poll()
root.update()
hud.render()
root.update()
long_slots = list(hud.question_slots or [])
check("长选项有两个落点", len(long_slots) == 2, long_slots)
if long_slots:
    short_h = long_slots[1][5]
    long_h = long_slots[0][5]
    check("长选项按钮比短的高（说明折行了）", long_h > short_h, (long_h, short_h))
    line_h = hud.f_btn.metrics("linespace")
    expect_lines = len(W.wrap_text(LONG, hud.f_btn, W.WIDTH - 40 - 11 * 2))
    check("长选项折成多行", expect_lines >= 2, expect_lines)
    check("按钮高度与行数匹配", long_h == line_h * expect_lines + 9, (long_h, line_h, expect_lines))
    for b in hud.opt_buttons:
        if b.option == LONG:
            check("长按钮有折行文字", "\n" in b.itemcget(b.label, "text"),
                  b.itemcget(b.label, "text"))

# wrap_text 单元自测：中文按字符折、英文不劈词
small = hud.f_micro
got = W.wrap_text("一二三四五六七八九十", small, 30)
check("中文按字符折行", len(got) >= 2 and all(W.WIDTH > 0 for _ in got), got)
check("折行后不丢字", "".join(got).replace(" ", "") == "一二三四五六七八九十", got)
got_en = W.wrap_text("alpha beta gamma delta", small, 40)
check("英文折行不丢词", " ".join(got_en).split() == ["alpha", "beta", "gamma", "delta"], got_en)

# ── 真点击回归：必须走按钮自己的事件，而不是直接调 _answer_question ──────────
# 之前 <ButtonPress-1> 没加 add="+"，把 <Button-1> 的 on_click 覆盖掉了，
# 按钮看得见、能变色，但点了完全没反应。这里用真实事件把那条链走一遍。
f3 = os.path.join(W.ANSWER_DIR, "q-3.json")
if os.path.exists(f3):
    os.remove(f3)
btn = next((b for b in hud.opt_buttons if b.qid == "q-3"), None)
check("找到 q-3 的选项按钮", btn is not None)
if btn is not None:
    cx, cy = btn.winfo_width() // 2, btn.winfo_height() // 2
    btn.event_generate("<ButtonPress-1>", x=cx, y=cy, when="now")
    btn.event_generate("<ButtonRelease-1>", x=cx, y=cy, when="now")
    root.update()
    time.sleep(0.25)
    root.update()
check("真点击能写出回答文件", os.path.exists(f3), f3)
if os.path.exists(f3):
    clicked = json.load(open(f3, encoding="utf-8"))
    check("真点击写的是这个按钮的标签", clicked.get("selected") == [btn.option], clicked)

# 审批按钮同理：它是同一套绑定代码，必须也验一遍真点击
hud.answered = {}
approval_row = {
    "id": "s:session-appr", "kind": "session", "title": "审批真点击", "stage": "等你批准 · 工具",
    "status": "running", "startedAt": int(time.time() * 1000) - 5000, "finishedAt": None,
    "turn": 1, "step": 1, "tokensOut": 10,
    "ctx": {"used": 100, "window": 100000, "pct": 0.1},
    "bar": {"mode": "determinate", "pct": 0.1}, "sub": False, "question": None,
    "approval": {"id": "ap-real", "tool": "bash", "summary": "跑个命令"},
}
write_state([approval_row])
hud.poll()
root.update()
hud.render()
root.update()
fa = os.path.join(W.DECIDE_DIR, "ap-real.json")
if os.path.exists(fa):
    os.remove(fa)
if hud.approval_slots:
    _, label, x0, bw, cy, _aid = hud.approval_slots[0]
    target_btn = next((w for w in (hud.btn_allow, hud.btn_deny)
                       if w.winfo_ismapped() and w.decision == "allow"), None)
    check("找到批准按钮", target_btn is not None)
    if target_btn is not None:
        bx, by = target_btn.winfo_width() // 2, target_btn.winfo_height() // 2
        target_btn.event_generate("<ButtonPress-1>", x=bx, y=by, when="now")
        target_btn.event_generate("<ButtonRelease-1>", x=bx, y=by, when="now")
        root.update()
        time.sleep(0.25)
        root.update()
    check("审批真点击能写出决定文件", os.path.exists(fa), fa)

root.destroy()

print()
for n in ok:
    print("  ✓", n)
if bad:
    print()
    for n in bad:
        print("  ✗", n)
    sys.exit(1)
print("\n通过 %d 项" % len(ok))
