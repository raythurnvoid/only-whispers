/* Disposable CI only. Build with /I<repo>\resources. Never ship this binary. */
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <appmodel.h>
#include <bcrypt.h>
#include <sddl.h>
#include <stdio.h>
#include <userenv.h>
#include <wchar.h>

static BOOL ordinaryHost(void) {
    UINT32 length = 0;
    HANDLE token;
    if (GetCurrentPackageFullName(&length, NULL) != APPMODEL_ERROR_NO_PACKAGE ||
        !OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return FALSE;
    DWORD size, container;
    TOKEN_ELEVATION elevation;
    TOKEN_ELEVATION_TYPE type;
    BYTE admins[SECURITY_MAX_SID_SIZE];
    DWORD bytes = sizeof(admins);
    BOOL admin;
    BOOL ok = GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size) &&
              !elevation.TokenIsElevated &&
              GetTokenInformation(token, TokenElevationType, &type, sizeof(type), &size) &&
              type == TokenElevationTypeDefault &&
              GetTokenInformation(token, TokenIsAppContainer, &container, sizeof(container), &size) &&
              !container && CreateWellKnownSid(WinBuiltinAdministratorsSid, NULL, admins, &bytes) &&
              CheckTokenMembership(NULL, admins, &admin) && !admin;
    CloseHandle(token);
    return ok;
}

static BOOL flag(const WCHAR *key, const WCHAR *expected) {
    WCHAR value[64];
    DWORD n = GetEnvironmentVariableW(key, value, ARRAYSIZE(value));
    return n && n < ARRAYSIZE(value) && !wcscmp(value, expected);
}

/* This process owns one random name. Nothing received on stdin can select a name. */
static int owner(void) {
    if (!flag(L"GITHUB_ACTIONS", L"true") || !flag(L"GITHUB_EVENT_NAME", L"workflow_dispatch") ||
        !flag(L"RUNNER_ENVIRONMENT", L"self-hosted") ||
        !flag(L"OW_DISPOSABLE_LAB", L"one-job-windows-vm")) return 21;

    ULONG words[4];
    WCHAR name[64];
    PSID expected = NULL, created = NULL;
    if (BCryptGenRandom(NULL, (PUCHAR)words, sizeof(words), BCRYPT_USE_SYSTEM_PREFERRED_RNG) ||
        swprintf_s(name, ARRAYSIZE(name), L"OnlyWhispers.%08lx%08lx%08lx%08lx",
                   words[0], words[1], words[2], words[3]) < 0 ||
        DeriveAppContainerSidFromAppContainerName(name, &expected) != S_OK || !expected ||
        *GetSidSubAuthorityCount(expected) != SECURITY_PARENT_PACKAGE_RID_COUNT) return 22;
    printf("%ls\n", name);
    fflush(stdout);
    if (getchar() != 'C') return 23;

    HRESULT hr = CreateAppContainerProfile(name, L"Only Whispers CI", L"Disposable check",
                                           NULL, 0, &created);
    if (hr != S_OK) {
        fprintf(stderr, "profile creation failed 0x%08lx\n", (ULONG)hr);
        return 24; /* Includes already exists. Never adopt or delete it. */
    }

    /* The only path to deletion follows our own S_OK. A closed pipe also cleans up. */
    int result = 25;
    WCHAR *sid = NULL, *folder = NULL;
    if (created && EqualSid(expected, created) && ConvertSidToStringSidW(created, &sid) &&
        GetAppContainerFolderPath(sid, &folder) == S_OK && folder) {
        DWORD attrs = GetFileAttributesW(folder);
        if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY)) {
            puts("ready");
            fflush(stdout);
            result = getchar() == 'D' ? 0 : 26;
        }
    }
    if (sid) LocalFree(sid);
    if (created) FreeSid(created);
    FreeSid(expected);

    for (int i = 0; i < 3; i++) {
        hr = DeleteAppContainerProfile(name);
        if (hr == S_OK) break;
        Sleep(250);
    }
    if (hr != S_OK) {
        fprintf(stderr, "profile deletion failed 0x%08lx\n", (ULONG)hr);
        result = 27;
    } else if (folder) {
        DWORD attrs = GetFileAttributesW(folder);
        DWORD error = GetLastError();
        if (attrs != INVALID_FILE_ATTRIBUTES ||
            (error != ERROR_FILE_NOT_FOUND && error != ERROR_PATH_NOT_FOUND)) result = 28;
    }
    CoTaskMemFree(folder);
    return result;
}

/* Replay the owner's one name in both runs. Leave the launcher's child environment intact. */
static HRESULT deriveForLab(PSID *sid) {
    WCHAR name[64];
    DWORD length = GetEnvironmentVariableW(L"OW_LAB_NAME", name, ARRAYSIZE(name));
    if (length != 45 || wcsncmp(name, L"OnlyWhispers.", 13) ||
        wcsspn(name + 13, L"0123456789abcdef") != 32) return E_INVALIDARG;
    return DeriveAppContainerSidFromAppContainerName(name, sid);
}

/* Observe the real calls. Pass their arguments and return values through unchanged. */
static int failure = 30;
static BOOL observeCreate(BOOL ok) {
    failure = ok ? 31 : (GetLastError() == ERROR_FILE_NOT_FOUND ? 32 : 33);
    return ok;
}

static DWORD observeResume(DWORD count) {
    failure = count == 1 ? 34 : 35;
    return count;
}

#define DeriveAppContainerSidFromAppContainerName(name, sid) deriveForLab(sid)
#define CreateProcessW(...) observeCreate((CreateProcessW)(__VA_ARGS__))
#define ResumeThread(thread) observeResume((ResumeThread)(thread))
#define wmain launcherMain
#include "windows-phone-import.c"
#undef wmain
#undef ResumeThread
#undef CreateProcessW
#undef DeriveAppContainerSidFromAppContainerName

int wmain(int argc, WCHAR **argv) {
    if (!ordinaryHost()) return 20;
    if (argc == 2 && !wcscmp(argv[1], L"--owner")) return owner();
    return launcherMain(argc, argv) == 0 ? 0 : failure;
}
