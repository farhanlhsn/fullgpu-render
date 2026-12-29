"""Runpod serverless handler: passes each job to a `fullgpu serve` that runs in the same container.

Input:  what `POST /renders` of `fullgpu serve` takes, except the project, all optional: {"composition": "Promo", "props": {...},
        "container": "mp4", "codec": "h264", "frames": [0, 299], "part": "video" | "audio"...}, or a still: {"frame": 30}.
Output: {"url": ...} with a bucket set up, or {"base64": ...} for small files, plus "result" (size, fps, frames, warnings).

Environment: BUCKET_ENDPOINT_URL, BUCKET_ACCESS_KEY_ID, BUCKET_SECRET_ACCESS_KEY and BUCKET_NAME (an S3-compatible bucket).
"""

import atexit
import base64
import json
import os
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

import runpod

PORT = int(os.environ.get("FULLGPU_PORT", "7788"))
BASE = f"http://127.0.0.1:{PORT}"
CLI = os.environ.get("FULLGPU_CLI", "/app/sdk/cli.mjs")
BUNDLE = os.environ.get("FULLGPU_BUNDLE", "/bundle")
# Runpod takes answers of up to 10 MB, and base64 makes a file a third larger.
MAX_INLINE = 7_000_000


def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(BASE + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(json.load(error).get("error", f"HTTP {error.code}")) from None


def start_server():
    """Starts the server, which only listens inside the container, and waits until it answers."""
    server = subprocess.Popen(["node", CLI, "serve", "--entry", f"project={BUNDLE}", "--port", str(PORT)])
    atexit.register(server.terminate)
    for _ in range(100):
        if server.poll() is not None:
            raise RuntimeError(f"fullgpu serve ended with code {server.returncode}")
        try:
            return call("GET", "/health")
        except OSError:
            time.sleep(0.1)
    raise RuntimeError("fullgpu serve did not start")


def deliver(job_id, path, name):
    """The finished file as something that fits in the answer of a job."""
    if os.environ.get("BUCKET_ENDPOINT_URL"):
        from runpod.serverless.utils import upload_file_to_bucket

        credentials = {
            "endpointUrl": os.environ["BUCKET_ENDPOINT_URL"],
            "accessId": os.environ["BUCKET_ACCESS_KEY_ID"],
            "accessSecret": os.environ["BUCKET_SECRET_ACCESS_KEY"],
        }
        return {"url": upload_file_to_bucket(name, path, credentials, os.environ.get("BUCKET_NAME"), job_id)}
    size = os.path.getsize(path)
    if size > MAX_INLINE:
        raise RuntimeError(f"the file has {size / 1e6:.0f} MB, too much for the answer of a job: set the BUCKET_* variables")
    with open(path, "rb") as file:
        return {"base64": base64.b64encode(file.read()).decode()}


def handler(job):
    given = job.get("input") or {}
    render = None
    try:
        render = call("POST", "/renders", {**given, "entry": "project"})["id"]  # the server checks it
        last = -1
        while True:
            state = call("GET", f"/renders/{render}")
            if state["status"] in ("done", "error", "canceled"):
                break
            percent = int(state["progress"] * 100)
            if percent >= last + 5:
                last = percent
                runpod.serverless.progress_update(job, {"progress": percent})
            time.sleep(0.25)
        if state["status"] != "done":
            return {"error": state.get("error", "the render was cancelled")}
        if not state["file"]:
            return {"result": state["result"]}  # the sound of a silent video
        with tempfile.TemporaryDirectory() as folder:
            container = state["result"].get("container") or given.get("container") or ("png" if "frame" in given else "mp4")
            name = f"render.{container}"
            path = os.path.join(folder, name)
            urllib.request.urlretrieve(BASE + state["file"], path)
            return {**deliver(job["id"], path, name), "result": state["result"]}
    except (RuntimeError, OSError) as error:
        return {"error": str(error)}
    finally:
        if render:
            try:
                call("DELETE", f"/renders/{render}")
            except (RuntimeError, OSError):
                pass


if __name__ == "__main__":
    start_server()
    runpod.serverless.start({"handler": handler})
