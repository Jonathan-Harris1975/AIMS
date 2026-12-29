# Headroom compression-only companion service for AIMS.
#
# Build current CPython against Ubuntu's security-maintained system libraries.
# The runtime image is pinned to an official Ubuntu 26.04 image digest and
# receives the current signed security repository packages at build time.
# The final image contains no build toolchain and runs as an unprivileged user.
ARG UBUNTU_IMAGE=ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd
# The same pinned official Node/Alpine image already used by AIMS supplies the
# public CA bundle for builders without an explicit trusted runner CA.
ARG CA_BUNDLE_IMAGE=node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0
ARG PYTHON_VERSION=3.14.8
ARG PYTHON_SHA256=c2215904f02b175596dc49351585104f4bc20341e1c47378b26a2c274360ce73
ARG PIP_VERSION=26.2.1
ARG HEADROOM_VERSION=0.46.0
ARG MSGPACK_VERSION=1.2.3
ARG SETUPTOOLS_VERSION=83.0.0
ARG FILELOCK_VERSION=4.2.1
# FastAPI 0.165.1 telemetry passes readiness with OpenTelemetry 1.45.3;
# 1.46.0 breaks get_logger at runtime. Retain the known-good pin until verified.

FROM ${CA_BUNDLE_IMAGE} AS ca-bundle

FROM ${UBUNTU_IMAGE} AS apt-trust
COPY --from=ca-bundle /etc/ssl/certs/ca-certificates.crt /tmp/headroom-pinned-ca.crt
COPY headroom/select-build-ca.sh /tmp/select-build-ca.sh
# Verify the no-secret branch before any network operation. This exact same
# selector is used in both the build and runtime signed-package installation.
RUN /bin/sh /tmp/select-build-ca.sh /tmp/headroom-fallback-test.crt /tmp/headroom-pinned-ca.crt /nonexistent-runner-ca \
 && cmp /tmp/headroom-pinned-ca.crt /tmp/headroom-fallback-test.crt \
 && rm /tmp/headroom-fallback-test.crt

FROM apt-trust AS python-build
ARG PYTHON_VERSION
ARG PYTHON_SHA256
ARG PIP_VERSION
ARG HEADROOM_VERSION
ARG MSGPACK_VERSION
ARG SETUPTOOLS_VERSION
ARG FILELOCK_VERSION

ENV DEBIAN_FRONTEND=noninteractive
# Bounded retries absorb transient archive connection failures; fail closed
# if any signed index cannot be fetched rather than using stale metadata.
RUN --mount=type=secret,id=runner_ca,required=false \
 /bin/sh /tmp/select-build-ca.sh /tmp/headroom-runner-ca.crt /tmp/headroom-pinned-ca.crt /run/secrets/runner_ca \
 && sed -i 's|http://archive.ubuntu.com/ubuntu|https://archive.ubuntu.com/ubuntu|g; s|http://security.ubuntu.com/ubuntu|https://security.ubuntu.com/ubuntu|g' /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get -o Acquire::https::CaInfo=/tmp/headroom-runner-ca.crt -o Acquire::Retries=5 -o APT::Update::Error-Mode=any update \
 && apt-get -o Acquire::https::CaInfo=/tmp/headroom-runner-ca.crt install -y --no-install-recommends \
      build-essential ca-certificates curl pkg-config \
      libbz2-dev libffi-dev libexpat1-dev liblzma-dev libncursesw6 \
      libreadline-dev libsqlite3-dev libssl-dev uuid-dev zlib1g-dev \
 && rm -f /tmp/headroom-runner-ca.crt /tmp/headroom-pinned-ca.crt /tmp/select-build-ca.sh \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /build
RUN curl --fail --location --silent --show-error \
      "https://www.python.org/ftp/python/${PYTHON_VERSION}/Python-${PYTHON_VERSION}.tar.xz" \
      --output Python.tar.xz \
 && echo "${PYTHON_SHA256}  Python.tar.xz" | sha256sum --check --status \
 && tar -xJf Python.tar.xz --strip-components=1 \
 && ./configure --prefix=/usr/local --enable-shared --with-system-expat --with-ensurepip=install \
 && make -j"$(nproc)" \
 && make altinstall \
 && ldconfig \
 && /usr/local/bin/python3.14 -c 'import ssl, sqlite3, bz2, lzma, zlib, xml.parsers.expat; assert xml.parsers.expat.EXPAT_VERSION'

RUN /usr/local/bin/python3.14 -m venv /opt/headroom \
 && /opt/headroom/bin/pip install --no-cache-dir --upgrade \
      "pip==${PIP_VERSION}" \
      "setuptools==${SETUPTOOLS_VERSION}" \
 && /opt/headroom/bin/pip install --no-cache-dir \
      "headroom-ai==${HEADROOM_VERSION}" \
      "fastapi==0.165.0" \
      "uvicorn==0.54.0" \
      "httpx==0.29.0" \
      "msgpack==${MSGPACK_VERSION}" \
      "filelock==${FILELOCK_VERSION}" \
      "opentelemetry-api==1.45.3" \
 && /opt/headroom/bin/pip check \
 && TIKTOKEN_CACHE_DIR=/opt/headroom/tokenizer-cache /opt/headroom/bin/python -c 'import tiktoken; [tiktoken.get_encoding(name) for name in tiktoken.list_encoding_names()]' \
 && /opt/headroom/bin/pip uninstall --yes pip \
 && /opt/headroom/bin/python -c 'from importlib.metadata import version; from importlib.util import find_spec; from pathlib import Path; assert version("headroom-ai") == "0.46.0"; assert version("msgpack") == "1.2.3"; assert version("setuptools") == "83.0.0"; assert version("filelock") == "4.2.1"; assert version("opentelemetry-api") == "1.45.3"; assert find_spec("pip") is None; assert find_spec("orjson") is None; assert not any(Path("/opt/headroom/bin").glob("pip*")); from headroom._core import DiffCompressor, SmartCrusher' \
 && rm -rf /usr/local/lib/python3.14/test /usr/local/lib/python3.14/ensurepip /usr/local/lib/python3.14/ensurepip-*.dist-info /usr/local/lib/python3.14/site-packages \
      /usr/local/lib/python3.14/idlelib /usr/local/lib/python3.14/tkinter /usr/local/lib/python3.14/turtledemo \
 && rm -f /usr/local/lib/python3.14/turtle.py \
 && rm -f /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.14 /usr/local/bin/python3.14-config \
 && rm -rf /usr/local/include /usr/local/share /usr/local/lib/pkgconfig

FROM apt-trust AS headroom-runtime
ENV DEBIAN_FRONTEND=noninteractive
# Bounded retries absorb transient archive connection failures; fail closed
# if any signed index cannot be fetched rather than using stale metadata.
RUN --mount=type=secret,id=runner_ca,required=false \
 /bin/sh /tmp/select-build-ca.sh /tmp/headroom-runner-ca.crt /tmp/headroom-pinned-ca.crt /run/secrets/runner_ca \
 && sed -i 's|http://archive.ubuntu.com/ubuntu|https://archive.ubuntu.com/ubuntu|g; s|http://security.ubuntu.com/ubuntu|https://security.ubuntu.com/ubuntu|g' /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get -o Acquire::https::CaInfo=/tmp/headroom-runner-ca.crt -o Acquire::Retries=5 -o APT::Update::Error-Mode=any update \
  && apt-get -o Acquire::https::CaInfo=/tmp/headroom-runner-ca.crt upgrade -y --no-install-recommends \
      apt libapt-pkg7.0 \
  && apt-get -o Acquire::https::CaInfo=/tmp/headroom-runner-ca.crt install -y --no-install-recommends \
      ca-certificates passwd libbz2-1.0 libexpat1 libffi8 libgcc-s1 \
      libgomp1 liblzma5 libncursesw6 libreadline8 libsqlite3-0 \
      libssl3t64 libstdc++6 libuuid1 zlib1g \
 && rm -f /tmp/headroom-runner-ca.crt /tmp/headroom-pinned-ca.crt /tmp/select-build-ca.sh \
 && rm -rf /var/lib/apt/lists/* \
 && rm -f /usr/bin/pebble \
 && groupadd --gid 10001 nonroot \
 && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin nonroot

RUN mkdir -p /var/lib/headroom && chown 10001:10001 /var/lib/headroom

COPY --from=python-build /usr/local/bin/python3.14 /usr/local/bin/python3.14
COPY --from=python-build /usr/local/lib/libpython3.14.so.1.0 /usr/local/lib/libpython3.14.so.1.0
COPY --from=python-build /usr/local/lib/python3.14 /usr/local/lib/python3.14
COPY --from=python-build --chown=10001:10001 /opt/headroom /opt/headroom
COPY --chown=10001:10001 headroom/companion.py /opt/aims-headroom/

RUN LD_LIBRARY_PATH=/usr/local/lib /opt/headroom/bin/python -c 'import bz2, ctypes, lzma, readline, sqlite3, ssl, uuid, xml.parsers.expat, zlib; import sys; assert sys.version_info[:3] == (3, 14, 8); from headroom._core import DiffCompressor, SmartCrusher'

ENV LD_LIBRARY_PATH=/usr/local/lib \
    PATH=/opt/headroom/bin:/usr/local/bin:/usr/bin:/bin \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HEADROOM_HOST=0.0.0.0 \
    HEADROOM_PORT=8787 \
    HEADROOM_COMPRESS_ALLOW_REMOTE=1 \
    HEADROOM_SAVINGS_PROFILE=balanced \
    HEADROOM_MODE=token \
    HEADROOM_TARGET_RATIO=0.70 \
    HEADROOM_COMPRESS_USER_MESSAGES=true \
    HEADROOM_COMPRESS_SYSTEM_MESSAGES=false \
    HEADROOM_PROTECT_RECENT=1 \
    HEADROOM_MIN_TOKENS=250 \
    HEADROOM_KOMPRESS_BACKEND=disabled \
    HEADROOM_OFFLINE=1 \
    TIKTOKEN_CACHE_DIR=/opt/headroom/tokenizer-cache \
    HEADROOM_TELEMETRY=on \
    HEADROOM_BEACON=off \
    DO_NOT_TRACK=1 \
    HEADROOM_WORKSPACE_DIR=/var/lib/headroom \
    HEADROOM_STATELESS=false

WORKDIR /opt/aims-headroom
USER nonroot
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/opt/headroom/bin/python", "-c", "import json, urllib.request; status=json.load(urllib.request.urlopen('http://127.0.0.1:8787/readyz', timeout=5)); assert status.get('service') == 'headroom-proxy' and status.get('ready') is True"]

ENTRYPOINT ["/opt/headroom/bin/python", "-m", "uvicorn", "companion:app"]
CMD ["--host", "0.0.0.0", "--port", "8787", "--no-access-log"]
