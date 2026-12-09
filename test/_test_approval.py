# -*- coding: utf-8 -*-
"""离线自测：不接 DSH，只验窗这一侧的三件事。

1. 有审批的快照能画出「批准 / 拒绝」两个按钮（approval_slots 有落点）；
2. 点一下会把决定写进 decide/<id>.json，且文件内容合法；
3. 位置钳制落在副屏时不会被拉回主屏（多显示器逻辑）。

跑法：python _test_approval.py
"""
import json
import os
import shutil
import sys
import tempfile
import time

TMP = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".test-tmp")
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
    snap = {"v": 1, "ts": int(time.time() * 1000),
            "counts": counts or {"running": len(rows), "done": 0, "waiting": 0},
            "rows": rows}
    with open(W.STATE, "w", encoding="utf-8") as f:
        json.dump(snap, f)


def row_with_approval(aid="ap-1"):
    return {
        "id": "s:test-session",
        "kind": "session",
        "title": "会话名 · 测试",
        "firstLine": "",
        "stage": "等你批准 · ops_bash",
        "status": "running",
        "startedAt": time.time() * 1000 - 4000,
        "finishedAt": None,
        "turn": 1, "step": 3, "tokensOut": 1200,
        "ctx": {"used": 12000, "window": 100000, "pct": 12},
        "bar": {"mode": "determinate", "pct": 12},
        "dl": None, "dlSize": None, "sub": False,
        "approval": {"id": aid, "tool": "ops_bash", "summary": "rm -rf build"},
    }


root = W.tk.Tk()
root.withdraw()
hud = W.Hud(root)
root.update()

# ── 1. 审批按钮画出来了 ────────────────────────────────────────────────────
write_state([row_with_approval()], {"running": 1, "done": 0, "waiting": 1})
hud.poll()
root.update()
slots = hud.approval_slots or []
check("审批时生成两个按钮落点", len(slots) == 2, slots)
kinds = [s[0] for s in slots]
check("按钮是 拒绝/批准 一对", set(kinds) == {"ask-allow", "ask-deny"}, kinds)
check("落点带审批 id", all(s[5] == "ap-1" for s in slots), slots)
check("current_approval 指到那条审批", (hud.current_approval or {}).get("id") == "ap-1",
      hud.current_approval)
# 两个按钮都在窗宽之内
for s in slots:
    _, _l, x0, bw, _cy, _aid = s
    check("按钮落在窗内 (%s)" % s[0], 0 <= x0 and x0 + bw <= W.WIDTH, (x0, bw))
# 按钮子控件真的被摆出来了
check("btn_allow 已 place", bool(hud.btn_allow.winfo_manager() == "place"),
      hud.btn_allow.winfo_manager())
check("btn_deny 已 place", bool(hud.btn_deny.winfo_manager() == "place"),
      hud.btn_deny.winfo_manager())

# ── 2. 点「批准」写出决定文件 ──────────────────────────────────────────────
hud._answer_approval("allow")
files = [n for n in os.listdir(W.DECIDE_DIR)] if os.path.isdir(W.DECIDE_DIR) else []
check("决定文件落在 decide/", files == ["ap-1.json"], files)
if files:
    with open(os.path.join(W.DECIDE_DIR, "ap-1.json"), encoding="utf-8") as f:
        body = json.load(f)
    check("决定内容 id 正确", body.get("id") == "ap-1", body)
    check("决定内容是 allow", body.get("decision") == "allow", body)
check("点完把按钮收起来了", hud.btn_allow.winfo_manager() != "place",
      hud.btn_allow.winfo_manager())
check("点完 current_approval 清空", hud.current_approval is None, hud.current_approval)

# ── 3. 「拒绝」写 deny ─────────────────────────────────────────────────────
write_state([row_with_approval("ap-2")], {"running": 1, "done": 0, "waiting": 1})
hud.poll()
root.update()
hud._answer_approval("deny")
p = os.path.join(W.DECIDE_DIR, "ap-2.json")
with open(p, encoding="utf-8") as f:
    body2 = json.load(f)
check("拒绝写成 deny", body2.get("decision") == "deny", body2)

# ── 4. 没有审批时不该留着按钮 ─────────────────────────────────────────────
write_state([{k: v for k, v in row_with_approval().items() if k != "approval"}],
            {"running": 1, "done": 0, "waiting": 0})
hud.poll()
root.update()
check("无审批时清空落点", not (hud.approval_slots or []), hud.approval_slots)

# ── 5. 多显示器钳制 ───────────────────────────────────────────────────────
mons = W._enum_monitors()
print("检测到的显示器:", mons)
check("枚举到至少一块显示器", len(mons) >= 1, mons)
if len(mons) >= 2:
    ax, ay, aw, ah = mons[1]
    cx, cy = ax + 200, ay + 200
    check("副屏上的点归属正确", W.work_area_at(cx, cy) == (ax, ay, aw, ah),
          (W.work_area_at(cx, cy), (ax, ay, aw, ah)))
    nx, ny = W.clamp_rect(cx, cy, W.WIDTH, 120)
    check("副屏坐标没被拉回主屏", ax <= nx <= ax + aw - W.WIDTH, (nx, ay, aw))
# 存了副屏位置后 restore 也应留在副屏
if len(mons) >= 2:
    ax, ay, aw, ah = mons[1]
    with open(W.POS_FILE, "w", encoding="utf-8") as f:
        json.dump({"x": ax + 500, "y": ay + 120, "dock": None}, f)
    hud._restore_pos()
    check("重启后仍在副屏", hud.pos["x"] >= ax, (hud.pos, (ax, ay, aw, ah)))

root.destroy()

print("\n通过 %d 项" % len(ok))
for n in ok:
    print("  ✓", n)
if bad:
    print("\n失败 %d 项" % len(bad))
    for n in bad:
        print("  ✗", n)
shutil.rmtree(TMP, ignore_errors=True)
sys.exit(1 if bad else 0)
