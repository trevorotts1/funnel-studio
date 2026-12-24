# F101 — worker image recipe for the sandbox (Design 4, Design 6).
#
# Built as linux/amd64 by engine/image/build.sh, never by a test. The pinned
# pack (F95, F114) is unpacked into the build context's pack/ folder before the
# build. No secret is passed as an ARG, an ENV or a COPY: the model key is added
# at the sandbox firewall on the way out, and a job's own secrets arrive only
# in its process environment at run time.
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    UFA_PACK_ROOT=/opt/ufa/pack \
    PYTHONPATH=/opt/ufa:/opt/ufa/pack/86-ultimate-funnel-ai \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ufa/browsers

# Skill 6's browser runtime: Playwright's Python client and one headless
# Chromium with its system libraries. The version is Skill 71's own test pin.
# procps is the ps command Skill 6 knows its own browser and its lock's owner by.
RUN python -m pip install --no-cache-dir "playwright==1.64.0" \
    && python -m playwright install --with-deps chromium \
    && apt-get install -y --no-install-recommends procps \
    && chmod -R a+rX /opt/ufa/browsers

# The hosts start skill scripts with a clean environment, without the ENV above,
# so every Python in the image sets the browser folder itself when it starts.
RUN echo 'import os; os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", "/opt/ufa/browsers")' > "$(python -c 'import site; print(site.getsitepackages()[0])')/ufa_browsers.pth"

# What the packed skills import: Pillow and jsonschema at Skill 71's own test
# pins, click and requests as Skill 44's setup.py asks.
RUN python -m pip install --no-cache-dir "pillow==11.3.0" "jsonschema==4.23.0" "click>=8.0.0" "requests>=2.28.0"

# The program Skill 6 reads an installed page back with, at the version its
# gates.json asks for. The hosts give it no settings, so its command carries them.
RUN python -c "import hashlib, io, tarfile, urllib.request; \
data = urllib.request.urlopen('https://registry.npmjs.org/agent-browser/-/agent-browser-0.27.0.tgz').read(); \
assert hashlib.sha256(data).hexdigest() == '62ef3bc80c75fc68cd70a45ec4ce981a67a4a95737580b67e8a4709afc28d875', 'agent-browser is not the checked file'; \
open('/opt/ufa/agent-browser', 'wb').write(tarfile.open(fileobj=io.BytesIO(data)).extractfile('package/bin/agent-browser-linux-x64').read())" \
    && chrome="$(ls /opt/ufa/browsers/chromium-*/chrome-linux*/chrome)" \
    && test -x "$chrome" \
    && printf '#!/bin/sh\nexport AGENT_BROWSER_EXECUTABLE_PATH="%s" AGENT_BROWSER_ARGS=--no-sandbox\nexec /opt/ufa/agent-browser "$@"\n' "$chrome" > /usr/local/bin/agent-browser \
    && chmod 755 /opt/ufa/agent-browser /usr/local/bin/agent-browser \
    && agent-browser --version | grep -qx 'agent-browser 0.27.0'

# The database driver for the engine's cloud store.
COPY engine/requirements.txt /opt/ufa/engine/requirements.txt
RUN python -m pip install --no-cache-dir -r /opt/ufa/engine/requirements.txt

# The host code build.sh put in the context (api, host, fetch_pack.py) and the
# pinned pack are the only code in the image. Nothing else from the build host
# is copied: no environment file, no secret file, no test.
COPY engine/ /opt/ufa/engine/
COPY pack/ /opt/ufa/pack/

RUN useradd --create-home --home-dir /vercel/sandbox --shell /bin/bash --uid 1000 ubuntu \
    && mkdir -p /vercel/sandbox /opt/ufa \
    && chown -R ubuntu:ubuntu /vercel/sandbox /opt/ufa

USER ubuntu
WORKDIR /vercel/sandbox

CMD ["python3", "-m", "engine.host.runner", "--help"]
