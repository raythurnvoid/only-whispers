#include <gtk/gtk.h>
#include <string.h>

int main(int argc, char **argv) {
    gtk_init(&argc, &argv);
    GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    GtkWidget *entry = gtk_entry_new();
    gtk_container_add(GTK_CONTAINER(window), entry);
    gtk_widget_show_all(window);
    gtk_widget_grab_focus(entry);
    gdk_window_focus(gtk_widget_get_window(window), GDK_CURRENT_TIME);
    if (strcmp(argv[1], "empty") != 0) gtk_entry_set_text(GTK_ENTRY(entry), "hi 🌎!");
    if (strcmp(argv[1], "selection") == 0) {
        gtk_editable_select_region(GTK_EDITABLE(entry), 3, 4);
    } else {
        gtk_editable_set_position(GTK_EDITABLE(entry), -1);
    }
    gtk_main();
    return 0;
}
