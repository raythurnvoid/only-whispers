/**
 * Windows Text Edit Monitor
 *
 * Uses UI Automation to monitor the focused text field for value changes.
 * Outputs "CHANGED:<value>" to stdout when the text changes.
 * Exits after a timeout or on receiving a termination signal.
 *
 * Protocol (stdout):
 *   INITIAL_VALUE:<text>  - Initial text field value
 *   INITIAL_VALUE_B64:<base64> - Initial text field value (multiline)
 *   CHANGED:<text>        - Text field value after a change
 *   CHANGED_B64:<base64>  - Text field value after a change (multiline)
 *   EDITABLE              - Focused element is writable with no live selection (--probe-editable;
 *                           add --allow-selection to accept a selection too)
 *   NOT_EDITABLE          - Focused element is not safely writable
 *   NO_ELEMENT            - Could not get focused element
 *   NO_VALUE              - Focused element has no text value, or is a password field
 *
 * --probe-editable --allow-selection --field-context <before> <after>: after
 * EDITABLE, also prints FIELD_CONTEXT 1, PID <pid>, WINDOW <foreground hwnd>, then UNKNOWN or
 * BEFORE_B64, SELECTED_B64, AFTER_B64 (the text around the caret, base64 UTF-8),
 * AT_START 0|1 and AT_END 0|1.
 *
 * Input (stdin):
 *   First line: original pasted text (informational)
 *
 * Compile:
 *   cl /O2 windows-text-monitor.c /Fe:windows-text-monitor.exe ole32.lib oleaut32.lib
 *   or: gcc -O2 windows-text-monitor.c -o windows-text-monitor.exe -lole32 -loleaut32 -luuid
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>

#define COBJMACROS
#include <windows.h>
#include <oleauto.h>
#include <uiautomation.h>

/* EM_GETSEL and GetClassNameW for the field context of classic edit controls. */
#pragma comment(lib, "user32.lib")

#define TIMEOUT_MS 30000
#define POLL_INTERVAL_MS 500
#define MAX_OUTPUT_CHARS 10240

static volatile int running = 1;
static const char BASE64_TABLE[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

void signal_handler(int sig) {
    (void)sig;
    running = 0;
}

char *base64_encode(const unsigned char *data, size_t len) {
    size_t out_len = 4 * ((len + 2) / 3);
    char *out = (char *)malloc(out_len + 1);
    if (!out) return NULL;

    size_t i = 0, j = 0;
    while (i < len) {
        unsigned int octet_a = i < len ? data[i++] : 0;
        unsigned int octet_b = i < len ? data[i++] : 0;
        unsigned int octet_c = i < len ? data[i++] : 0;
        unsigned int triple = (octet_a << 16) | (octet_b << 8) | octet_c;

        out[j++] = BASE64_TABLE[(triple >> 18) & 0x3F];
        out[j++] = BASE64_TABLE[(triple >> 12) & 0x3F];
        out[j++] = BASE64_TABLE[(triple >> 6) & 0x3F];
        out[j++] = BASE64_TABLE[triple & 0x3F];
    }

    if (len % 3 == 1) {
        out[out_len - 1] = '=';
        out[out_len - 2] = '=';
    } else if (len % 3 == 2) {
        out[out_len - 1] = '=';
    }

    out[out_len] = '\0';
    return out;
}

void print_text_output(const char *name, const WCHAR *value) {
    if (!value) return;

    /* Convert wide string to UTF-8 (needed includes the null terminator) */
    int needed = WideCharToMultiByte(CP_UTF8, 0, value, -1, NULL, 0, NULL, NULL);
    if (needed <= 0) return;

    char *utf8 = (char *)malloc((size_t)needed);
    if (!utf8) return;

    int written = WideCharToMultiByte(CP_UTF8, 0, value, -1, utf8, needed, NULL, NULL);
    if (written <= 0) {
        free(utf8);
        return;
    }
    utf8[needed - 1] = '\0';

    size_t utf8_len = strlen(utf8);
    size_t limit = utf8_len < MAX_OUTPUT_CHARS ? utf8_len : MAX_OUTPUT_CHARS;

    if (memchr(utf8, '\n', limit) || memchr(utf8, '\r', limit)) {
        char *encoded = base64_encode((const unsigned char *)utf8, limit);
        if (encoded) {
            printf("%s_B64:%s\n", name, encoded);
            fflush(stdout);
            free(encoded);
        }
    } else {
        printf("%s:%.*s\n", name, (int)limit, utf8);
        fflush(stdout);
    }

    free(utf8);
}

static BSTR read_text_pattern_value(IUIAutomationTextPattern *tp) {
    IUIAutomationTextRange *range = NULL;
    if (FAILED(IUIAutomationTextPattern_get_DocumentRange(tp, &range)) || !range) return NULL;
    BSTR text = NULL;
    HRESULT hr = IUIAutomationTextRange_GetText(range, -1, &text);
    IUIAutomationTextRange_Release(range);
    if (FAILED(hr)) { SysFreeString(text); return NULL; }
    return text;
}

static int text_pattern_is_writable(IUIAutomationTextPattern *tp) {
    IUIAutomationTextRange *range = NULL;
    if (FAILED(IUIAutomationTextPattern_get_DocumentRange(tp, &range)) || !range) return -1;

    VARIANT read_only;
    VariantInit(&read_only);
    HRESULT hr = IUIAutomationTextRange_GetAttributeValue(
        range,
        UIA_IsReadOnlyAttributeId,
        &read_only
    );
    int writable = SUCCEEDED(hr) && read_only.vt == VT_BOOL
        ? read_only.boolVal == VARIANT_FALSE : -1;
    VariantClear(&read_only);
    IUIAutomationTextRange_Release(range);
    return writable;
}

/* A live selection means an EDITABLE verdict would let generated text paste
 * over the user's highlighted text, so the probe must refuse it. This is the
 * authoritative check: the caller's clipboard-based capture cannot see a
 * selection whose text already matches the clipboard. */
static int text_pattern_has_selection(IUIAutomationTextPattern *tp) {
    IUIAutomationTextRangeArray *ranges = NULL;
    if (FAILED(IUIAutomationTextPattern_GetSelection(tp, &ranges)) || !ranges) return 0;

    int has_selection = 0;
    int length = 0;
    IUIAutomationTextRangeArray_get_Length(ranges, &length);
    for (int i = 0; i < length && !has_selection; i++) {
        IUIAutomationTextRange *range = NULL;
        if (FAILED(IUIAutomationTextRangeArray_GetElement(ranges, i, &range)) || !range) continue;
        BSTR text = NULL;
        if (SUCCEEDED(IUIAutomationTextRange_GetText(range, 1, &text)) && text) {
            has_selection = text[0] != L'\0';
            SysFreeString(text);
        }
        IUIAutomationTextRange_Release(range);
    }
    IUIAutomationTextRangeArray_Release(ranges);
    return has_selection;
}

/* An element without a Text pattern cannot report its selection; the verdict
 * stands because the copy-based capture works normally for those controls. */
static int focused_has_selection(IUIAutomationElement *focused) {
    IUIAutomationTextPattern *tp = NULL;
    HRESULT hr = IUIAutomationElement_GetCurrentPatternAs(
        focused, UIA_TextPatternId,
        &IID_IUIAutomationTextPattern, (void **)&tp
    );
    if (FAILED(hr) || !tp) return 0;
    int has_selection = text_pattern_has_selection(tp);
    IUIAutomationTextPattern_Release(tp);
    return has_selection;
}

/* One BASE64 line of the --field-context output: the first `len` UTF-16 units
 * of `value` as UTF-8. An empty part still prints its name. */
static void print_b64_part(const char *name, const WCHAR *value, int len) {
    char *utf8 = NULL;
    int bytes = len > 0 ? WideCharToMultiByte(CP_UTF8, 0, value, len, NULL, 0, NULL, NULL) : 0;
    if (bytes > 0) {
        utf8 = (char *)malloc((size_t)bytes);
        if (utf8) bytes = WideCharToMultiByte(CP_UTF8, 0, value, len, utf8, bytes, NULL, NULL);
    }
    char *encoded = utf8 && bytes > 0 ? base64_encode((const unsigned char *)utf8, (size_t)bytes) : NULL;
    printf("%s %s\n", name, encoded ? encoded : "");
    free(encoded);
    free(utf8);
}

static BSTR range_text(IUIAutomationTextRange *range) {
    BSTR text = NULL;
    if (FAILED(IUIAutomationTextRange_GetText(range, -1, &text))) {
        SysFreeString(text);
        return NULL;
    }
    return text ? text : SysAllocString(L"");
}

/* Chromium can put a caret just past the document end. Only use that end
 * when the caret belongs to this field and both positions have the same
 * previous character. Moving range endpoints does not move the real caret. */
static int align_end_caret(IUIAutomation *automation, IUIAutomationElement *focused,
                           IUIAutomationTextRange *sel, IUIAutomationTextRange *doc) {
    IUIAutomationElement *element = NULL;
    IUIAutomationTreeWalker *walker = NULL;
    IUIAutomationTextRange *last = NULL;
    BOOL same = FALSE;
    int cmp = 0, moved = 0, ok = 0;

    /* Flush before each UIA call so even a timeout identifies the check.
       Never report an out-parameter after a failed call. */
#define CARET_CALL(name, call) do { \
    printf("CARET " name "\n"); \
    fflush(stdout); \
    HRESULT hr = (call); \
    if (FAILED(hr)) { printf("HRESULT %ld\n", hr); goto done; } \
} while (0)
#define REQUIRE_VALUE(actual, expected) do { \
    if ((actual) != (expected)) { printf("REFUSED %d %d\n", (actual), (expected)); goto done; } \
} while (0)

    CARET_CALL("collapsed", IUIAutomationTextRange_CompareEndpoints(sel, TextPatternRangeEndpoint_Start,
                                                                   sel, TextPatternRangeEndpoint_End, &cmp));
    REQUIRE_VALUE(cmp, 0);
    CARET_CALL("enclosing", IUIAutomationTextRange_GetEnclosingElement(sel, &element));
    REQUIRE_VALUE(element != NULL, 1);
    CARET_CALL("walker", IUIAutomation_get_RawViewWalker(automation, &walker));
    REQUIRE_VALUE(walker != NULL, 1);
    while (element) {
        CARET_CALL("same_element", IUIAutomation_CompareElements(automation, focused, element, &same));
        if (same) break;
        IUIAutomationElement *parent = NULL;
        CARET_CALL("parent", IUIAutomationTreeWalker_GetParentElement(walker, element, &parent));
        IUIAutomationElement_Release(element);
        element = parent;
    }
    if (!same) {
        printf("CARET inside_field\nREFUSED 0 1\n");
        goto done;
    }

    CARET_CALL("clone", IUIAutomationTextRange_Clone(doc, &last));
    REQUIRE_VALUE(last != NULL, 1);
    CARET_CALL("document_end", IUIAutomationTextRange_MoveEndpointByRange(last, TextPatternRangeEndpoint_Start,
                                                                         doc, TextPatternRangeEndpoint_End));
    CARET_CALL("move_document", IUIAutomationTextRange_MoveEndpointByUnit(last, TextPatternRangeEndpoint_Start,
                                                                         TextUnit_Character, -1, &moved));
    REQUIRE_VALUE(moved, -1);
    CARET_CALL("inside_document", IUIAutomationTextRange_CompareEndpoints(last, TextPatternRangeEndpoint_Start,
                                                                         doc, TextPatternRangeEndpoint_Start, &cmp));
    if (cmp < 0) {
        printf("REFUSED %d 0\n", cmp); /* zero is the lower bound */
        goto done;
    }
    CARET_CALL("move_caret", IUIAutomationTextRange_MoveEndpointByUnit(sel, TextPatternRangeEndpoint_Start,
                                                                      TextUnit_Character, -1, &moved));
    REQUIRE_VALUE(moved, -1);
    CARET_CALL("previous_compare", IUIAutomationTextRange_CompareEndpoints(sel, TextPatternRangeEndpoint_Start,
                                                                          last, TextPatternRangeEndpoint_Start, &cmp));
    REQUIRE_VALUE(cmp, 0);
    CARET_CALL("align_end", IUIAutomationTextRange_MoveEndpointByRange(sel, TextPatternRangeEndpoint_End,
                                                                      doc, TextPatternRangeEndpoint_End));
    CARET_CALL("align_start", IUIAutomationTextRange_MoveEndpointByRange(sel, TextPatternRangeEndpoint_Start,
                                                                        doc, TextPatternRangeEndpoint_End));
    ok = 1;
#undef REQUIRE_VALUE
#undef CARET_CALL
done:
    if (last) IUIAutomationTextRange_Release(last);
    if (walker) IUIAutomationTreeWalker_Release(walker);
    if (element) IUIAutomationElement_Release(element);
    return ok;
}

/* Flush each step so a timeout still tells us where the reader stopped. */
static void field_step(const char *step) {
    printf("STEP %s\n", step);
    fflush(stdout);
}

/* The text around the caret through the Text pattern. Every range is clamped
 * to the field: in Chromium a range moved by characters runs out of the field
 * into the rest of the page. */
static int text_pattern_context(IUIAutomation *automation, IUIAutomationElement *focused,
                                IUIAutomationTextPattern *tp,
                                int max_before, int max_after, BSTR *before, BSTR *selected,
                                BSTR *after, int *at_start, int *at_end) {
    IUIAutomationTextRange *doc = NULL, *sel = NULL, *b = NULL, *a = NULL;
    IUIAutomationTextRangeArray *ranges = NULL;
    int ok = 0, length = 0, cmp_start = 0, cmp_end = 0, moved = 0;

    field_step("document");
    if (FAILED(IUIAutomationTextPattern_get_DocumentRange(tp, &doc)) || !doc) return 0;
    field_step("selection");
    if (SUCCEEDED(IUIAutomationTextPattern_GetSelection(tp, &ranges)) && ranges) {
        IUIAutomationTextRangeArray_get_Length(ranges, &length);
        if (length > 0) IUIAutomationTextRangeArray_GetElement(ranges, 0, &sel);
        IUIAutomationTextRangeArray_Release(ranges);
    }
    printf("RANGES %d %d\n", length, !sel);
    if (!sel) {
        fflush(stdout);
        IUIAutomationTextPattern2 *tp2 = NULL;
        BOOL active = FALSE;
        IUIAutomationElement_GetCurrentPatternAs(
            focused, UIA_TextPattern2Id, &IID_IUIAutomationTextPattern2, (void **)&tp2
        );
        if (tp2) {
            IUIAutomationTextPattern2_GetCaretRange(tp2, &active, &sel);
            IUIAutomationTextPattern2_Release(tp2);
        }
    }
    if (!sel) goto done;

    /* A selection outside this field (elsewhere on the page) is no caret. Any
       failed range call reads nothing, since an unclamped range can hold page
       text from outside the field. */
    field_step("bounds");
    if (FAILED(IUIAutomationTextRange_CompareEndpoints(sel, TextPatternRangeEndpoint_Start, doc,
                                                       TextPatternRangeEndpoint_Start, &cmp_start)) ||
        FAILED(IUIAutomationTextRange_CompareEndpoints(sel, TextPatternRangeEndpoint_End, doc,
                                                       TextPatternRangeEndpoint_End, &cmp_end))) goto done;
    printf("BOUNDS %d %d\n", cmp_start, cmp_end);
    if (cmp_start < 0) goto done;
    if (cmp_end > 0) {
        field_step("end_caret");
        if (length != 1) {
            printf("CARET range_count\nREFUSED %d 1\n", length);
            goto done;
        }
        if (!align_end_caret(automation, focused, sel, doc)) goto done;
    }

    field_step("before");
    if (FAILED(IUIAutomationTextRange_Clone(sel, &b)) || !b ||
        FAILED(IUIAutomationTextRange_MoveEndpointByRange(b, TextPatternRangeEndpoint_End, sel,
                                                          TextPatternRangeEndpoint_Start)) ||
        FAILED(IUIAutomationTextRange_MoveEndpointByUnit(b, TextPatternRangeEndpoint_Start,
                                                         TextUnit_Character, -max_before, &moved)) ||
        FAILED(IUIAutomationTextRange_CompareEndpoints(b, TextPatternRangeEndpoint_Start, doc,
                                                       TextPatternRangeEndpoint_Start, &cmp_start)))
        goto done;
    if (cmp_start <= 0) {
        if (FAILED(IUIAutomationTextRange_MoveEndpointByRange(b, TextPatternRangeEndpoint_Start, doc,
                                                              TextPatternRangeEndpoint_Start)))
            goto done;
        *at_start = 1;
    }

    field_step("after");
    if (FAILED(IUIAutomationTextRange_Clone(sel, &a)) || !a ||
        FAILED(IUIAutomationTextRange_MoveEndpointByRange(a, TextPatternRangeEndpoint_Start, sel,
                                                          TextPatternRangeEndpoint_End)) ||
        FAILED(IUIAutomationTextRange_MoveEndpointByUnit(a, TextPatternRangeEndpoint_End,
                                                         TextUnit_Character, max_after, &moved)) ||
        FAILED(IUIAutomationTextRange_CompareEndpoints(a, TextPatternRangeEndpoint_End, doc,
                                                       TextPatternRangeEndpoint_End, &cmp_end)))
        goto done;
    if (cmp_end >= 0) {
        if (FAILED(IUIAutomationTextRange_MoveEndpointByRange(a, TextPatternRangeEndpoint_End, doc,
                                                              TextPatternRangeEndpoint_End)))
            goto done;
        *at_end = 1;
    }

    field_step("text");
    *before = range_text(b);
    *after = range_text(a);
    /* GetText caps a long selection, so it is never copied whole. */
    if (FAILED(IUIAutomationTextRange_GetText(sel, max_before, selected))) *selected = NULL;
    if (!*selected) *selected = SysAllocString(L"");
    ok = *before && *after && *selected;

done:
    if (a) IUIAutomationTextRange_Release(a);
    if (b) IUIAutomationTextRange_Release(b);
    if (sel) IUIAutomationTextRange_Release(sel);
    IUIAutomationTextRange_Release(doc);
    return ok;
}

/* Classic Win32 edit controls (WinForms TextBox, RichTextBox) have only the
 * Value pattern: the caret comes from EM_GETSEL. Its return value caps at
 * 65,535, so read the two out-pointers. Never guess the caret. */
static int value_pattern_context(IUIAutomationElement *focused, IUIAutomationValuePattern *vp,
                                 int max_before, int max_after, BSTR *before, BSTR *selected,
                                 BSTR *after, int *at_start, int *at_end) {
    UIA_HWND handle = 0;
    WCHAR class_name[64] = L"";
    DWORD start = 0, end = 0;
    DWORD_PTR result = 0;
    BSTR value = NULL;

    IUIAutomationElement_get_CurrentNativeWindowHandle(focused, &handle);
    if (!handle || !GetClassNameW((HWND)handle, class_name, 64)) return 0;
    _wcslwr_s(class_name, 64);
    if (!wcsstr(class_name, L"edit")) return 0; /* EM_GETSEL means nothing to other windows */
    if (!SendMessageTimeoutW((HWND)handle, EM_GETSEL, (WPARAM)&start, (LPARAM)&end,
                             SMTO_ABORTIFHUNG, 200, &result)) return 0;
    if (FAILED(IUIAutomationValuePattern_get_CurrentValue(vp, &value)) || !value) return 0;

    DWORD len = SysStringLen(value);
    if (start > end || end > len) {
        SysFreeString(value);
        return 0;
    }
    DWORD from = start > (DWORD)max_before ? start - (DWORD)max_before : 0;
    DWORD to = len - end > (DWORD)max_after ? end + (DWORD)max_after : len;
    DWORD sel_len = end - start > (DWORD)max_before ? (DWORD)max_before : end - start;
    *before = SysAllocStringLen(value + from, start - from);
    *selected = SysAllocStringLen(value + start, sel_len);
    *after = SysAllocStringLen(value + end, to - end);
    *at_start = from == 0;
    *at_end = to == len;
    SysFreeString(value);
    return *before && *selected && *after;
}

/* --field-context <before> <after>: after an EDITABLE verdict, print the text
 * around the caret for the cleanup model (password and read-only fields never
 * get here). Old binaries ignore the flag and print only the verdict. */
static void print_field_context(IUIAutomation *automation, IUIAutomationElement *focused,
                                IUIAutomationValuePattern *vp,
                                int max_before, int max_after) {
    IUIAutomationTextPattern *tp = NULL;
    BSTR before = NULL, selected = NULL, after = NULL;
    int at_start = 0, at_end = 0, ok = 0, pid = 0;
    HWND window = GetForegroundWindow();
    DWORD window_pid = 0;

    IUIAutomationElement_get_CurrentProcessId(focused, &pid);
    GetWindowThreadProcessId(window, &window_pid);
    printf("FIELD_CONTEXT 1\nPID %d\n", pid);
    /* The same handle windows-fast-paste --detect-only prints as TARGET, so the
       app can check the focus did not move to another window since then. */
    printf("WINDOW %p\n", (void *)window);
    field_step("pattern");
    IUIAutomationElement_GetCurrentPatternAs(
        focused, UIA_TextPatternId, &IID_IUIAutomationTextPattern, (void **)&tp
    );
    if (tp) {
        ok = text_pattern_context(automation, focused, tp, max_before, max_after, &before, &selected,
                                  &after, &at_start, &at_end);
        IUIAutomationTextPattern_Release(tp);
    } else if (vp) {
        field_step("value");
        ok = value_pattern_context(focused, vp, max_before, max_after, &before, &selected,
                                   &after, &at_start, &at_end);
    }
    /* The focused element must belong to that window, and the window must not
       change during the read, or the text may come from another window. */
    if (ok && (pid <= 0 || (DWORD)pid != window_pid || GetForegroundWindow() != window)) {
        field_step("focus_changed");
        ok = 0;
    }
    if (ok) {
        print_b64_part("BEFORE_B64", before, (int)SysStringLen(before));
        print_b64_part("SELECTED_B64", selected, (int)SysStringLen(selected));
        print_b64_part("AFTER_B64", after, (int)SysStringLen(after));
        printf("AT_START %d\nAT_END %d\n", at_start, at_end);
    } else {
        printf("UNKNOWN\n");
    }
    fflush(stdout);
    SysFreeString(before);
    SysFreeString(selected);
    SysFreeString(after);
}

int main(int argc, char **argv) {
    signal(SIGTERM, signal_handler);
    signal(SIGINT, signal_handler);

    int probe_editable = argc >= 2 && strcmp(argv[1], "--probe-editable") == 0;
    /* Dictation pastes over a selection on purpose, so it asks only whether
       the focus is a writable text field. */
    int allow_selection = probe_editable && argc >= 3 &&
        strcmp(argv[2], "--allow-selection") == 0;
    int context_before = 0, context_after = 0;
    if (allow_selection && argc >= 6 && strcmp(argv[3], "--field-context") == 0) {
        context_before = atoi(argv[4]);
        context_after = atoi(argv[5]);
    }
    int field_context = context_before > 0 && context_after > 0;

    /* Read original text from stdin (consume but don't use) */
    char stdin_buf[4096];
    if (!probe_editable && fgets(stdin_buf, sizeof(stdin_buf), stdin)) {
        /* consumed */
    }

    /* Initialize COM. Microsoft asks accessibility clients to use the multithreaded
       mode. The single-threaded one adds about 180 ms to every run. */
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        fprintf(stderr, "CoInitializeEx failed: 0x%lx\n", hr);
        printf("NO_ELEMENT\n");
        fflush(stdout);
        return 1;
    }

    /* Create UI Automation instance */
    IUIAutomation *automation = NULL;
    hr = CoCreateInstance(
        &CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER,
        &IID_IUIAutomation, (void **)&automation
    );
    if (FAILED(hr) || !automation) {
        fprintf(stderr, "Failed to create IUIAutomation: 0x%lx\n", hr);
        printf("NO_ELEMENT\n");
        fflush(stdout);
        CoUninitialize();
        return 1;
    }

    /* Get the focused element */
    IUIAutomationElement *focused = NULL;
    hr = IUIAutomation_GetFocusedElement(automation, &focused);
    if (FAILED(hr) || !focused) {
        fprintf(stderr, "Failed to get focused element: 0x%lx\n", hr);
        printf("NO_ELEMENT\n");
        fflush(stdout);
        IUIAutomation_Release(automation);
        CoUninitialize();
        return 1;
    }

    BOOL isEnabled = FALSE;
    BOOL isKeyboardFocusable = FALSE;
    BOOL isPassword = TRUE;
    int properties_known = 0;
    if (probe_editable) {
        properties_known = SUCCEEDED(IUIAutomationElement_get_CurrentIsEnabled(focused, &isEnabled)) &&
            SUCCEEDED(IUIAutomationElement_get_CurrentIsKeyboardFocusable(focused, &isKeyboardFocusable)) &&
            SUCCEEDED(IUIAutomationElement_get_CurrentIsPassword(focused, &isPassword));
    } else if (FAILED(IUIAutomationElement_get_CurrentIsPassword(focused, &isPassword)) || isPassword) {
        /* Never watch a password field: "show password" would make its text readable. */
        printf("NO_VALUE\n");
        fflush(stdout);
        IUIAutomationElement_Release(focused);
        IUIAutomation_Release(automation);
        CoUninitialize();
        return 0;
    }

    /* Try to get the Value pattern, then fall back to Text pattern */
    IUIAutomationValuePattern *valuePattern = NULL;
    IUIAutomationTextPattern *textPattern = NULL;
    int useTextPattern = 0;
    hr = IUIAutomationElement_GetCurrentPatternAs(
        focused, UIA_ValuePatternId,
        &IID_IUIAutomationValuePattern, (void **)&valuePattern
    );

    if (probe_editable && SUCCEEDED(hr) && valuePattern) {
        BOOL isReadOnly = TRUE;
        HRESULT readOnlyResult = IUIAutomationValuePattern_get_CurrentIsReadOnly(
            valuePattern,
            &isReadOnly
        );
        int known = properties_known && SUCCEEDED(readOnlyResult);
        int editable = known && isEnabled && isKeyboardFocusable && !isPassword && !isReadOnly &&
            (allow_selection || !focused_has_selection(focused));
        printf("%s\n", !known && field_context ? "UNKNOWN\nSTEP properties" :
               editable ? "EDITABLE" : "NOT_EDITABLE");
        fflush(stdout);
        if (editable && field_context) {
            print_field_context(automation, focused, valuePattern, context_before, context_after);
        }
        IUIAutomationValuePattern_Release(valuePattern);
        IUIAutomationElement_Release(focused);
        IUIAutomation_Release(automation);
        CoUninitialize();
        return 0;
    }

    BSTR lastValue = NULL;

    if (SUCCEEDED(hr) && valuePattern) {
        /* Read initial value via Value pattern */
        hr = IUIAutomationValuePattern_get_CurrentValue(valuePattern, &lastValue);
        if (SUCCEEDED(hr) && lastValue) {
            print_text_output("INITIAL_VALUE", lastValue);
        } else {
            printf("NO_VALUE\n");
            fflush(stdout);
            IUIAutomationValuePattern_Release(valuePattern);
            IUIAutomationElement_Release(focused);
            IUIAutomation_Release(automation);
            CoUninitialize();
            return 0;
        }
    } else {
        /* No Value pattern — try Text pattern (RichEdit, Monaco, WinUI, Qt, Electron) */
        hr = IUIAutomationElement_GetCurrentPatternAs(
            focused, UIA_TextPatternId,
            &IID_IUIAutomationTextPattern, (void **)&textPattern
        );
        if (SUCCEEDED(hr) && textPattern) {
            if (probe_editable) {
                CONTROLTYPEID controlType = 0;
                int known = properties_known &&
                    SUCCEEDED(IUIAutomationElement_get_CurrentControlType(focused, &controlType));
                int writable = known && isEnabled && isKeyboardFocusable && !isPassword
                    ? text_pattern_is_writable(textPattern) : 0;
                int editable = writable == 1 &&
                    (allow_selection || !text_pattern_has_selection(textPattern)) &&
                    (controlType == UIA_EditControlTypeId ||
                     controlType == UIA_DocumentControlTypeId);
                printf("%s\n", (!known || writable < 0) && field_context ? "UNKNOWN\nSTEP properties" :
                       editable ? "EDITABLE" : "NOT_EDITABLE");
                fflush(stdout);
                if (editable && field_context) {
                    print_field_context(automation, focused, NULL, context_before, context_after);
                }
                IUIAutomationTextPattern_Release(textPattern);
                IUIAutomationElement_Release(focused);
                IUIAutomation_Release(automation);
                CoUninitialize();
                return 0;
            }
            lastValue = read_text_pattern_value(textPattern);
            if (lastValue) {
                useTextPattern = 1;
                print_text_output("INITIAL_VALUE", lastValue);
            }
        }
        if (!useTextPattern) {
            printf("%s\n", field_context && FAILED(hr) ? "UNKNOWN\nSTEP pattern" :
                   probe_editable ? "NOT_EDITABLE" : "NO_VALUE");
            fflush(stdout);
            if (textPattern) IUIAutomationTextPattern_Release(textPattern);
            IUIAutomationElement_Release(focused);
            IUIAutomation_Release(automation);
            CoUninitialize();
            return 0;
        }
    }

    /* Poll for value changes */
    DWORD startTime = GetTickCount();

    while (running) {
        DWORD elapsed = GetTickCount() - startTime;
        if (elapsed >= TIMEOUT_MS) break;

        Sleep(POLL_INTERVAL_MS);

        BSTR currentValue = NULL;
        if (useTextPattern) {
            currentValue = read_text_pattern_value(textPattern);
        } else {
            hr = IUIAutomationValuePattern_get_CurrentValue(valuePattern, &currentValue);
            if (FAILED(hr)) currentValue = NULL;
        }
        if (!currentValue) continue;

        /* Compare with last known value */
        if (lastValue && wcscmp(currentValue, lastValue) != 0) {
            print_text_output("CHANGED", currentValue);
            SysFreeString(lastValue);
            lastValue = currentValue;
        } else {
            SysFreeString(currentValue);
        }
    }

    /* Cleanup */
    if (lastValue) SysFreeString(lastValue);
    if (valuePattern) IUIAutomationValuePattern_Release(valuePattern);
    if (textPattern) IUIAutomationTextPattern_Release(textPattern);
    if (focused) IUIAutomationElement_Release(focused);
    if (automation) IUIAutomation_Release(automation);
    CoUninitialize();

    return 0;
}
