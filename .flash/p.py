import importlib.util, os, sys
DIR = os.environ["HUD_DIR"]; PATH = os.environ["HUD_PY"]
sys.argv = [PATH, DIR]
spec = importlib.util.spec_from_file_location("hudmod", PATH)
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
mod.enable_dpi_awareness(); mod.boost_timer_resolution()
root = mod.tk.Tk(); root.title("flash"); hud = mod.Hud(root)
def keep():
    mod.touch(mod.HOST_HB); root.after(400, keep)
def boom():
    mod.log("render at", root.geometry())
    hud.render()
root.after(400, keep)
for i in range(6):
    root.after(2000 + i * 1500, boom)
root.after(11000, root.destroy)
root.mainloop()