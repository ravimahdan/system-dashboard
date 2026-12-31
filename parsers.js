// Pure functions that turn kernel and tool output into numbers. No Cinnamon imports,
// so they can be tested with Node.

const SECTOR_BYTES = 512;       // /proc/diskstats always counts 512-byte sectors
const WHOLE_DISK = /^(nvme\d+n\d+|mmcblk\d+|(sd|vd|xvd|hd)[a-z]+)$/;

/** /proc/stat -> [all cores, core 0, core 1, ...] as {total, idle} ticks. */
function parseCpuTimes(text) {
    return text.split("\n").filter(line => /^cpu\d*\s/.test(line)).map(line => {
        // Fields after the eighth (guest time) are already counted in user time
        const ticks = line.trim().split(/\s+/).slice(1, 9).map(Number);
        return { total: ticks.reduce((a, b) => a + b, 0), idle: ticks[3] + (ticks[4] || 0) };
    });
}

/** Percent busy between two parseCpuTimes() results: {total, cores}. */
function cpuUsage(before, after) {
    const percent = after.map((now, i) => {
        const old = before[i];
        const total = old ? now.total - old.total : 0;
        if (total <= 0) return 0;
        return Math.min(100, Math.max(0, 100 * (1 - (now.idle - old.idle) / total)));
    });
    return { total: percent[0] || 0, cores: percent.slice(1) };
}

/** /proc/cpuinfo -> {model, ghz}, where ghz is the average over all cores. */
function parseCpuInfo(text) {
    const model = /^model name\s*:\s*(.+)$/m.exec(text);
    const mhz = Array.from(text.matchAll(/^cpu MHz\s*:\s*([\d.]+)/gm), m => Number(m[1]));
    return {
        model: model ? shortCpuName(model[1]) : "",
        ghz: mhz.length ? mhz.reduce((a, b) => a + b, 0) / mhz.length / 1000 : null
    };
}

function shortCpuName(name) {
    return name.replace(/\((R|TM)\)/gi, "")
        .replace(/^\d+th Gen /, "")
        .replace(/\s+(CPU\s*)?@.*$/, "")
        .replace(/\s+\d+-Core Processor$/, "")
        .replace(/\s+/g, " ").trim();
}

/** /proc/meminfo -> bytes. "used" leaves out cache, which programs can reclaim. */
function parseMemory(text) {
    const kib = name => {
        const match = new RegExp("^" + name + ":\\s+(\\d+)", "m").exec(text);
        return match ? Number(match[1]) : 0;
    };
    return {
        total: kib("MemTotal") * 1024,
        used: (kib("MemTotal") - kib("MemAvailable")) * 1024,
        swapTotal: kib("SwapTotal") * 1024,
        swapUsed: (kib("SwapTotal") - kib("SwapFree")) * 1024
    };
}

/** /proc/net/route -> the interface that carries internet traffic, or null. */
function parseDefaultInterface(text) {
    const routes = text.split("\n").slice(1).map(line => line.trim().split(/\s+/))
        .filter(f => f.length > 7 && f[1] === "00000000" && f[7] === "00000000")
        // RTF_UP must be set and RTF_REJECT must be clear.
        .filter(f => (parseInt(f[3], 16) & 0x201) === 1)
        .sort((a, b) => Number(a[6]) - Number(b[6]));
    return routes.length ? routes[0][0] : null;
}

/** /proc/net/dev -> {rx, tx} byte counters of one interface, or null. */
function parseTraffic(text, iface) {
    for (const line of text.split("\n")) {
        const colon = line.lastIndexOf(":");
        if (colon < 0 || line.slice(0, colon).trim() !== iface) continue;
        const fields = line.slice(colon + 1).trim().split(/\s+/).map(Number);
        if (!Number.isFinite(fields[0]) || !Number.isFinite(fields[8])) return null;
        return { rx: fields[0], tx: fields[8] };
    }
    return null;
}

/** /proc/diskstats -> {read, written} bytes, summed over physical disks. */
function parseDiskIo(text) {
    const io = { read: 0, written: 0 };
    for (const line of text.split("\n")) {
        const f = line.trim().split(/\s+/);
        if (!WHOLE_DISK.test(f[2]) || !Number.isFinite(Number(f[5])) || !Number.isFinite(Number(f[9]))) continue;
        io.read += Number(f[5]) * SECTOR_BYTES;
        io.written += Number(f[9]) * SECTOR_BYTES;
    }
    return io;
}

/** /proc/mounts -> [{device, path}] of local drives, one entry per device. */
function parseMounts(text) {
    const seen = new Set();
    const mounts = [];
    for (const line of text.split("\n")) {
        const [device, rawPath, type] = line.split(" ");
        if (!rawPath || !type || !device.startsWith("/dev/") || seen.has(device)) continue;
        if (device.startsWith("/dev/loop") || type === "squashfs") continue;
        // Spaces and a few other characters are written as octal, such as \040
        const path = rawPath.replace(/\\(\d{3})/g, (_m, oct) => String.fromCharCode(parseInt(oct, 8)));
        if (path === "/boot" || path.startsWith("/boot/")) continue;
        seen.add(device);
        mounts.push({ device, path });
    }
    return mounts;
}

const GPU_FIELDS = ["utilization.gpu", "memory.used", "memory.total", "temperature.gpu",
    "power.draw", "clocks.gr", "fan.speed", "name"];

/** One line of nvidia-smi CSV with GPU_FIELDS. Unsupported values become null. */
function parseGpu(line) {
    const f = line.split(",").map(s => s.trim());
    if (f.length < GPU_FIELDS.length) return null;
    const number = s => s && Number.isFinite(Number(s)) ? Number(s) : null;
    const [usage, used, total, temp, watts, mhz, fan] = f.slice(0, 7).map(number);
    return {
        usage, temp, watts, mhz, fan,
        memUsed: used === null ? null : used * 1024 * 1024,
        memTotal: total === null ? null : total * 1024 * 1024,
        name: f.slice(7).join(", ").replace(/^NVIDIA /, "")
    };
}

/** Reads the output of "top -b" line by line. */
class TopParser {
    constructor() {
        this._frame = 0;
        this._inRows = false;
        this._groups = new Map();
    }

    /**
     * Returns the finished list [{name, cpu, memory}] when a new screen begins, otherwise
     * null. Processes of the same name are added up. cpu is in percent of one core.
     */
    feed(line) {
        if (line.startsWith("top - ")) {
            const done = Array.from(this._groups.values()).sort((a, b) => b.cpu - a.cpu);
            this._groups = new Map();
            this._inRows = false;
            this._frame++;
            // The first screen shows averages since boot, not current use
            return this._frame > 2 ? done : null;
        }
        const f = line.trim().split(/\s+/);
        if (f[0] === "PID") {
            this._inRows = true;
        } else if (this._inRows && f.length >= 12) {
            const name = f.slice(11).join(" ");
            const group = this._groups.get(name) || { name, cpu: 0, memory: 0 };
            group.cpu += Number(f[8]) || 0;
            group.memory += parseTopSize(f[5]);
            this._groups.set(name, group);
        }
        return null;
    }
}

function parseTopSize(text) {
    const unit = { m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[text.slice(-1)];
    return parseFloat(text) * (unit || 1024);
}

// ---- Numbers as text ----

/** 1234567 -> "1.2 MB" */
function formatBytes(bytes) {
    const units = ["B", "kB", "MB", "GB", "TB"];
    let i = 0;
    while (bytes >= 999.5 && i < units.length - 1) {
        bytes /= 1000;
        i++;
    }
    return bytes.toFixed(i > 0 && bytes < 9.95 ? 1 : 0) + " " + units[i];
}

/** Bytes as GiB without the unit: "8.6" */
function formatGiB(bytes) {
    return (bytes / 1024 ** 3).toFixed(1);
}

function formatUptime(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor(seconds % 86400 / 3600);
    const m = Math.floor(seconds % 3600 / 60);
    return (d ? d + "d " : "") + (d || h ? h + "h " : "") + m + "m";
}

module.exports = {
    parseCpuTimes, cpuUsage, parseCpuInfo, parseMemory, parseDefaultInterface, parseTraffic,
    parseDiskIo, parseMounts, GPU_FIELDS, parseGpu, TopParser,
    formatBytes, formatGiB, formatUptime
};
