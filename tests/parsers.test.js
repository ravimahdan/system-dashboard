const test = require("node:test");
const assert = require("node:assert");
const P = require("../parsers.js");

test("CPU use is the busy share between two readings, without counting guest time twice", () => {
    const before = P.parseCpuTimes("cpu  100 0 0 100 0 0 0 0 50 0\ncpu0 100 0 0 100 0 0 0 0 50 0\nintr 5\n");
    const after = P.parseCpuTimes("cpu  125 0 0 165 10 0 0 0 99 0\ncpu0 200 0 0 100 0 0 0 0 99 0\nintr 9\n");
    assert.deepStrictEqual(P.cpuUsage(before, after), { total: 25, cores: [100] });
    assert.strictEqual(P.cpuUsage(after, after).total, 0);
});

test("CPU name is shortened and clocks are averaged", () => {
    const info = "model name\t: AMD Ryzen 7 9800X3D 8-Core Processor\ncpu MHz\t\t: 3000.0\n\n" +
        "model name\t: AMD Ryzen 7 9800X3D 8-Core Processor\ncpu MHz\t\t: 5000.0\n";
    assert.deepStrictEqual(P.parseCpuInfo(info), { model: "AMD Ryzen 7 9800X3D", ghz: 4 });
    assert.strictEqual(P.parseCpuInfo("model name : Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz").model,
        "Intel Core i7-8700");
});

test("memory in use leaves out cache", () => {
    const m = P.parseMemory("MemTotal: 100 kB\nMemFree: 5 kB\nMemAvailable: 70 kB\nSwapTotal: 10 kB\nSwapFree: 8 kB\n");
    assert.deepStrictEqual(m, { total: 102400, used: 30720, swapTotal: 10240, swapUsed: 2048 });
});

test("the default route with the lowest metric wins", () => {
    const route = "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n" +
        "wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\n" +
        "eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\n" +
        "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\n";
    assert.strictEqual(P.parseDefaultInterface(route), "eth0");
    assert.strictEqual(P.parseDefaultInterface("Iface\tDestination\n"), null);
});

test("traffic is read even when the counter touches the colon", () => {
    const dev = "Inter-|\n face |bytes\n  eth0:1000 1 0 0 0 0 0 0 200 1 0 0 0 0 0 0\n";
    assert.deepStrictEqual(P.parseTraffic(dev, "eth0"), { rx: 1000, tx: 200 });
    assert.strictEqual(P.parseTraffic(dev, "wlan0"), null);
});

test("disk traffic counts whole disks, not their partitions again", () => {
    const stats = "259 0 nvme1n1 1 0 10 0 1 0 20 0 0 0 0\n259 1 nvme1n1p1 1 0 10 0 1 0 20 0 0 0 0\n" +
        "8 0 sda 1 0 2 0 1 0 4 0 0 0 0\n8 1 sda1 1 0 2 0 1 0 4 0 0 0 0\n7 0 loop0 1 0 9 0 1 0 9 0 0 0 0\n";
    assert.deepStrictEqual(P.parseDiskIo(stats), { read: 12 * 512, written: 24 * 512 });
});

test("mounts keep real drives once, with spaces decoded", () => {
    const mounts = "tmpfs /run tmpfs rw 0 0\n/dev/sda1 / ext4 rw 0 0\n/dev/sda1 /var/bind ext4 rw 0 0\n" +
        "/dev/sda2 /boot/efi vfat rw 0 0\n/dev/loop3 /snap/x squashfs ro 0 0\n/dev/sdb2 /media/One\\040Touch exfat rw 0 0\n";
    assert.deepStrictEqual(P.parseMounts(mounts), [
        { device: "/dev/sda1", path: "/" }, { device: "/dev/sdb2", path: "/media/One Touch" }]);
});

test("GPU values that are not supported become null", () => {
    const gpu = P.parseGpu("17, 892, 16303, 40, 34.36, 840, [N/A], NVIDIA GeForce RTX 5070 Ti");
    assert.strictEqual(gpu.usage, 17);
    assert.strictEqual(gpu.memUsed, 892 * 1024 ** 2);
    assert.strictEqual(gpu.fan, null);
    assert.strictEqual(gpu.name, "GeForce RTX 5070 Ti");
    assert.strictEqual(P.parseGpu("No devices were found"), null);
});

test("top output skips the first screen, and adds up processes of the same name", () => {
    const parser = new P.TopParser();
    const screen = rows => ["top - 15:41:47 up 31 min", "Tasks: 539 total", "",
        "    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND"].concat(rows);
    const row = (cpu, res, name) => `1 me 20 0 1.5g ${res} 10 S ${cpu} 0.0 0:01.00 ${name}`;
    const lines = [...screen([row(99, 1, "old")]),
        ...screen([row(5, 1024, "cinnamon"), row(4, "1.5g", "chrome"), row(3, 1024, "chrome"), row(1, 1, "Web Content")]),
        ...screen([])];
    const results = lines.map(l => parser.feed(l)).filter(Boolean);
    assert.strictEqual(results.length, 1);
    assert.deepStrictEqual(results[0].map(p => [p.name, p.cpu]), [["chrome", 7], ["cinnamon", 5], ["Web Content", 1]]);
    assert.strictEqual(results[0][0].memory, 1.5 * 1024 ** 3 + 1024 ** 2);
});

test("numbers as text", () => {
    assert.deepStrictEqual([0, 999, 1234567, 142e9, 9.97e6, 999.9e3].map(P.formatBytes),
        ["0 B", "999 B", "1.2 MB", "142 GB", "10 MB", "1.0 MB"]);
    assert.strictEqual(P.formatUptime(59), "0m");
    assert.strictEqual(P.formatUptime(90061), "1d 1h 1m");
});

test("down and rejected routes cannot override a working default route", () => {
    const routes = [
        "Iface Destination Gateway Flags RefCnt Use Metric Mask",
        "old0 00000000 00000000 0000 0 0 0 00000000",
        "reject0 00000000 00000000 0201 0 0 1 00000000",
        "eth0 00000000 00000000 0003 0 0 10 00000000"
    ];
    assert.equal(P.parseDefaultInterface(routes.join("\n")), "eth0");
});

test("partial readings do not propagate invalid numbers", () => {
    assert.deepEqual(P.cpuUsage([], []), { total: 0, cores: [] });
    assert.equal(P.parseTraffic("eth0: 100 0", "eth0"), null);
    assert.deepEqual(P.parseDiskIo("8 0 sda 1"), { read: 0, written: 0 });
    assert.deepEqual(P.parseMounts("/dev/sda"), []);
    assert.equal(P.parseGpu("1x, 2, 3, 4, 5, 6, 7, GPU").usage, null);
});
