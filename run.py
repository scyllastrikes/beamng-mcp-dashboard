from flask import Flask, jsonify, request, send_from_directory
import json
import os
import socket
import threading
import time
import urllib.request
import webbrowser

PORT = 29293
DIRECTORY = os.path.dirname(os.path.abspath(__file__))
MCP_URL = "http://127.0.0.1:29292/mcp"

app = Flask(__name__, static_folder=DIRECTORY, static_url_path="")


@app.get("/")
def index():
    return send_from_directory(DIRECTORY, "index.html")


@app.get("/<path:filename>")
def static_files(filename):
    return send_from_directory(DIRECTORY, filename)


@app.post("/mcp")
def proxy_mcp():
    try:
        req = urllib.request.Request(
            MCP_URL,
            data=request.get_data(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req) as response:
            body = response.read()
            return app.response_class(body, mimetype="application/json")
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


def open_browser():
    time.sleep(1)
    host = "127.0.0.1"
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.connect(("8.8.8.8", 80))
        host = probe.getsockname()[0]
        probe.close()
    except OSError:
        pass
    url = f"http://{host}:{PORT}"
    print(f"Opening browser to {url}...")
    webbrowser.open_new_tab(url)


if __name__ == "__main__":
    threading.Thread(target=open_browser, daemon=True).start()
    print(f"Serving dashboard at http://localhost:{PORT}")
    app.run(host="0.0.0.0", port=PORT, threaded=True, use_reloader=False)
