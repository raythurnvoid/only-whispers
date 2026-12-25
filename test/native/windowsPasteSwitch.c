/* The real paste helper, for a change of the window in its last wait, right before the keys.
 * SWITCH: the other test window comes to the front then. NO_WINDOW: none is in front. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdlib.h>

static void lastWait(DWORD ms) {
    if (ms == 10 && getenv("SWITCH")) {
        SendMessageA((HWND)(UINT_PTR)strtoull(getenv("FRONT_WINDOW"), NULL, 16), WM_APP, 0, 0);
    }
    Sleep(ms);
}

static HWND frontWindow(void) {
    return getenv("NO_WINDOW") ? NULL : GetForegroundWindow();
}

#define Sleep lastWait
#define GetForegroundWindow frontWindow
#include "../../resources/windows-fast-paste.c"
