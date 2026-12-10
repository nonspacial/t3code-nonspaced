/*
 * t3-wine-fit: runs a Windows program inside T3 Code's Wine desktop and keeps the program's main
 * window filling that desktop as it changes size. Wine resizes the desktop, never the windows in
 * it, so a maximised window otherwise keeps its old size.
 *
 * usage: t3-wine-fit.exe <program> [args...]
 *        t3-wine-fit.exe --t3-set-mode <width> <height>   (its own, see set_mode_fresh)
 *
 * Wine 11 sizes a virtual desktop to its X window, but also puts it back to its stored display mode
 * whenever the X display changes size, and which lands last varies; Wine 9 and 10 only do the
 * latter. With T3_DISPLAY_SIZE_FILE (T3's helper writes the display's size there), the desktop's
 * display mode is set to that size, which also stores it.
 *
 * The main window is the first visible, unowned, resizable top-level window of the program's
 * process tree. It loses its caption and sizing frame and is sized to the whole monitor; the same
 * window is kept until it is destroyed. Wine's taskbar is hidden. Dialogs and owned windows are
 * never touched, and nothing is made topmost. Exits with the program's exit code.
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <wchar.h>

#define TICK_MS 500
#define MAX_PROCESSES 4096
#define MAX_TREE 256

static DWORD tree[MAX_TREE];
static int tree_len;
static HWND main_window;

static void write_error(const char *text) {
    DWORD written;
    HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
    if (err != NULL && err != INVALID_HANDLE_VALUE) WriteFile(err, text, lstrlenA(text), &written, NULL);
}

static BOOL in_tree(DWORD pid) {
    for (int i = 0; i < tree_len; i++)
        if (tree[i] == pid) return TRUE;
    return FALSE;
}

/* The program and every process it started, from a snapshot of all processes. */
static void collect_tree(DWORD root) {
    static DWORD pids[MAX_PROCESSES], parents[MAX_PROCESSES];
    int count = 0;
    tree[0] = root;
    tree_len = 1;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return;
    PROCESSENTRY32W entry = {.dwSize = sizeof entry};
    for (BOOL more = Process32FirstW(snap, &entry); more && count < MAX_PROCESSES;
         more = Process32NextW(snap, &entry)) {
        pids[count] = entry.th32ProcessID;
        parents[count] = entry.th32ParentProcessID;
        count++;
    }
    CloseHandle(snap);
    for (BOOL grew = TRUE; grew && tree_len < MAX_TREE;) {
        grew = FALSE;
        for (int i = 0; i < count && tree_len < MAX_TREE; i++) {
            if (!in_tree(pids[i]) && in_tree(parents[i])) {
                tree[tree_len++] = pids[i];
                grew = TRUE;
            }
        }
    }
}

static BOOL is_main_candidate(HWND window) {
    DWORD pid = 0;
    WCHAR class_name[16];
    GetWindowThreadProcessId(window, &pid);
    if (!in_tree(pid) || !IsWindowVisible(window) || GetWindow(window, GW_OWNER) != NULL) return FALSE;
    LONG style = GetWindowLongW(window, GWL_STYLE);
    if ((style & WS_CHILD) || !(style & WS_THICKFRAME)) return FALSE;
    if (GetWindowLongW(window, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) return FALSE;
    /* A dialog box, even a resizable one. */
    if (GetClassNameW(window, class_name, 16) && lstrcmpW(class_name, L"#32770") == 0) return FALSE;
    return TRUE;
}

static BOOL CALLBACK pick_main(HWND window, LPARAM found) {
    if (!is_main_candidate(window)) return TRUE;
    *(HWND *)found = window;
    return FALSE;
}

static void hide_taskbar(void) {
    HWND tray = FindWindowW(L"Shell_TrayWnd", NULL);
    if (tray != NULL && IsWindowVisible(tray)) ShowWindow(tray, SW_HIDE);
}

/* T3_DISPLAY_SIZE_FILE as a Windows path (Z: is Wine's root), read once. */
static WCHAR size_file[MAX_PATH];

static void find_size_file(void) {
    WCHAR unix_path[MAX_PATH - 2];
    DWORD length = GetEnvironmentVariableW(L"T3_DISPLAY_SIZE_FILE", unix_path, MAX_PATH - 2);
    if (length == 0 || length >= MAX_PATH - 2 || unix_path[0] != L'/') return;
    size_file[0] = L'Z';
    size_file[1] = L':';
    for (DWORD i = 0; i <= length; i++) size_file[i + 2] = unix_path[i] == L'/' ? L'\\' : unix_path[i];
}

/* The display's size as T3's helper last wrote it: "<width>x<height>". */
static BOOL display_size(DWORD *width, DWORD *height) {
    char text[32];
    DWORD read = 0;
    HANDLE file = CreateFileW(size_file, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_EXISTING, 0, NULL);
    if (file == INVALID_HANDLE_VALUE) return FALSE;
    BOOL ok = ReadFile(file, text, sizeof text - 1, &read, NULL);
    CloseHandle(file);
    if (!ok) return FALSE;
    text[read] = 0;
    char *at = text;
    *width = *height = 0;
    while (*at >= '0' && *at <= '9') *width = *width * 10 + (*at++ - '0');
    if (*at++ != 'x') return FALSE;
    while (*at >= '0' && *at <= '9') *height = *height * 10 + (*at++ - '0');
    return *width && *height;
}

/* Wine 11 lists a virtual desktop's own and largest sizes with width and height swapped when the
 * first of HKCU\Software\Wine\Explorer\Desktops\Default, else the display, is portrait, so a
 * portrait display's own size can't be set. A landscape Default, which winecfg also writes for
 * its virtual desktop, keeps them as they are. An existing one is left alone. */
static void keep_default_landscape(void) {
    HKEY key;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, L"Software\\Wine\\Explorer\\Desktops", 0, NULL, 0,
                        KEY_QUERY_VALUE | KEY_SET_VALUE, NULL, &key, NULL) != ERROR_SUCCESS)
        return;
    if (RegQueryValueExW(key, L"Default", NULL, NULL, NULL, NULL) == ERROR_FILE_NOT_FOUND) {
        static const WCHAR size[] = L"1280x720";
        RegSetValueExW(key, L"Default", 0, REG_SZ, (const BYTE *)size, sizeof size);
    }
    RegCloseKey(key);
}

static LONG set_mode(DWORD width, DWORD height) {
    DEVMODEW wanted = {.dmSize = sizeof wanted, .dmFields = DM_PELSWIDTH | DM_PELSHEIGHT,
                       .dmPelsWidth = width, .dmPelsHeight = height};
    return ChangeDisplaySettingsExW(NULL, &wanted, NULL, 0, NULL);
}

static BOOL waiting_for_mode;

/* The same change from a new process of ours: Wine 9 can hold a long-running process's list of
 * modes as it was, so this one refuses a size a new one accepts. The change is broadcast to every
 * window, ours too, so messages keep flowing while it runs. */
static LONG set_mode_fresh(DWORD width, DWORD height) {
    WCHAR self[MAX_PATH], command[MAX_PATH + 64];
    if (!GetModuleFileNameW(NULL, self, MAX_PATH)) return DISP_CHANGE_FAILED;
    wsprintfW(command, L"\"%s\" --t3-set-mode %lu %lu", self, width, height);
    STARTUPINFOW startup = {.cb = sizeof startup};
    PROCESS_INFORMATION process;
    if (!CreateProcessW(self, command, NULL, NULL, FALSE, 0, NULL, NULL, &startup, &process))
        return DISP_CHANGE_FAILED;
    CloseHandle(process.hThread);
    DWORD code = (DWORD)DISP_CHANGE_FAILED, deadline = GetTickCount() + 5000;
    waiting_for_mode = TRUE;
    for (LONG left; (left = (LONG)(deadline - GetTickCount())) > 0;) {
        DWORD woke = MsgWaitForMultipleObjects(1, &process.hProcess, FALSE, (DWORD)left, QS_ALLINPUT);
        if (woke == WAIT_OBJECT_0) {
            GetExitCodeProcess(process.hProcess, &code);
            break;
        }
        if (woke != WAIT_OBJECT_0 + 1) break;
        MSG message;
        while (PeekMessageW(&message, NULL, 0, 0, PM_REMOVE)) DispatchMessageW(&message);
    }
    waiting_for_mode = FALSE;
    CloseHandle(process.hProcess);
    return (LONG)code;
}

/* Sets the desktop's display mode to the display's size, which also stores it, until it holds.
 * Wine 11 refuses a size it doesn't list yet, so a refused size is asked again each tick, for a
 * while; a new process asks only a few times, as Wine 9 often never lists it. */
static void follow_display(void) {
    static DWORD tried_width, tried_height, tries;
    DWORD width, height;
    DEVMODEW current = {.dmSize = sizeof current};
    if (!size_file[0] || !display_size(&width, &height) ||
        !EnumDisplaySettingsW(NULL, ENUM_CURRENT_SETTINGS, &current))
        return;
    if (current.dmPelsWidth == width && current.dmPelsHeight == height) return;
    if (width != tried_width || height != tried_height) {
        tried_width = width;
        tried_height = height;
        tries = 0;
    }
    if (tries++ >= 20) return;
    if (set_mode(width, height) == DISP_CHANGE_BADMODE && tries <= 3) set_mode_fresh(width, height);
}

static void fit(DWORD root) {
    follow_display();
    hide_taskbar();
    if (main_window != NULL && !IsWindow(main_window)) main_window = NULL;
    if (main_window == NULL) {
        HWND found = NULL;
        collect_tree(root);
        EnumWindows(pick_main, (LPARAM)&found);
        main_window = found;
    }
    if (main_window == NULL || IsIconic(main_window)) return;

    RECT want = {0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)};
    MONITORINFO monitor = {.cbSize = sizeof monitor};
    if (GetMonitorInfoW(MonitorFromWindow(main_window, MONITOR_DEFAULTTOPRIMARY), &monitor))
        want = monitor.rcMonitor;
    LONG style = GetWindowLongW(main_window, GWL_STYLE);
    LONG frame = style & (WS_CAPTION | WS_THICKFRAME);
    if (frame) SetWindowLongW(main_window, GWL_STYLE, style & ~frame);
    RECT now;
    if (!frame && GetWindowRect(main_window, &now) && EqualRect(&now, &want)) return;
    SetWindowPos(main_window, NULL, want.left, want.top, want.right - want.left,
                 want.bottom - want.top,
                 SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE | (frame ? SWP_FRAMECHANGED : 0));
}

static DWORD program_pid;

static LRESULT CALLBACK watcher(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    if ((message == WM_TIMER || message == WM_DISPLAYCHANGE) && !waiting_for_mode) {
        fit(program_pid);
        if (message == WM_TIMER) return 0;
    }
    return DefWindowProcW(window, message, wparam, lparam);
}

/* The command line after our own name, quoting kept, as Windows splits argv[0]. */
static WCHAR *program_command_line(void) {
    WCHAR *line = GetCommandLineW();
    if (*line == L'"') {
        line++;
        while (*line && *line != L'"') line++;
        if (*line) line++;
    } else {
        while (*line && *line != L' ' && *line != L'\t') line++;
    }
    while (*line == L' ' || *line == L'\t') line++;
    return line;
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, LPWSTR unused, int show) {
    (void)previous;
    (void)unused;
    (void)show;
    WCHAR *command = program_command_line();
    DWORD width, height;
    if (swscanf(command, L"--t3-set-mode %lu %lu", &width, &height) == 2) return (int)set_mode(width, height);
    if (*command == 0) {
        write_error("usage: t3-wine-fit.exe <program> [args...]\n");
        return 2;
    }
    STARTUPINFOW startup = {.cb = sizeof startup};
    PROCESS_INFORMATION process;
    if (!CreateProcessW(NULL, command, NULL, NULL, TRUE, 0, NULL, NULL, &startup, &process)) {
        write_error("t3-wine-fit: couldn't start the program\n");
        return 1;
    }
    CloseHandle(process.hThread);
    program_pid = process.dwProcessId;
    find_size_file();
    if (size_file[0]) keep_default_landscape();

    /* Hidden, but top-level: a message-only window gets no WM_DISPLAYCHANGE broadcast. */
    WNDCLASSW window_class = {.lpfnWndProc = watcher, .hInstance = instance, .lpszClassName = L"T3WineFit"};
    RegisterClassW(&window_class);
    HWND own = CreateWindowExW(WS_EX_TOOLWINDOW, L"T3WineFit", L"", WS_POPUP, 0, 0, 0, 0, NULL, NULL,
                               instance, NULL);
    if (own != NULL) SetTimer(own, 1, TICK_MS, NULL);

    for (;;) {
        DWORD woke = MsgWaitForMultipleObjects(1, &process.hProcess, FALSE, INFINITE, QS_ALLINPUT);
        if (woke != WAIT_OBJECT_0 + 1) break;
        MSG message;
        while (PeekMessageW(&message, NULL, 0, 0, PM_REMOVE)) DispatchMessageW(&message);
    }
    DWORD code = 1;
    WaitForSingleObject(process.hProcess, INFINITE);
    GetExitCodeProcess(process.hProcess, &code);
    CloseHandle(process.hProcess);
    if (own != NULL) DestroyWindow(own);
    return (int)code;
}
