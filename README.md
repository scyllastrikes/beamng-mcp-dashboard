# BeamNG.drive MCP Dashboard

A high-performance, browser-based telemetry and control dashboard for BeamNG.drive, built using the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/).

![BeamNG Dashboard]
## Features

* **Zero-Latency Controls:** Priority queue system ensures your keyboard/on-screen inputs bypass telemetry polling and execute instantly in-game.
* **12Hz Live Telemetry:** Real-time data streams utilizing a multi-threaded Python proxy server for high throughput.
* **BeamNG Aesthetic:** Authentic UI matching BeamNG's charcoal and orange design language.
* **Modular Presets:**
  * 🛣️ **FREEROAM:** The ultimate full-screen layout.
  * 🏁 **RACE:** Enlarged speedometer/tachometer and focused vitals.
  * 🏎️ **DRIFT:** Enlarged G-Force canvas to track oversteer and steering angle.
  * ⚡ **CHAOS:** Unleash havoc with Super Jumps, Tornado Spins, Zero-G, and Anvil drops!
  * 🐛 **DEBUG:** Live JSON data dump of raw telemetry.
  * ⏱️ **MINIMAL:** Clean, full-screen speedometer and gear indicator.
* **Advanced Visualizations:** Logarithmic damage calculation, segmented RPM digital tacho, dynamic G-Force trailing canvas, and rolling speed history charts.

## Prerequisites

1. **Python 3.x** installed on your system.
2. **BeamNG.drive** (v0.38 or later recommended).


## Installation

1. Clone this repository:
   ```bash
   git clone https://github.com/yourusername/beamng-dashboard.git
   cd beamng-dashboard
   ```
2. Ensure BeamNG.drive is running and a vehicle is spawned.
3. Start the dashboard server:
   ```bash
   python run.py
   ```
4. A new browser tab will automatically open to `http://localhost:29293`.

## How It Works

The browser dashboard runs locally and communicates with the game through `run.py`.

* **CORS Proxy:** Modern web browsers block cross-origin requests by default. The Python backend (`run.py`) acts as a proxy, receiving requests from the browser and forwarding them to the game's internal HTTP server (`127.0.0.1:29292/mcp`).
* **Multi-Threading:** `run.py` utilizes `ThreadingTCPServer` to handle high-frequency concurrent polling (12Hz) without dropping connections.
* **Priority Queue:** The JavaScript frontend (`app.js`) separates bulky telemetry polls from manual control inputs. When you press a button to steer or apply throttle, it instantly flushes the command to the game rather than waiting in the telemetry queue.

## Controls

* **W / Up Arrow:** Throttle
* **S / Down Arrow:** Brake
* **A / Left Arrow:** Steer Left
* **D / Right Arrow:** Steer Right

## Customization

You can easily modify the dashboard by editing the HTML, CSS, or JS files:
* `index.html`: Contains all the UI structures and modular presets.
* `style.css`: All styling, utilizing CSS variables for easy color theme swaps.
* `app.js`: Frontend logic, data polling, and canvas drawing.

## License

MIT License
