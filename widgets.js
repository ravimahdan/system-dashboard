const Clutter = imports.gi.Clutter;
const St = imports.gi.St;

const SECOND = [0xe7 / 255, 0x66 / 255, 0x24 / 255];        // orange, for a second line
const WARNING = [0xfb / 255, 0xb3 / 255, 0x15 / 255];
const CRITICAL = [0xdc / 255, 0x3c / 255, 0x3d / 255];
const TRACK = [1, 1, 1, 0.12];
const HISTORY = 60;

function levelOf(value, warning, critical) {
    if (value === null || value < warning) return null;
    return value < critical ? "warning" : "critical";
}

function levelColor(level, normal) {
    return level === "critical" ? CRITICAL : level === "warning" ? WARNING : normal;
}

/** A St.DrawingArea that calls draw(cr, width, height) and frees the context. */
function canvas(width, height, draw) {
    const area = new St.DrawingArea({ width, height });
    area.connect("repaint", () => {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        try {
            draw(cr, w, h);
        } finally {
            cr.$dispose();
        }
    });
    return area;
}

function roundedBar(cr, x, y, width, height) {
    const r = Math.min(height, width) / 2;
    cr.newSubPath();
    cr.arc(x + r, y + r, r, Math.PI / 2, 3 * Math.PI / 2);
    cr.arc(x + width - r, y + r, r, -Math.PI / 2, Math.PI / 2);
    cr.closePath();
    cr.fill();
}

/** The last HISTORY values of one or two series. Kept outside widgets to survive a redraw. */
class History {
    constructor(count) {
        this.series = Array.from({ length: count }, () => []);
    }

    push(...values) {
        values.forEach((value, i) => {
            this.series[i].push(value);
            if (this.series[i].length > HISTORY) this.series[i].shift();
        });
    }

    get peak() {
        return Math.max(0, ...this.series.map(values => Math.max(0, ...values)));
    }
}

class Graph {
    /** With max = null the scale follows the highest value, but never drops below floor. */
    constructor(history, { width, height, scale, accent, second = SECOND, track = TRACK, max = null, floor = 1 }) {
        this.actor = canvas(width, height, (cr, w, h) => {
            const line = 2 * scale;
            const top = max === null ? Math.max(floor, history.peak) : max;
            const x = i => w - line - i * (w - 2 * line) / (HISTORY - 1);
            const y = value => h - line / 2 - Math.min(1, value / top) * (h - 1.5 * line);

            cr.setSourceRGBA(...track);
            cr.rectangle(0, h - 1, w, 1);
            cr.fill();

            // Draw the first series last, so that it stays on top
            for (let s = history.series.length - 1; s >= 0; s--) {
                const values = history.series[s];
                if (values.length < 2) continue;
                const color = s === 0 ? accent : second;
                const trace = () => values.forEach((value, i) =>
                    cr.lineTo(x(values.length - 1 - i), y(value)));

                trace();
                cr.lineTo(x(0), h);
                cr.lineTo(x(values.length - 1), h);
                cr.closePath();
                cr.setSourceRGBA(...color, 0.12);
                cr.fill();

                trace();
                cr.setLineWidth(line);
                cr.setLineJoin(1);
                cr.setLineCap(1);
                cr.setSourceRGBA(...color, 1);
                cr.stroke();
            }
        });
    }

    update() {
        this.actor.queue_repaint();
    }
}

/** One small column per CPU thread. */
class CoreBars {
    constructor({ width, height, scale, accent, track = TRACK }) {
        this._cores = [];
        this.actor = canvas(width, height, (cr, w, h) => {
            const count = this._cores.length;
            if (!count) return;
            const gap = 2 * scale;
            const bar = (w - gap * (count - 1)) / count;
            this._cores.forEach((percent, i) => {
                const x = i * (bar + gap);
                cr.setSourceRGBA(...track);
                cr.rectangle(x, 0, bar, h);
                cr.fill();
                const filled = Math.max(scale, h * percent / 100);
                cr.setSourceRGBA(...accent, 1);
                cr.rectangle(x, h - filled, bar, filled);
                cr.fill();
            });
        });
    }

    update(cores) {
        this._cores = cores;
        this.actor.queue_repaint();
    }
}

/** A horizontal bar that shows how full something is. */
class Meter {
    constructor({ width, scale, accent, track = TRACK }) {
        this._percent = 0;
        this._level = null;
        this.actor = canvas(width, 6 * scale, (cr, w, h) => {
            cr.setSourceRGBA(...track);
            roundedBar(cr, 0, 0, w, h);
            if (this._percent <= 0) return;
            cr.setSourceRGBA(...levelColor(this._level, accent), 1);
            roundedBar(cr, 0, 0, Math.max(h, w * Math.min(100, this._percent) / 100), h);
        });
    }

    update(percent, level = null) {
        this._percent = percent;
        this._level = level;
        this.actor.queue_repaint();
    }
}

/** A line of text with a label on the left and a value on the right. */
class Row {
    constructor(label, { key = null, scale = 1, styleClass = "sysdash-row" } = {}) {
        this.actor = new St.BoxLayout({ style_class: styleClass });
        if (key) {
            const size = 8 * scale;
            const dot = canvas(size, size, (cr, w, h) => {
                cr.setSourceRGBA(...key, 1);
                cr.arc(w / 2, h / 2, w / 2, 0, 2 * Math.PI);
                cr.fill();
            });
            this.actor.add(dot, { y_align: St.Align.MIDDLE, y_fill: false });
        }
        this.label = new St.Label({ text: label, style_class: "sysdash-label" });
        this.value = new St.Label({ style_class: "sysdash-value" });
        this.actor.add(this.label, { expand: true, y_align: St.Align.MIDDLE, y_fill: false });
        this.actor.add(this.value, { y_align: St.Align.MIDDLE, y_fill: false });
    }

    /** level adds a sign as well as a color, so that it does not depend on color alone. */
    set(text, level = null) {
        this.value.set_text(level ? "⚠ " + text : text);
        for (const name of ["warning", "critical"]) {
            if (name === level) this.value.add_style_class_name(name);
            else this.value.remove_style_class_name(name);
        }
    }
}

/** "#338ced" or "rgb(51,140,237)" -> [r, g, b] from 0 to 1 */
function parseColor(text) {
    const [ok, color] = Clutter.Color.from_string(text);
    return ok ? [color.red / 255, color.green / 255, color.blue / 255] : [0.2, 0.55, 0.93];
}

module.exports = { SECOND, levelOf, History, Graph, CoreBars, Meter, Row, parseColor };
