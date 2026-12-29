# A Runpod serverless worker that renders one project. Untested on Runpod: see ../README.md.
#
#   docker build -t fullgpu-render .                                                  # in the root of fullgpu-render
#   npx fullgpu bundle src/index.tsx --out examples/cloud/runpod/bundle --all-assets  # your project
#   docker build -t my-worker examples/cloud/runpod
FROM fullgpu-render
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/runpod && /opt/runpod/bin/pip install --no-cache-dir runpod boto3
COPY bundle /bundle
COPY handler.py /handler.py
USER node
HEALTHCHECK NONE
ENTRYPOINT ["/opt/runpod/bin/python", "-u", "/handler.py"]
