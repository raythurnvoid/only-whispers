/* A fake AT-SPI desktop for linux-text-monitor tests. Linked in place of
 * libatspi, it serves the apps listed in FAKE_ATSPI as "pid:active:field",
 * comma separated: each app has one window (ACTIVE when active is 1), and a
 * field of 1 puts a focused, editable text field in it, caret after "hello ". */
#include <atspi/atspi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define FIELD_TEXT "hello world"
#define CARET 6

enum { DESKTOP, APP, WINDOW, FIELD };

typedef struct {
    int pid, active, field;
} App;

static App apps[8];
static int app_count = 0;
static int read_text = 0;

static GObject *node(int kind, int app) {
    GObject *object = g_object_new(G_TYPE_OBJECT, NULL);
    g_object_set_data(object, "kind", GINT_TO_POINTER(kind + 1));
    g_object_set_data(object, "app", GINT_TO_POINTER(app));
    return object;
}

static int kind_of(void *object) {
    return GPOINTER_TO_INT(g_object_get_data(G_OBJECT(object), "kind")) - 1;
}

static int app_of(void *object) {
    return GPOINTER_TO_INT(g_object_get_data(G_OBJECT(object), "app"));
}

int atspi_init(void) {
    const char *spec = getenv("FAKE_ATSPI");
    char copy[256];
    snprintf(copy, sizeof(copy), "%s", spec ? spec : "");
    for (char *item = strtok(copy, ","); item && app_count < 8; item = strtok(NULL, ",")) {
        App *app = &apps[app_count++];
        sscanf(item, "%d:%d:%d", &app->pid, &app->active, &app->field);
    }
    return 0;
}

void atspi_set_timeout(gint val, gint startup_time) {
    (void)val;
    (void)startup_time;
}

AtspiAccessible *atspi_get_desktop(gint i) {
    (void)i;
    return (AtspiAccessible *)node(DESKTOP, 0);
}

gint atspi_accessible_get_child_count(AtspiAccessible *obj, GError **error) {
    (void)error;
    switch (kind_of(obj)) {
    case DESKTOP: return app_count;
    case APP: return 1;
    case WINDOW: return apps[app_of(obj)].field;
    default: return 0;
    }
}

AtspiAccessible *atspi_accessible_get_child_at_index(AtspiAccessible *obj, gint index,
                                                     GError **error) {
    (void)error;
    int kind = kind_of(obj);
    return (AtspiAccessible *)node(kind + 1, kind == DESKTOP ? index : app_of(obj));
}

guint atspi_accessible_get_process_id(AtspiAccessible *accessible, GError **error) {
    (void)error;
    return (guint)apps[app_of(accessible)].pid;
}

AtspiRole atspi_accessible_get_role(AtspiAccessible *obj, GError **error) {
    (void)error;
    return kind_of(obj) == FIELD ? ATSPI_ROLE_ENTRY : ATSPI_ROLE_FRAME;
}

AtspiStateSet *atspi_accessible_get_state_set(AtspiAccessible *obj) {
    GObject *set = g_object_new(G_TYPE_OBJECT, NULL);
    int kind = kind_of(obj);
    int active = kind == WINDOW && apps[app_of(obj)].active;
    if (read_text && getenv("LOSE_APP")) active = 0;
    g_object_set_data(set, "active", GINT_TO_POINTER(active));
    g_object_set_data(set, "field", GINT_TO_POINTER(kind == FIELD));
    return (AtspiStateSet *)set;
}

gboolean atspi_state_set_contains(AtspiStateSet *set, AtspiStateType state) {
    if (state == ATSPI_STATE_FOCUSED && read_text && getenv("LOSE_FIELD")) return FALSE;
    if (state == ATSPI_STATE_ACTIVE) return GPOINTER_TO_INT(g_object_get_data(G_OBJECT(set), "active"));
    if (state == ATSPI_STATE_FOCUSED || state == ATSPI_STATE_EDITABLE ||
        state == ATSPI_STATE_ENABLED || state == ATSPI_STATE_FOCUSABLE) {
        return GPOINTER_TO_INT(g_object_get_data(G_OBJECT(set), "field"));
    }
    return FALSE;
}

AtspiText *atspi_accessible_get_text_iface(AtspiAccessible *obj) {
    return kind_of(obj) == FIELD ? (AtspiText *)g_object_ref(obj) : NULL;
}

gint atspi_text_get_character_count(AtspiText *obj, GError **error) {
    (void)obj;
    (void)error;
    return (gint)strlen(FIELD_TEXT);
}

gint atspi_text_get_caret_offset(AtspiText *obj, GError **error) {
    (void)obj;
    (void)error;
    static int calls = 0;
    const char *caret = calls++ ? getenv("SECOND_CARET") : getenv("FIRST_CARET");
    if (caret) return atoi(caret);
    return CARET;
}

gint atspi_text_get_n_selections(AtspiText *obj, GError **error) {
    (void)obj;
    (void)error;
    const char *count = getenv("SELECTIONS");
    return count ? atoi(count) : 0;
}

AtspiRange *atspi_text_get_selection(AtspiText *obj, gint selection_num, GError **error) {
    (void)obj;
    (void)selection_num;
    (void)error;
    AtspiRange *range = g_new(AtspiRange, 1);
    range->start_offset = 0;
    range->end_offset = 5;
    return range;
}

gchar *atspi_text_get_text(AtspiText *obj, gint start_offset, gint end_offset, GError **error) {
    (void)obj;
    (void)error;
    read_text = 1;
    return g_strndup(FIELD_TEXT + start_offset, (gsize)(end_offset - start_offset));
}
