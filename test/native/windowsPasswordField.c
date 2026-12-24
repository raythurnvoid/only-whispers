/* Runs windows-text-monitor.c on a hidden test field instead of the focused
 * one, so the test never takes the focus. Any argument makes it a password field. */
#define COBJMACROS
#include <windows.h>
#include <oleauto.h>
#include <uiautomation.h>

static HWND field;
#undef IUIAutomation_GetFocusedElement
#define IUIAutomation_GetFocusedElement(automation, element) \
    IUIAutomation_ElementFromHandle(automation, field, element)
#define main monitor_main
#include "../../resources/windows-text-monitor.c"
#undef main

static DWORD WINAPI monitor(void *unused) {
    (void)unused;
    char *args[] = { "windows-text-monitor", NULL };
    running = 0; /* read the field once and stop */
    ExitProcess((UINT)monitor_main(1, args));
}

int main(int argc, char **argv) {
    (void)argv;
    HWND window = CreateWindowW(L"STATIC", L"", 0, 0, 0, 200, 60, NULL, NULL, NULL, NULL);
    field = CreateWindowW(L"EDIT", L"made-up words", WS_CHILD | (argc > 1 ? ES_PASSWORD : 0), 0, 0, 180, 24,
                          window, NULL, NULL, NULL);
    CreateThread(NULL, 0, monitor, NULL, 0, NULL);

    MSG message;
    while (GetMessageW(&message, NULL, 0, 0) > 0) DispatchMessageW(&message);
    return 0;
}
