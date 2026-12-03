import importlib.util, json, os, sys
DIR = os.environ["HUD_DIR"]; PATH = os.environ["HUD_PY"]
sys.argv = [PATH, DIR]
spec = importlib.util.spec_from_file_location("hudmod", PATH)
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
mod.enable_dpi_awareness(); mod.boost_timer_resolution()
root = mod.tk.Tk(); root.title("flash2"); hud = mod.Hud(root)
def keep():
    mod.touch(mod.HOST_HB); root.after(400, keep)
def addrow():
    snap = hud.snap
    import copy
    row = copy.deepcopy(snap["rows"][1]); row["id"] = "j:pwsh-2"; row["title"] = "后台命令：新来的"
    snap["rows"] = snap["rows"] + [row]
    snap["counts"] = {"running": 3, "done": 0}
    with open(os.path.join(DIR, "state.json"), "w", encoding="utf-8") as fh:
        json.dump(snap, fh, ensure_ascii=False)
    hud.snap = snap
    mod.log("add-row before", root.geometry())
    hud.apply()
    mod.log("add-row after", root.geometry())
root.after(400, keep)
root.after(2500, addrow)
root.after(9000, root.destroy)
root.mainloop()