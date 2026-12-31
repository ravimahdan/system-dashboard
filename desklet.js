const Desklet = imports.ui.desklet;
const GLib = imports.gi.GLib;
const Settings = imports.ui.settings;
const St = imports.gi.St;
const Util = imports.misc.util;

const { _ } = require("./i18n");
const { Monitor } = require("./monitor");
const { formatBytes, formatGiB, formatUptime } = require("./parsers");
const { SECOND, levelOf, History, Graph, CoreBars, Meter, Row, parseColor } = require("./widgets");

const COLUMN_WIDTH = 300;
const FONT_SIZE = 13;
const PROCESS_COUNT = 5;
const SYSTEM_MONITOR = "gnome-system-monitor";

// Where a value turns yellow, then red
const CPU_TEMP = [85, 95];
const GPU_TEMP = [80, 88];
const NVME_TEMP = [70, 80];
const FULL = [85, 95];

// setting key -> property on the desklet
const LOOK = {
    "follow-system-theme": "followSystemTheme",
    "columns": "columns",
    "scale": "scale",
    "background-color": "backgroundColor",
    "background-opacity": "backgroundOpacity",
    "accent-color": "accentColor",
    "hidden-drives": "hiddenDrives"
};
const SOURCES = {
    "interval": "interval",
    "show-cpu": "showCpu",
    "show-gpu": "showGpu",
    "show-memory": "showMemory",
    "show-network": "showNetwork",
    "show-drives": "showDrives",
    "show-processes": "showProcesses"
};

const percentText = value => value === null ? "–" : Math.round(value) + "%";
const celsius = value => Math.round(value) + " °C";

// The slider accent is defined by the Cinnamon theme, independently of GTK.
function themePalette(context) {
    // St rejects empty inline declarations. Padding does not affect color lookup.
    const node = style => St.ThemeNode.new(context, context.get_root_node(), context.get_theme(),
        St.Widget.$gtype, null, style, null, "padding: 0;", false);
    const rgb = color => [color.red, color.green, color.blue].map(channel => channel / 255);
    const ink = rgb(node("desklet-with-borders").get_foreground_color());
    const [found, color] = node("popup-slider-menu-item").lookup_color("-slider-active-background-color", false);
    const accent = found && color.alpha ? rgb(color) : ink;
    const second = accent.some((channel, i) => Math.abs(channel - ink[i]) > 0.2) ? ink : SECOND;
    return { accent, second, track: [...ink, 0.15] };
}

class SystemDashboard extends Desklet.Desklet {
    _init(metadata, deskletId) {
        super._init(metadata, deskletId);

        this.settings = new Settings.DeskletSettings(this, metadata.uuid, deskletId);
        // The destroy signal is synchronous. Waiting for the fade-out to finish
        // can unregister the replacement instance's settings after a reload.
        this.connect("destroy", () => this._dispose());
        for (const key in LOOK) this.settings.bind(key, LOOK[key], () => this._build());
        for (const key in SOURCES) this.settings.bind(key, SOURCES[key], () => this._restart());

        if (GLib.find_program_in_path(SYSTEM_MONITOR)) {
            this._menu.addAction(_("Open System Monitor"), () => Util.spawn([SYSTEM_MONITOR]));
        }
        this._themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._themeId = this._themeContext.connect("changed", () => {
            if (this.followSystemTheme) this._build();
        });
        this._uiScaleId = global.connect("scale-changed", () => this._build());
        this._restart();
    }

    _dispose() {
        this._themeContext.disconnect(this._themeId);
        global.disconnect(this._uiScaleId);
        this._monitor.stop();
        this.settings.finalize();
    }

    /** Start measuring from the beginning. */
    _restart() {
        if (this._monitor) this._monitor.stop();
        this._history = {
            cpu: new History(1), gpu: new History(1), network: new History(2), io: new History(2)
        };
        this._last = {};
        this._build();
        this._monitor = new Monitor({
            interval: this.interval,
            gpu: this.showGpu,
            drives: this.showDrives,
            processes: this.showProcesses
        }, {
            onSample: sample => {
                this._history.cpu.push(sample.cpu.total);
                this._history.network.push(sample.network.down, sample.network.up);
                this._history.io.push(sample.io.read, sample.io.write);
                this._show("sample", sample);
            },
            onGpu: gpu => {
                if (gpu) this._history.gpu.push(gpu.usage || 0);
                this._show("gpu", gpu);
            },
            onDrives: drives => this._show("drives", drives),
            onProcesses: processes => this._show("processes", processes)
        });
    }

    // ---- Building ----

    /** Draw everything again, for example after a change of size or color. */
    _build() {
        this._px = this.scale * global.ui_scale;
        const palette = this.followSystemTheme ? themePalette(this._themeContext)
            : { accent: parseColor(this.accentColor), second: SECOND };
        const accent = palette.accent.map(channel => Math.round(channel * 255)).join(",");
        this._titleStyle = `border-left: 3px solid rgb(${accent}); padding-left: 0.45em;`;
        this._size = { width: COLUMN_WIDTH * this._px, scale: this._px, ...palette };
        this._updaters = { sample: [], gpu: [], drives: [], processes: [] };

        const root = new St.BoxLayout({
            style_class: this.followSystemTheme ? "desklet-with-borders sysdash" : "sysdash sysdash-custom"
        });
        let style = `font-size: ${FONT_SIZE * this.scale}px; padding: 0.46em; `;
        if (!this.followSystemTheme) {
            const [r, g, b] = parseColor(this.backgroundColor).map(c => Math.round(c * 255));
            style += `background-color: rgba(${r},${g},${b},${this.backgroundOpacity / 100});`;
        }
        root.set_style(style);

        const cards = [
            this._buildHeader(),
            this.showCpu && this._buildCpu(),
            this.showGpu && this._buildGpu(),
            this.showMemory && this._buildMemory(),
            this.showNetwork && this._buildNetwork(),
            this.showDrives && this._buildDrives(),
            this.showProcesses && this._buildProcesses()
        ].filter(Boolean);
        const columns = Math.min(this.columns, cards.length);
        // With two columns the processors go left, and everything else right
        const split = columns === 1 ? cards.length
            : 1 + [this.showCpu, this.showGpu, this.showMemory].filter(Boolean).length;
        for (const part of [cards.slice(0, split), cards.slice(split)]) {
            if (!part.length) continue;
            const column = new St.BoxLayout({ vertical: true, style_class: "sysdash-column" });
            part.forEach(card => column.add_actor(card));
            root.add_actor(column);
        }

        const old = this._root;
        this._root = root;
        this.setContent(root);
        if (old) old.destroy();
        for (const topic in this._last) this._show(topic, this._last[topic]);
    }

    /** Remember the newest values of a topic and hand them to the cards that show it. */
    _show(topic, data) {
        this._last[topic] = data;
        this._updaters[topic].forEach(update => update(data));
    }

    _card(...children) {
        const card = new St.BoxLayout({ vertical: true, style_class: "sysdash-card" });
        children.forEach(child => card.add_actor(child.actor));
        return card;
    }

    _title(text) {
        const title = new Row(text, { styleClass: "sysdash-title" });
        title.actor.set_style(this._titleStyle);
        return title;
    }

    _graph(history, options) {
        return new Graph(history, Object.assign({ height: 36 * this._px }, this._size, options));
    }

    _buildHeader() {
        const title = new Row(GLib.get_host_name(), { styleClass: "sysdash-title" });
        title.actor.add_style_class_name("sysdash-header");
        this._updaters.sample.push(({ uptime }) => title.set(_("up %s").format(formatUptime(uptime))));
        const header = this._card(title);
        header.add_style_class_name("sysdash-heading");
        return header;
    }

    _buildCpu() {
        const title = this._title(_("CPU"));
        const temp = new Row(_("Temperature"));
        const clock = new Row(_("Average clock"));
        const load = new Row(_("Load average"));
        const graph = this._graph(this._history.cpu, { max: 100 });
        const cores = new CoreBars(Object.assign({ height: 18 * this._px }, this._size));
        this._updaters.sample.push(({ cpu }) => {
            title.label.set_text(cpu.model || _("CPU"));
            title.set(percentText(cpu.total));
            temp.actor.visible = cpu.temp !== null;
            if (cpu.temp !== null) temp.set(celsius(cpu.temp), levelOf(cpu.temp, ...CPU_TEMP));
            clock.actor.visible = cpu.ghz !== null;
            if (cpu.ghz !== null) clock.set(cpu.ghz.toFixed(1) + " GHz");
            load.set(cpu.load);
            graph.update();
            cores.update(cpu.cores);
        });
        return this._card(title, graph, cores, temp, clock, load);
    }

    _buildGpu() {
        const title = this._title(_("GPU"));
        const graph = this._graph(this._history.gpu, { max: 100 });
        const memory = new Row(_("Video memory"));
        const meter = new Meter(this._size);
        const temp = new Row(_("Temperature"));
        const power = new Row(_("Power"));
        const fan = new Row(_("Fan"));
        const card = this._card(title, graph, memory, meter, temp, power, fan);
        card.hide();        // until there is a GPU that can be read
        this._updaters.gpu.push(gpu => {
            card.visible = gpu !== null;
            if (!gpu) return;
            title.label.set_text(gpu.name);
            title.set(percentText(gpu.usage));
            graph.update();
            const hasMemory = gpu.memUsed !== null && gpu.memTotal > 0;
            memory.actor.visible = meter.actor.visible = hasMemory;
            if (hasMemory) {
                const percent = 100 * gpu.memUsed / gpu.memTotal;
                const level = levelOf(percent, ...FULL);
                memory.set(`${formatGiB(gpu.memUsed)} / ${formatGiB(gpu.memTotal)} GiB`, level);
                meter.update(percent, level);
            }
            temp.actor.visible = gpu.temp !== null;
            if (gpu.temp !== null) temp.set(celsius(gpu.temp), levelOf(gpu.temp, ...GPU_TEMP));
            power.actor.visible = gpu.watts !== null;
            if (gpu.watts !== null) power.set(Math.round(gpu.watts) + " W");
            fan.actor.visible = gpu.fan !== null;
            if (gpu.fan !== null) fan.set(gpu.fan === 0 ? _("off") : gpu.fan + "%");
        });
        return card;
    }

    _buildMemory() {
        const title = this._title(_("Memory"));
        const meter = new Meter(this._size);
        const used = new Row(_("In use"));
        const swap = new Row(_("Swap"));
        this._updaters.sample.push(({ memory }) => {
            const percent = memory.total ? 100 * memory.used / memory.total : 0;
            const level = levelOf(percent, ...FULL);
            title.set(percentText(percent), level);
            meter.update(percent, level);
            used.set(`${formatGiB(memory.used)} / ${formatGiB(memory.total)} GiB`);
            swap.actor.visible = memory.swapTotal > 0;
            swap.set(`${formatGiB(memory.swapUsed)} / ${formatGiB(memory.swapTotal)} GiB`);
        });
        return this._card(title, meter, used, swap);
    }

    /** A graph of two speeds. Its scale is given by the peak in the title. */
    _speedParts(titleText, history, firstName, secondName) {
        const title = this._title(titleText);
        const graph = this._graph(history, { floor: 100e3 });
        const first = new Row(firstName, { key: this._size.accent, scale: this._px });
        const second = new Row(secondName, { key: this._size.second, scale: this._px });
        return {
            title, parts: [title, graph, first, second],
            update: (a, b) => {
                title.set(_("peak %s/s").format(formatBytes(history.peak)));
                title.value.add_style_class_name("sysdash-note");
                first.set(formatBytes(a) + "/s");
                second.set(formatBytes(b) + "/s");
                graph.update();
            }
        };
    }

    _buildNetwork() {
        const speed = this._speedParts(_("Network"), this._history.network, _("Download"), _("Upload"));
        this._updaters.sample.push(({ network }) => {
            speed.title.label.set_text(network.iface
                ? _("Network (%s)").format(network.iface) : _("Network (offline)"));
            speed.update(network.down, network.up);
        });
        return this._card(...speed.parts);
    }

    _buildDrives() {
        const speed = this._speedParts(_("Drives"), this._history.io, _("Read"), _("Write"));
        this._updaters.sample.push(({ io }) => speed.update(io.read, io.write));

        const list = new St.BoxLayout({ vertical: true, style_class: "sysdash-list" });
        const hidden = this.hiddenDrives.split(",").map(path => path.trim());
        this._updaters.drives.push(drives => {
            list.destroy_all_children();
            for (const drive of drives.filter(d => !hidden.includes(d.path))) {
                const percent = 100 * (1 - drive.free / drive.size);
                const full = levelOf(percent, ...FULL);
                const hot = levelOf(drive.temp, ...NVME_TEMP);
                const row = new Row(this._driveName(drive));
                const free = _("%s free").format(formatBytes(drive.free));
                row.set(drive.temp === null ? free : celsius(drive.temp) + " · " + free,
                    [full, hot].includes("critical") ? "critical" : full || hot);
                const meter = new Meter(this._size);
                meter.update(percent, full);
                list.add_actor(row.actor);
                list.add_actor(meter.actor);
            }
        });
        return this._card(...speed.parts, { actor: list });
    }

    _driveName(drive) {
        if (drive.path === "/") return _("System");
        if (drive.path === "/home") return _("Home");
        return drive.name || GLib.path_get_basename(drive.path);
    }

    _buildProcesses() {
        const title = this._title(_("Top processes"));
        title.set(_("CPU · memory"));
        title.value.add_style_class_name("sysdash-note");
        const rows = Array.from({ length: PROCESS_COUNT }, () => new Row(" "));
        const threads = GLib.get_num_processors();
        this._updaters.processes.push(processes => rows.forEach((row, i) => {
            const process = processes[i];
            row.label.set_text(process ? process.name : " ");
            // Same scale as the CPU card: 100% means all threads are busy
            row.set(process
                ? `${(process.cpu / threads).toFixed(1)}% · ${formatBytes(process.memory)}` : "");
        }));
        return this._card(title, ...rows);
    }
}

function main(metadata, deskletId) {
    return new SystemDashboard(metadata, deskletId);
}
