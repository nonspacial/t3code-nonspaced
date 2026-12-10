/*
 * t3-wine-fit: runs a Windows program inside T3 Code's Wine desktop and keeps the program's main
 * window filling that desktop as it changes size. Wine resizes the desktop, never the windows in
 * it, so a maximised window otherwise keeps its old size.
 *
 * usage: t3-wine-fit.exe <program> [args...]
 *
 * The main window is the first visible, unowned, resizable top-level window of the program's
 * process tree. It loses its caption and sizing frame and is sized to the whole monitor; the same
 * window is kept until it is destroyed. Wine's taskbar is hidden. Dialogs and owned windows are
 * never touched, and nothing is made topmost. Exits with the program's exit code.
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>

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

static void fit(DWORD root) {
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
    if (message == WM_TIMER || message == WM_DISPLAYCHANGE) {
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
