/**
 * Host 半边在 index.js；这里只做一件事：轮询 Host 的 /task-hud/jump 小路由，
 * 一旦发现悬浮窗的完成提示条被点过，就调用 uiWorkspace.openSession 切到那个会话。
 *
 * 为什么不用 URL 深链：DSH 的 Web GUI 没有 URL 路由（主包里根本不解析 location），
 * 所以「点提示条跳会话」只能在应用内部完成，而 openSession 是客户端 API。
 */
window.__ModuleLoader__.load({
  id: 'dsh-task-hud',
  factory(require) {
    return {
      inject: ['uiWorkspace'],
      apply(ctx) {
        // 只在桌面应用里跳：浏览器里开着的那个 GUI 不该被悬浮窗牵着走。
        // DSH 桌面端是 Electron，UA 里有 Electron/；浏览器没有。
        const ua = (navigator && navigator.userAgent) || '';
        const isDesktop = /Electron/i.test(ua) || !!window.__DSH_DESKTOP__;
        if (!isDesktop) return;

        let lastAt = 0;
        let busy = false;
        // 每个页面实例一个短 id，仅用于在 Host 侧的 jump-hit 里分辨「谁还在轮询」
        const uid = Math.random().toString(36).slice(2, 8);
        window.__dshTaskHudUid = uid;

        const tick = async () => {
          if (busy) return;
          busy = true;
          try {
            // 同源请求；带上 location.search 以防宿主改成按查询串鉴权
            const res = await fetch('/task-hud/jump?u=' + uid + (window.location.search || ''), {
              cache: 'no-store',
              headers: { accept: 'application/json' },
            });
            if (res.ok) {
              const data = await res.json().catch(() => null);
              const at = Number(data && data.at) || 0;
              const id = data && data.id ? String(data.id) : '';
              if (id && at > lastAt) {
                lastAt = at;
                try {
                  ctx.uiWorkspace.openSession(id);
                } catch (e) {
                  console.warn('[task-hud] openSession 失败', e);
                }
              }
            }
          } catch {
            /* 路由还没注册 / 宿主没起：静默重试 */
          } finally {
            busy = false;
          }
        };

        const timer = setInterval(tick, 1200);
        tick();
        try {
          if (typeof ctx.effect === 'function') {
            ctx.effect(() => () => clearInterval(timer));
          }
        } catch {
          /* 老版本没有 effect 就让它跟着页面走 */
        }
      },
    };
  },
});
