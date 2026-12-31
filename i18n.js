const Gettext = imports.gettext;
const GLib = imports.gi.GLib;

const UUID = "system-dashboard@local";

Gettext.bindtextdomain(UUID, GLib.get_home_dir() + "/.local/share/locale");

// Look in this desklet's translations first, then in Cinnamon's
function _(text) {
    const translated = Gettext.dgettext(UUID, text);
    return translated !== text ? translated : Gettext.gettext(text);
}

module.exports = { _ };
