import ctypes, ctypes.wintypes as wt, subprocess, time, os, shutil, sys
from ctypes import wintypes

user32 = ctypes.windll.user32
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
exe = os.path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
ud = os.path.join(ROOT, 'tests', '.userdata-osdrag')
shutil.rmtree(ud, ignore_errors=True)
env = os.environ.copy(); env.pop('ELECTRON_RUN_AS_NODE', None); env['XY_USER_DATA'] = ud
p = subprocess.Popen([exe, '.'], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def find_window(pid):
    found = []
    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def cb(hwnd, lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        wpid = wt.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(wpid))
        if wpid.value == pid:
            r = wt.RECT(); user32.GetWindowRect(hwnd, ctypes.byref(r))
            if r.right - r.left > 500 and r.bottom - r.top > 300:
                found.append(hwnd)
        return True
    user32.EnumWindows(cb, 0)
    return found[0] if found else None

def rect(hwnd):
    r = wt.RECT(); user32.GetWindowRect(hwnd, ctypes.byref(r)); return (r.left, r.top, r.right, r.bottom)

def drag(x0, y0, dx, dy, steps=15):
    user32.SetCursorPos(int(x0), int(y0)); time.sleep(0.15)
    user32.mouse_event(0x0002, 0, 0, 0, 0); time.sleep(0.12)
    for i in range(1, steps + 1):
        user32.SetCursorPos(int(x0 + dx * i / steps), int(y0 + dy * i / steps)); time.sleep(0.02)
    time.sleep(0.1)
    user32.mouse_event(0x0004, 0, 0, 0, 0); time.sleep(0.3)

hwnd = None
for _ in range(60):
    time.sleep(0.5)
    hwnd = find_window(p.pid)
    if hwnd: break
if not hwnd:
    print('window not found'); p.terminate(); sys.exit(1)
time.sleep(1.5)
user32.ShowWindow(hwnd, 9)
try: user32.SetForegroundWindow(hwnd)
except Exception: pass
time.sleep(0.5)
r0 = rect(hwnd); print('initial rect:', r0)
left, top, right, bottom = r0
w, h = right - left, bottom - top

# 1) 拖动标题栏中间空白处（无标签时为空 tabstrip 区域）
drag(left + w * 0.5, top + 19, -120, 70)
r1 = rect(hwnd); print('after titlebar-empty drag:', r1, 'delta:', (r1[0]-r0[0], r1[1]-r0[1]))

# 2) 拖动工具栏空白处（jump 与搜索框之间的空隙，相对窗口 x≈w*0.47, y≈40+24）
drag(r1[0] + w * 0.47, r1[1] + 64, 110, -50)
r2 = rect(hwnd); print('after toolbar-gap drag:', r2, 'delta:', (r2[0]-r1[0], r2[1]-r1[1]))

# 3) 在“自动检测”下拉框上拖动（不应移动窗口，它是交互控件）
drag(r2[0] + w * 0.16, r2[1] + 64, 90, 40)
r3 = rect(hwnd); print('after drag-on-select (should NOT move):', r3, 'delta:', (r3[0]-r2[0], r3[1]-r2[1]))

user32.PostMessageW(hwnd, 0x0010, 0, 0)
time.sleep(1.2)
try: p.terminate()
except Exception: pass
subprocess.run(['taskkill', '/PID', str(p.pid), '/T', '/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
shutil.rmtree(ud, ignore_errors=True)
