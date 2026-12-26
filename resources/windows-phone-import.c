/*
 * The desktop verifies the packaged executable and opens the input read-only.
 * This one-shot launcher gives the decoder that handle and two private pipes.
 * Build with MSVC x64, advapi32.lib userenv.lib bcrypt.lib ntdll.lib onecore.lib.
 */
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <winternl.h>
#include <userenv.h>
#include <bcrypt.h>
#include <stdio.h>
#include <wchar.h>

static WCHAR command[] =
    L"ffmpeg.exe -hide_banner -nostdin -nostats -loglevel error -threads 1 -filter_threads 1"
    L" -xerror -abort_on empty_output -protocol_whitelist fd"
    L" -format_whitelist aac,ac3,aiff,amr,amrnb,amrwb,ape,asf,au,avi,caf,flac,matroska,webm,"
    L"mov,mp4,m4a,3gp,3g2,mj2,mp3,mpeg,mpegts,ogg,wav,wv"
    L" -i fd: -map 0:a:0 -vn -sn -dn -map_metadata -1 -map_chapters -1"
    L" -threads 1 -ac 1 -ar 16000 -c:a pcm_s16be -f s16be pipe:1";

/* The SDK token class for LPAC can return ERROR_INVALID_PARAMETER.
 * Read only the kernel's All Application Packages opt-out attribute. */
typedef struct {
    UNICODE_STRING name;
    USHORT type, reserved;
    ULONG flags, count;
    ULONGLONG *values;
} TokenAttribute;

typedef struct {
    USHORT version, reserved;
    ULONG count;
    TokenAttribute *attributes;
} TokenAttributes;

NTSYSAPI NTSTATUS NTAPI NtQuerySecurityAttributesToken(
    HANDLE token, PUNICODE_STRING names, ULONG count, PVOID info, ULONG length, PULONG used);

static BOOL optedOut(HANDLE token) {
    UNICODE_STRING name;
    RtlInitUnicodeString(&name, L"WIN://NOALLAPPPKG");
    union {
        TokenAttributes info;
        BYTE buffer[1024];
    } result;
    ULONG used;
    if (NtQuerySecurityAttributesToken(token, &name, 1, &result, sizeof(result), &used) != 0 ||
        result.info.version != 1 || result.info.count != 1) return FALSE;
    TokenAttribute *a = result.info.attributes;
    return a && a->type == CLAIM_SECURITY_ATTRIBUTE_TYPE_UINT64 && a->count == 1 &&
           a->values && a->values[0] == 1;
}

static BOOL restricted(HANDLE child, PSID expected, HANDLE job, HANDLE handles[3]) {
    BOOL member;
    PROCESS_MITIGATION_CHILD_PROCESS_POLICY policy;
    if (!IsProcessInJob(child, job, &member) || !member ||
        !GetProcessMitigationPolicy(child, ProcessChildProcessPolicy, &policy, sizeof(policy)) ||
        !policy.NoChildProcessCreation) return FALSE;

    HANDLE token;
    DWORD size, container;
    TOKEN_ELEVATION elevation;
    union {
        TOKEN_APPCONTAINER_INFORMATION info;
        BYTE buffer[TOKEN_APPCONTAINER_SID_MAX_SIZE];
    } package;
    TOKEN_GROUPS capabilities;
    if (!OpenProcessToken(child, TOKEN_QUERY, &token) ||
        !GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size) ||
        elevation.TokenIsElevated ||
        !GetTokenInformation(token, TokenIsAppContainer, &container, sizeof(container), &size) ||
        !container || !optedOut(token) ||
        !GetTokenInformation(token, TokenAppContainerSid, &package, sizeof(package), &size) ||
        !package.info.TokenAppContainer || !EqualSid(package.info.TokenAppContainer, expected) ||
        !GetTokenInformation(token, TokenCapabilities, &capabilities, sizeof(capabilities), &size) ||
        capabilities.GroupCount != 0) return FALSE;
    CloseHandle(token);

    for (int i = 0; i < 3; i++) {
        HANDLE copy;
        if (!DuplicateHandle(child, handles[i], GetCurrentProcess(), &copy, 0, FALSE,
                             DUPLICATE_SAME_ACCESS) || !CompareObjectHandles(handles[i], copy))
            return FALSE;
        CloseHandle(copy);
    }
    return TRUE;
}

static DWORD WINAPI discardErrors(void *pipe) {
    BYTE buffer[4096];
    DWORD read;
    while (ReadFile(pipe, buffer, sizeof(buffer), &read, NULL)) {}
    return GetLastError() == ERROR_BROKEN_PIPE ? 0 : 1;
}

static BOOL relay(HANDLE samples, HANDLE output) {
    BYTE buffer[32768];
    DWORD read;
    BOOL any = FALSE, odd = FALSE;
    while (ReadFile(samples, buffer, sizeof(buffer), &read, NULL)) {
        if (read) any = TRUE;
        odd ^= read & 1;
        DWORD written;
        if (!WriteFile(output, buffer, read, &written, NULL) || written != read) return FALSE;
    }
    return GetLastError() == ERROR_BROKEN_PIPE && any && !odd;
}

static BOOL decode(const WCHAR *exe) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE), output = GetStdHandle(STD_OUTPUT_HANDLE);
    PUBLIC_OBJECT_BASIC_INFORMATION access;
    LARGE_INTEGER start = {0};
    if (GetFileType(input) != FILE_TYPE_DISK || GetFileType(output) != FILE_TYPE_PIPE ||
        NtQueryObject(input, ObjectBasicInformation, &access, sizeof(access), NULL) != 0 ||
        !(access.GrantedAccess & FILE_READ_DATA) || (access.GrantedAccess & ~FILE_GENERIC_READ) ||
        !SetFilePointerEx(input, start, NULL, FILE_BEGIN)) return FALSE;

    WCHAR windows[MAX_PATH], cwd[MAX_PATH], env[MAX_PATH * 8];
    UINT winLength = GetWindowsDirectoryW(windows, ARRAYSIZE(windows));
    DWORD length = GetCurrentDirectoryW(ARRAYSIZE(cwd), cwd);
    if (!winLength || winLength >= ARRAYSIZE(windows) || !length || length >= ARRAYSIZE(cwd))
        return FALSE;
    /* Use the private job directory. Never pass the desktop environment. */
    if (swprintf_s(env, ARRAYSIZE(env),
                   L"APPDATA=%s%cLOCALAPPDATA=%s%cSystemDrive=%.2s%cSystemRoot=%s%c"
                   L"TEMP=%s%cTMP=%s%cUSERPROFILE=%s%cwindir=%s%c",
                   cwd, 0, cwd, 0, windows, 0, windows, 0, cwd, 0, cwd, 0, cwd, 0, windows, 0) < 0)
        return FALSE;

    /* Fresh identity without creating a Windows profile or changing any ACL. */
    ULONG random[4];
    WCHAR name[64];
    SECURITY_CAPABILITIES caps = {0};
    if (BCryptGenRandom(NULL, (PUCHAR)random, sizeof(random), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0 ||
        swprintf_s(name, ARRAYSIZE(name), L"OnlyWhispers.%08lx%08lx%08lx%08lx",
                   random[0], random[1], random[2], random[3]) < 0 ||
        FAILED(DeriveAppContainerSidFromAppContainerName(name, &caps.AppContainerSid))) return FALSE;

    HANDLE job = CreateJobObjectW(NULL, NULL);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
                                             JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits,
                                         sizeof(limits))) return FALSE;

    HANDLE samples, errors, handles[3] = {input};
    if (!CreatePipe(&samples, &handles[1], NULL, 0) || !CreatePipe(&errors, &handles[2], NULL, 0))
        return FALSE;
    for (int i = 0; i < 3; i++) {
        if (!SetHandleInformation(handles[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) return FALSE;
    }

    STARTUPINFOEXW si = {0};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = input;
    si.StartupInfo.hStdOutput = handles[1];
    si.StartupInfo.hStdError = handles[2];

    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 5, 0, &size);
    si.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, size);
    DWORD noChildren = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
    DWORD optOut = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    if (!si.lpAttributeList || !InitializeProcThreadAttributeList(si.lpAttributeList, 5, 0, &size) ||
        !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   handles, sizeof(handles), NULL, NULL) ||
        !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                   &job, sizeof(job), NULL, NULL) ||
        !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY,
                                   &noChildren, sizeof(noChildren), NULL, NULL) ||
        !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                                   &caps, sizeof(caps), NULL, NULL) ||
        !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
                                   &optOut, sizeof(optOut), NULL, NULL)) return FALSE;

    /* Assign the job during creation. Even a crash before resume closes the job. */
    PROCESS_INFORMATION pi;
    DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | DETACHED_PROCESS |
                  CREATE_UNICODE_ENVIRONMENT;
    if (!CreateProcessW(exe, command, NULL, NULL, TRUE, flags, env, cwd, &si.StartupInfo, &pi) ||
        !restricted(pi.hProcess, caps.AppContainerSid, job, handles)) return FALSE;
    CloseHandle(handles[1]);
    CloseHandle(handles[2]);
    HANDLE drain = CreateThread(NULL, 0, discardErrors, errors, 0, NULL);
    DWORD status;
    return drain && ResumeThread(pi.hThread) == 1 && relay(samples, output) &&
           WaitForSingleObject(pi.hProcess, INFINITE) == WAIT_OBJECT_0 &&
           GetExitCodeProcess(pi.hProcess, &status) && status == 0 &&
           WaitForSingleObject(drain, INFINITE) == WAIT_OBJECT_0 &&
           GetExitCodeThread(drain, &status) && status == 0;
}

int wmain(int argc, WCHAR **argv) {
    if (argc != 2 || !((argv[1][0] >= L'A' && argv[1][0] <= L'Z') ||
                       (argv[1][0] >= L'a' && argv[1][0] <= L'z')) ||
        argv[1][1] != L':' || argv[1][2] != L'\\') return 1;
    const WCHAR *leaf = wcsrchr(argv[1], L'\\');
    if (_wcsicmp(leaf, L"\\ffmpeg.exe") != 0) return 1;
    /* Returning closes all handles, including the only job handle, on every path. */
    return decode(argv[1]) ? 0 : 1;
}
