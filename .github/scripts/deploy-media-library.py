"""Install Media's RPC entrypoint before Enter can bind it on the first rollout."""

import json
import os
import subprocess
import sys
import tomllib
from pathlib import Path
from urllib.request import Request, urlopen


def deploy(environment, enter_will_deploy):
    if environment not in ("staging", "production"):
        raise ValueError("Expected staging or production")
    config = Path("media.pollinations.ai/wrangler.toml")
    original = config.read_text()
    services = tomllib.loads(original)["env"][environment]["services"]
    receipts = next(s for s in services if s["binding"] == "LIBRARY_RECEIPTS")
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    request = Request(
        f"https://api.cloudflare.com/client/v4/accounts/{account}/workers/scripts/{receipts['service']}/settings",
        headers={"Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"]},
    )
    with urlopen(request, timeout=30) as response:
        bindings = json.load(response)["result"]["bindings"]
    ready = any(b["name"] == "MEDIA_LIBRARY" and b["type"] == "service" for b in bindings)
    if not ready and not enter_will_deploy:
        raise SystemExit("The first Media library rollout needs both Media and Enter. Select all.")

    # Existing Enter installations already export LibraryReceipts once they bind MediaLibrary.
    # On a first install, deploy Media without the reverse binding, then deploy Enter.
    # The workflow finishes by deploying Media with its complete configuration.
    try:
        if not ready:
            block = (f'[[env.{environment}.services]]\nbinding = "LIBRARY_RECEIPTS"\n'
                     f'service = "{receipts["service"]}"\nentrypoint = "LibraryReceipts"\n')
            if original.count(block) != 1:
                raise ValueError("Unexpected Media receipts binding")
            config.write_text(original.replace(block, ""))
        subprocess.run(["npm", "run", f"deploy:{environment}", "--workspace", "media.pollinations.ai"], check=True)
    finally:
        if not ready:
            config.write_text(original)
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print(f"bootstrap={str(not ready).lower()}", file=output)


if __name__ == "__main__":
    deploy(sys.argv[1], sys.argv[2] == "true")
