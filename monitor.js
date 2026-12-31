const ByteArray = imports.byteArray;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Mainloop = imports.mainloop;

const P = require("./parsers");

const CPU_SENSORS = ["k10temp", "zenpower", "coretemp"];
const DRIVE_SECONDS = 30;
const RETRY_SECONDS = 30;

// ---- Asynchronous I/O. Desklets run inside the desktop itself, so nothing here may block. ----

/** The contents of a file, or null if it cannot be read. */
function readFile(path, cancellable) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).load_contents_async(cancellable, (file, result) => {
            try {
                resolve(ByteArray.toString(file.load_contents_finish(result)[1]));
            } catch (e) {
                resolve(null);
            }
        });
    });
}

/** Names inside a folder, or [] if it cannot be read. */
function listFolder(path, cancellable) {
    return new Promise(resolve => {
        const done = () => resolve([]);
        Gio.File.new_for_path(path).enumerate_children_async("standard::name",
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, (file, result) => {
                try {
                    const listing = file.enumerate_children_finish(result);
                    listing.next_files_async(1000, GLib.PRIORITY_DEFAULT, cancellable, (l, res) => {
                        try {
                            resolve(l.next_files_finish(res).map(info => info.get_name()));
                            l.close_async(GLib.PRIORITY_DEFAULT, null, null);
                        } catch (e) {
                            done();
                        }
                    });
                } catch (e) {
                    done();
                }
            });
    });
}

/** {size, free} of the file system at path, or null. */
function readSpace(path, cancellable) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).query_filesystem_info_async("filesystem::size,filesystem::free",
            GLib.PRIORITY_DEFAULT, cancellable, (file, result) => {
                try {
                    const info = file.query_filesystem_info_finish(result);
                    resolve({
                        size: info.get_attribute_uint64("filesystem::size"),
                        free: info.get_attribute_uint64("filesystem::free")
                    });
                } catch (e) {
                    resolve(null);
                }
            });
    });
}

async function readCelsius(path, cancellable) {
    const text = path && await readFile(path, cancellable);
    return text ? Number(text) / 1000 : null;
}

/** A program that keeps running and prints lines. It is started again if it stops. */
class LineStream {
    constructor(argv, onLine, onStop) {
        this._argv = argv;
        this._onLine = onLine;
        this._onStop = onStop;
        this._retryId = 0;
        this._start();
    }

    _start() {
        this._cancellable = new Gio.Cancellable();
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            });
            launcher.setenv("LC_ALL", "C", true);
            // A personal toprc could change the columns
            launcher.setenv("HOME", "/nonexistent", true);
            launcher.setenv("XDG_CONFIG_HOME", "/nonexistent", true);
            this._process = launcher.spawnv(this._argv);
        } catch (e) {
            this._stopped();
            return;
        }
        this._reader = new Gio.DataInputStream({ base_stream: this._process.get_stdout_pipe() });
        this._readNext(this._cancellable);
    }

    _readNext(cancellable) {
        this._reader.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (reader, result) => {
            let line = null;
            try {
                line = reader.read_line_finish_utf8(result)[0];
            } catch (e) {
                // Handled as the end of the output
            }
            if (cancellable.is_cancelled()) return;
            if (line === null) {
                this._stopped();
                return;
            }
            this._onLine(line);
            if (!cancellable.is_cancelled()) this._readNext(cancellable);
        });
    }

    _stopped() {
        if (this._process) this._process.force_exit();
        this._process = null;
        this._onStop();
        this._retryId = Mainloop.timeout_add_seconds(RETRY_SECONDS, () => {
            this._retryId = 0;
            this._start();
            return GLib.SOURCE_REMOVE;
        });
    }

    close() {
        this._cancellable.cancel();
        if (this._retryId) Mainloop.source_remove(this._retryId);
        this._retryId = 0;
        if (this._process) this._process.force_exit();
        this._process = null;
    }
}

/**
 * Collects all measurements. Calls onSample(sample) at every interval, and onDrives(list),
 * onGpu(gpu or null) and onProcesses(list) whenever those have news.
 */
class Monitor {
    constructor(options, handlers) {
        this._handlers = handlers;
        this._cancellable = new Gio.Cancellable();
        this._previous = null;
        this._busy = false;
        this._streams = [];
        const interval = String(options.interval);

        if (options.gpu && GLib.find_program_in_path("nvidia-smi")) {
            this._streams.push(new LineStream(
                ["nvidia-smi", "-i", "0", "--query-gpu=" + P.GPU_FIELDS.join(","),
                    "--format=csv,noheader,nounits", "-l", interval],
                line => {
                    const gpu = P.parseGpu(line);
                    if (gpu) handlers.onGpu(gpu);
                },
                () => handlers.onGpu(null)));
        }
        if (options.processes) {
            const parser = new P.TopParser();
            this._streams.push(new LineStream(
                ["top", "-b", "-i", "-w", "200", "-d", interval],
                line => {
                    const processes = parser.feed(line);
                    if (processes) handlers.onProcesses(processes);
                },
                () => handlers.onProcesses([])));
        }

        this._sample();
        this._sampleId = Mainloop.timeout_add_seconds(options.interval, () => {
            this._sample();
            return GLib.SOURCE_CONTINUE;
        });
        this._driveId = 0;
        if (options.drives) {
            this._readDrives();
            this._driveId = Mainloop.timeout_add_seconds(DRIVE_SECONDS, () => {
                this._readDrives();
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    stop() {
        this._cancellable.cancel();
        this._streams.forEach(stream => stream.close());
        Mainloop.source_remove(this._sampleId);
        if (this._driveId) Mainloop.source_remove(this._driveId);
    }

    async _findCpuSensor() {
        const root = "/sys/class/hwmon/";
        for (const name of await listFolder(root, this._cancellable)) {
            const chip = await readFile(root + name + "/name", this._cancellable);
            if (chip && CPU_SENSORS.includes(chip.trim())) return root + name + "/temp1_input";
        }
        return null;
    }

    async _sample() {
        if (this._busy) return;     // the last round is still waiting for a slow read
        this._busy = true;
        try {
            if (this._cpuSensor === undefined) this._cpuSensor = await this._findCpuSensor();
            const read = path => readFile(path, this._cancellable).then(text => text || "");
            const [stat, cpuinfo, meminfo, route, net, disks, uptime, load, cpuTemp] =
                await Promise.all([
                    read("/proc/stat"), read("/proc/cpuinfo"), read("/proc/meminfo"),
                    read("/proc/net/route"), read("/proc/net/dev"), read("/proc/diskstats"),
                    read("/proc/uptime"), read("/proc/loadavg"),
                    readCelsius(this._cpuSensor, this._cancellable)
                ]);
            if (this._cancellable.is_cancelled()) return;

            const iface = P.parseDefaultInterface(route);
            const now = {
                time: GLib.get_monotonic_time() / 1e6,
                cpu: P.parseCpuTimes(stat),
                iface,
                traffic: iface ? P.parseTraffic(net, iface) : null,
                io: P.parseDiskIo(disks)
            };
            const before = this._previous;
            this._previous = now;
            if (!before) return;    // speeds need two readings

            const rate = (a, b) => Math.max(0, (b - a) / (now.time - before.time));
            const online = now.traffic && before.traffic && now.iface === before.iface;
            this._handlers.onSample({
                cpu: Object.assign(P.cpuUsage(before.cpu, now.cpu), P.parseCpuInfo(cpuinfo),
                    { temp: cpuTemp, load: load.split(" ")[0] }),
                memory: P.parseMemory(meminfo),
                network: {
                    iface,
                    down: online ? rate(before.traffic.rx, now.traffic.rx) : 0,
                    up: online ? rate(before.traffic.tx, now.traffic.tx) : 0
                },
                io: {
                    read: rate(before.io.read, now.io.read),
                    write: rate(before.io.written, now.io.written)
                },
                uptime: parseFloat(uptime)
            });
        } catch (e) {
            global.logError(e);
        } finally {
            this._busy = false;
        }
    }

    async _readDrives() {
        try {
            const mounts = P.parseMounts(await readFile("/proc/mounts", this._cancellable) || "");
            const names = new Map();
            for (const mount of Gio.VolumeMonitor.get().get_mounts()) {
                names.set(mount.get_root().get_path(), mount.get_name());
            }
            const drives = await Promise.all(mounts.map(async ({ device, path }) => {
                const [space, temp] = await Promise.all([
                    readSpace(path, this._cancellable), this._nvmeTemperature(device)
                ]);
                return space && space.size > 0
                    ? Object.assign(space, { path, temp, name: names.get(path) || null }) : null;
            }));
            if (!this._cancellable.is_cancelled()) this._handlers.onDrives(drives.filter(Boolean));
        } catch (e) {
            global.logError(e);
        }
    }

    /** NVMe drives report a temperature without root rights. Others do not. */
    async _nvmeTemperature(device) {
        const match = /^\/dev\/(nvme\d+)n/.exec(device);
        if (!match) return null;
        const folder = "/sys/class/nvme/" + match[1];
        const sensor = (await listFolder(folder, this._cancellable)).find(n => /^hwmon\d+$/.test(n));
        return sensor ? readCelsius(folder + "/" + sensor + "/temp1_input", this._cancellable) : null;
    }
}

module.exports = { Monitor };
