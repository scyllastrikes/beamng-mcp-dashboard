import urllib.request, json

MCP_URL = "http://127.0.0.1:29292/mcp"

def call(tool, args={}):
    body = json.dumps({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":tool,"arguments":args}}).encode()
    req = urllib.request.Request(MCP_URL, data=body, headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(req) as r:
        data = json.loads(r.read())
    text = data["result"]["content"][0]["text"]
    return json.loads(text)

status = call("get_status")
vid = status["vehicle"]["id"]
print(f"vehicle.damage from get_status: {status['vehicle']['damage']}")

# Get vehicle damage tool
dmg = call("get_vehicle_damage", {"id": vid})
print(f"\nget_vehicle_damage result:")
print(json.dumps(dmg, indent=2))
