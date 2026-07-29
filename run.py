import http.server
import socketserver
import webbrowser
import threading
import os
import time
import urllib.request
import json


PORT = 29293
DIRECTORY = os.path.dirname(os.path.abspath(__file__))
MCP_URL = "http://127.0.0.1:29292/mcp"

class ProxyHTTPRequestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIRECTORY, **kwargs)

    def do_POST(self):
        if self.path == '/mcp':
            content_length = int(self.headers['Content-Length'])
            post_data = self.rfile.read(content_length)

            req = urllib.request.Request(MCP_URL, data=post_data, headers={'Content-Type': 'application/json'})
            
            try:
                with urllib.request.urlopen(req) as response:
                    body = response.read()
                    self.send_response(200)
                    self.send_header('Content-type', 'application/json')
                    self.end_headers()
                    self.wfile.write(body)
            except Exception as e:
                self.send_response(500)
                self.end_headers()
                self.wfile.write(json.dumps({"error": str(e)}).encode())
        else:
            self.send_response(404)
            self.end_headers()

class ThreadingTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    pass

def start_server():
    # Allow port reuse to avoid 'Address already in use' errors
    socketserver.TCPServer.allow_reuse_address = True
    with ThreadingTCPServer(("127.0.0.1", PORT), ProxyHTTPRequestHandler) as httpd:
        print(f"Serving dashboard at http://localhost:{PORT}")
        httpd.serve_forever()

def open_browser():
    time.sleep(1) # wait for server to bind
    url = f"http://localhost:{PORT}"
    print(f"Opening browser to {url}...")
    webbrowser.open_new_tab(url)

if __name__ == "__main__":
    os.chdir(DIRECTORY)
    # Start server in background thread so we can open browser from main
    server_thread = threading.Thread(target=start_server, daemon=True)
    server_thread.start()
    
    open_browser()
    
    # Keep main thread alive
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        print("\nShutting down server.")
