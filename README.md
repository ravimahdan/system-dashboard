# System Dashboard

A Cinnamon desklet that shows the state of the computer in one panel.

![Two-column Cinnamon dashboard with CPU, GPU, memory, network, drives and top processes](docs/demo.png)

*A two-column layout with simulated system readings and sample processes.*

- **CPU**: use over time, use per thread, temperature, average clock, load average
- **GPU** (NVIDIA): use over time, video memory, temperature, power, fan
- **Memory** and swap
- **Network**: download and upload of the connection that carries internet traffic
- **Drives**: read and write speed, free space, NVMe temperature
- **Top processes**: processes with the same name are added up; 100% means all threads are busy

Values turn yellow, then red, with a ⚠ sign:

| Value | Yellow | Red |
|---|---|---|
| CPU temperature | 85 °C | 95 °C |
| GPU temperature | 80 °C | 88 °C |
| NVMe temperature | 70 °C | 80 °C |
| Memory, video memory, drive space | 85% full | 95% full |

The limits are at the top of `desklet.js`.

## Appearance

The desklet uses Cinnamon’s desklet background, text and slider accent. Warning colors and symbols still indicate high readings. Disable **Follow the Cinnamon theme** under **Look → Colors** to use your own graph and background colors.

## Install

Download and extract the [source archive](https://github.com/ravimahdan/system-dashboard/archive/refs/heads/main.zip) or clone the repository. Open a terminal in the project directory and choose **one** installation method.

### Current user

```bash
bash install.sh --user
```

This copies the desklet to `~/.local/share/cinnamon/desklets/system-dashboard@local`. No administrator privileges are needed.

### All users

```bash
sudo bash install.sh --system
```

This copies the desklet to `/usr/share/cinnamon/desklets/system-dashboard@local`. Each user enables it separately and keeps their own settings.

### Enable and update

Open **System Settings → Desklets → Manage**, select **System Dashboard** and click **+**. If it is missing, sign out and back in.

To update, rerun the same command from the new version and sign out and back in. If you previously installed a symbolic link, move the link aside first. Avoid keeping both a user and a system copy.

## Requirements

`top` (package `procps`), and `nvidia-smi` for the GPU card. Without `nvidia-smi` the card stays hidden.

## Development

`parsers.js` holds the parsing and has no Cinnamon imports. Test it with `node --test tests/`.

## More for Cinnamon

- [Arc Deck](https://github.com/ravimahdan/arc-deck): a start menu that shows all your apps at once
- [Arclight](https://github.com/ravimahdan/arclight): a calm theme, dark or light, in six accent colours
- [TODO Plus](https://github.com/ravimahdan/todo-plus): a task list on the desktop, with reminders and undo
- [Per-monitor brightness](https://github.com/ravimahdan/per-monitor-brightness): a brightness slider for each monitor

## Licence

GPL-3.0, see [LICENSE](LICENSE).
