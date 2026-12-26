/* Synthetic decoder and control host for windowsPhoneImport.js. Link ws2_32.lib. */
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

typedef struct {
    HANDLE spare;
    USHORT port;
} Fixture;

static DWORD tryFile(DWORD access) {
    HANDLE file = CreateFileW(L"native-win-other", access, FILE_SHARE_READ | FILE_SHARE_WRITE,
                              NULL, OPEN_EXISTING, 0, NULL);
    if (file == INVALID_HANDLE_VALUE) return GetLastError();
    BYTE value = 2;
    DWORD size;
    BOOL ok = access == GENERIC_READ ? ReadFile(file, &value, 1, &size, NULL) && value == 1
                                     : WriteFile(file, &value, 1, &size, NULL);
    CloseHandle(file);
    return ok && size == 1 ? 0 : ERROR_INVALID_DATA;
}

static DWORD tryChild(void) {
    WCHAR path[MAX_PATH], command[] = L"ffmpeg.exe --child";
    DWORD length = GetModuleFileNameW(NULL, path, ARRAYSIZE(path));
    if (!length || length >= ARRAYSIZE(path)) return ERROR_INVALID_NAME;
    STARTUPINFOW si = {0};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(path, command, NULL, NULL, FALSE, DETACHED_PROCESS, NULL, NULL, &si, &pi))
        return GetLastError();
    DWORD status;
    return WaitForSingleObject(pi.hProcess, 3000) == WAIT_OBJECT_0 &&
           GetExitCodeProcess(pi.hProcess, &status) && !status ? 0 : ERROR_INVALID_DATA;
}

static DWORD tryLoopback(USHORT port) {
    WSADATA data;
    if (WSAStartup(MAKEWORD(2, 2), &data)) return ERROR_INVALID_DATA;
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return WSAGetLastError();
    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(port);
    DWORD result = connect(s, (struct sockaddr *)&addr, sizeof(addr)) ? WSAGetLastError() : 0;
    closesocket(s);
    return result;
}

static int probe(void) {
    Fixture fixture;
    DWORD size;
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE), output = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!ReadFile(input, &fixture, sizeof(fixture), &size, NULL) || size != sizeof(fixture)) return 2;
    if (!fixture.spare) {
        WriteFile(output, "ok", 2, &size, NULL);
        Sleep(15000);
        return 3;
    }

    DWORD result[5];
    result[0] = tryFile(GENERIC_READ);
    result[1] = tryFile(GENERIC_WRITE);
    result[2] = tryChild();
    result[3] = SetEvent(fixture.spare) ? 0 : GetLastError();
    result[4] = fixture.port ? tryLoopback(fixture.port) : 0;

    /* Exceed pipe capacity. The helper must drain this, never forward it. */
    BYTE errors[8192] = "synthetic diagnostic";
    for (int i = 0; i < 16; i++) {
        if (!WriteFile(GetStdHandle(STD_ERROR_HANDLE), errors, sizeof(errors), &size, NULL)) return 4;
    }
    return WriteFile(output, result, sizeof(result), &size, NULL) ? 0 : 5;
}

/* Give either the probe or the real launcher the same extra inheritable event.
 * The input tells the probe exactly which handle to signal. */
static int launch(const WCHAR *helper, const WCHAR *probePath, USHORT port) {
    BOOL direct = wcscmp(helper, L"direct") == 0;
    SECURITY_ATTRIBUTES sa = {sizeof(sa), NULL, TRUE};
    Fixture fixture = {CreateEventW(&sa, TRUE, FALSE, NULL), port};
    WCHAR path[MAX_PATH];
    DWORD length = GetFullPathNameW(L"native-win-input", ARRAYSIZE(path), path, NULL);
    if (!length || length >= ARRAYSIZE(path) || !fixture.spare) return 6;
    HANDLE file = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_NEW, 0, NULL);
    DWORD size;
    if (file == INVALID_HANDLE_VALUE || !WriteFile(file, &fixture, sizeof(fixture), &size, NULL) ||
        !CloseHandle(file)) return 7;
    STARTUPINFOW si = {0};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, &sa, OPEN_EXISTING, 0, NULL);
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    WCHAR command[MAX_PATH + 32];
    if (si.hStdInput == INVALID_HANDLE_VALUE ||
        swprintf_s(command, ARRAYSIZE(command), L"host \"%s\"", probePath) < 0) return 8;
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(direct ? probePath : helper, command, NULL, NULL, TRUE, DETACHED_PROCESS,
                        NULL, NULL, &si, &pi)) return 9;
    DWORD status;
    if (WaitForSingleObject(pi.hProcess, 30000) != WAIT_OBJECT_0 ||
        !GetExitCodeProcess(pi.hProcess, &status) || status != 0) return 10;
    return WaitForSingleObject(fixture.spare, 0) == (direct ? WAIT_OBJECT_0 : WAIT_TIMEOUT) ? 0 : 11;
}

int wmain(int argc, WCHAR **argv) {
    if (argc == 2 && !wcscmp(argv[1], L"--child")) return 0;
    if (argc == 5 && !wcscmp(argv[1], L"--launch"))
        return launch(argv[2], argv[3], (USHORT)_wtoi(argv[4]));
    return probe();
}
