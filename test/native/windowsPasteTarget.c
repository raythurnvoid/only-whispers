/* Two real windows for the paste helper. Copies made-up text, brings one window to the
 * front, runs the helper and prints what arrived. It takes the focus and sends keys.
 * windowsPasteTarget <helper> <front: 0|1> <--only-window: 0|1|-> [shift]
 * Window 1 has the class of a terminal. */
#include <windows.h>
#include <stdio.h>
#include <string.h>

#define OWN_KEY_MARK 0x4F575054 /* as in windows-fast-paste.c */
#define TEXT_TO_PASTE L"made-up words"

static HWND windows[2], fields[2];
static int ownKeys;

static LRESULT CALLBACK onKey(int code, WPARAM wParam, LPARAM lParam) {
    if (code == HC_ACTION && ((KBDLLHOOKSTRUCT *)lParam)->dwExtraInfo == OWN_KEY_MARK) ownKeys++;
    return CallNextHookEx(NULL, code, wParam, lParam);
}

static LRESULT CALLBACK onMessage(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    if (message == WM_SETFOCUS) SetFocus(GetWindow(window, GW_CHILD));
    /* windowsPasteSwitch.c asks for the other window in front. */
    else if (message == WM_APP) SetForegroundWindow(windows[window == windows[0]]);
    else return DefWindowProcA(window, message, wParam, lParam);
    return 0;
}

/* Runs the windows and the key hook until the program ends, at most ms. */
static BOOL pump(HANDLE program, DWORD ms) {
    ULONGLONG end = GetTickCount64() + ms;
    for (;;) {
        MSG message;
        while (PeekMessageA(&message, NULL, 0, 0, PM_REMOVE)) {
            TranslateMessage(&message);
            DispatchMessageA(&message);
        }
        ULONGLONG now = GetTickCount64();
        if (now >= end) return FALSE;
        DWORD woke = MsgWaitForMultipleObjects(program ? 1 : 0, &program, FALSE, (DWORD)(end - now), QS_ALLINPUT);
        if (program && woke == WAIT_OBJECT_0) return TRUE;
    }
}

static void openWindow(int i, const char *className) {
    WNDCLASSA type = {0};
    type.lpfnWndProc = onMessage;
    type.hInstance = GetModuleHandleA(NULL);
    type.lpszClassName = className;
    RegisterClassA(&type);
    windows[i] = CreateWindowA(className, className, WS_OVERLAPPEDWINDOW | WS_VISIBLE, 40 + 340 * i, 40, 320, 120,
                               NULL, NULL, type.hInstance, NULL);
    fields[i] = CreateWindowA("EDIT", "", WS_CHILD | WS_VISIBLE, 0, 0, 300, 24, windows[i], NULL, NULL, NULL);
}

static BOOL bringToFront(HWND window) {
    for (int i = 0; i < 30 && GetForegroundWindow() != window; i++) {
        HWND front = GetForegroundWindow();
        DWORD thread = front ? GetWindowThreadProcessId(front, NULL) : 0;
        /* Windows lets only the program in front give the front away. */
        if (thread) AttachThreadInput(GetCurrentThreadId(), thread, TRUE);
        SetForegroundWindow(window);
        if (thread) AttachThreadInput(GetCurrentThreadId(), thread, FALSE);
        pump(NULL, 100);
    }
    return GetForegroundWindow() == window;
}

static BOOL copyText(void) {
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, sizeof(TEXT_TO_PASTE));
    memcpy(GlobalLock(memory), TEXT_TO_PASTE, sizeof(TEXT_TO_PASTE));
    GlobalUnlock(memory);
    for (int i = 0; i < 20 && !OpenClipboard(windows[0]); i++) Sleep(50);
    EmptyClipboard();
    BOOL copied = SetClipboardData(CF_UNICODETEXT, memory) != NULL;
    CloseClipboard();
    return copied;
}

static void holdShift(BOOL down) {
    INPUT key = {0};
    key.type = INPUT_KEYBOARD;
    key.ki.wVk = VK_LSHIFT;
    key.ki.dwFlags = down ? 0 : KEYEVENTF_KEYUP;
    SendInput(1, &key, sizeof(key));
}

int main(int argc, char **argv) {
    if (argc < 4) return 1;
    HWND front;
    BOOL shift = argc > 4;
    openWindow(0, "OnlyWhispersPasteTest");
    openWindow(1, "mintty");
    front = windows[argv[2][0] == '1'];
    SetWindowsHookExA(WH_KEYBOARD_LL, onKey, GetModuleHandleA(NULL), 0);
    if (!copyText()) {
        printf("ERROR the clipboard did not take the text\n");
        return 1;
    }
    if (!bringToFront(front)) {
        char className[256] = "", program[MAX_PATH] = "";
        DWORD pid = 0, size = sizeof(program);
        GetClassNameA(GetForegroundWindow(), className, sizeof(className));
        GetWindowThreadProcessId(GetForegroundWindow(), &pid);
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (process) QueryFullProcessImageNameA(process, 0, program, &size);
        printf("ERROR the test window did not get the front, it has: %s %s\n", className, program);
        return 1;
    }
    SetFocus(fields[front == windows[1]]); /* the window may have been in front before it had a field */
    if (shift) holdShift(TRUE);
    pump(NULL, 100);

    char command[1024], handle[32];
    int length = snprintf(command, sizeof(command), "\"%s\"", argv[1]);
    if (argv[3][0] != '-') {
        snprintf(command + length, sizeof(command) - length, " --only-window %p", (void *)windows[argv[3][0] == '1']);
    }
    snprintf(handle, sizeof(handle), "%p", (void *)front);
    SetEnvironmentVariableA("FRONT_WINDOW", handle);

    SECURITY_ATTRIBUTES inherit = { sizeof(inherit), NULL, TRUE };
    HANDLE readEnd, writeEnd;
    CreatePipe(&readEnd, &writeEnd, &inherit, 0);
    STARTUPINFOA start = {0};
    PROCESS_INFORMATION helper = {0};
    start.cb = sizeof(start);
    start.dwFlags = STARTF_USESTDHANDLES;
    start.hStdOutput = start.hStdError = writeEnd;
    BOOL ended = CreateProcessA(NULL, command, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &start, &helper) &&
                 pump(helper.hProcess, 10000);
    pump(NULL, 300); /* the keys are still on their way */
    if (shift) holdShift(FALSE);
    pump(NULL, 50);
    CloseHandle(writeEnd);

    DWORD code = 0, size = 0;
    char output[1024] = {0};
    GetExitCodeProcess(helper.hProcess, &code);
    if (ended) ReadFile(readEnd, output, sizeof(output) - 1, &size, NULL);
    output[strcspn(output, "\r\n")] = '\0';
    printf("CODE %ld\nOUTPUT %s\nKEYS %d\n", ended ? (long)code : -1L, output, ownKeys);
    for (int i = 0; i < 2; i++) {
        char text[256];
        GetWindowTextA(fields[i], text, sizeof(text));
        printf("TEXT%d %s\n", i, text);
    }
    return 0;
}
