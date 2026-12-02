# The image for one container per session (adr/0002-container-per-session.md). Built on the host by build.sh, tagged
# cloudroom-sandbox:<core version>. Core runs it with the engine's --init and `sleep infinity`, then execs each agent
# as the host's agent account. The agent's home, its session folder and Core's helpers are mounted at run time, so
# nothing here may live in the agent's home.
# Debian, not Ubuntu: Ubuntu's chromium package is a snap redirect, and snaps don't run in containers.
FROM debian:13-slim

# The host's agent IDs: files the agent writes in mounted folders keep the owner they have on the host. Its home is
# the host's too, mounted at the same path; passwd names it for tools that read it there (ssh).
ARG AGENT_UID
ARG AGENT_GID
ARG AGENT_HOME=/home/cloudroom-agent

ENV LANG=C.UTF-8
ARG DEBIAN_FRONTEND=noninteractive
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Xvfb, D-Bus, AT-SPI and openbox are what computer use starts (src/computer_use); Cua Driver links libX11, libXi
# and libxkbcommon. Chromium pulls in the rest of X.
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      at-spi2-core bash ca-certificates chromium curl dbus-daemon fonts-liberation git libx11-6 libxi6 libxkbcommon0 \
      openbox procps python3 xvfb xz-utils \
 && rm -rf /var/lib/apt/lists/*

# No GPU: Chromium composites pages on the CPU, as on hosted sandboxes (install/sandbox-start.sh). No sandbox of its
# own: Core runs the container without capabilities or new privileges, so Chromium can make neither its setuid nor
# its namespace sandbox; the container is the boundary.
RUN echo 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --disable-gpu-compositing --no-sandbox"' > /etc/chromium.d/cloudroom

# Node.js 24 system-wide, verified as install.sh does: the host's /usr/local/bin/node is not mounted.
RUN set -eu; \
    case $(dpkg --print-architecture) in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo 'No Node.js build' >&2; exit 1 ;; esac; \
    dist=https://nodejs.org/dist/latest-v24.x; \
    sum=$(curl -fsS --proto '=https' --tlsv1.2 --retry 3 "$dist/SHASUMS256.txt" | grep -E " node-v24\.[0-9.]+-linux-$arch\.tar\.gz$"); \
    curl -fsS --proto '=https' --tlsv1.2 --retry 3 -o /tmp/node.tar.gz "$dist/${sum##* }"; \
    echo "${sum%% *}  /tmp/node.tar.gz" | sha256sum --check --status; \
    tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1 --no-same-owner --wildcards '*/bin/*' '*/include/*' '*/lib/*' '*/share/*'; \
    rm /tmp/node.tar.gz; \
    node --version

# The Cua Driver release and checksums the app pins (gui/plugins/computer-use/driver.ts). Only the driver itself:
# /usr/local/lib/cloudroom/cloudroom is mounted beside it as a single file.
RUN set -eu; \
    case $(dpkg --print-architecture) in \
      amd64) file=cua-driver-rs-0.69.2-linux-x86_64-binary.tar.gz sum=a5230c0e2796fe76cc32e039dcf46ddf83f5fc9f3928312a6781a3692db0e7e2 ;; \
      arm64) file=cua-driver-rs-0.69.2-linux-arm64-binary.tar.gz sum=aa3c4595db5b4ec218a3e2215e84cabcdd86e75b326579546ae1f5a796a01919 ;; \
      *) echo 'No Cua Driver build' >&2; exit 1 ;; \
    esac; \
    curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o /tmp/driver.tar.gz \
      "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.69.2/$file"; \
    echo "$sum  /tmp/driver.tar.gz" | sha256sum --check --status; \
    install -d -m 755 /usr/local/lib/cloudroom/cua-driver; \
    tar -xzf /tmp/driver.tar.gz -C /usr/local/lib/cloudroom/cua-driver --no-same-owner cua-driver; \
    chmod 755 /usr/local/lib/cloudroom/cua-driver/cua-driver; \
    rm /tmp/driver.tar.gz; \
    test "$(/usr/local/lib/cloudroom/cua-driver/cua-driver --version)" = 'cua-driver 0.69.2'

# No sudo: the session folder and the agent's home are the host's, bind-mounted without user remapping, so root here
# could leave a setuid-root file or a device node there for the host to use. Core also runs every container without
# capabilities and with no-new-privileges (runtime/sandbox.rs). The IDs may match a group Debian already has; the
# account still needs its own name.
RUN set -eu; \
    if [[ ! ${AGENT_UID:-} =~ ^[1-9][0-9]*$ || ! ${AGENT_GID:-} =~ ^[1-9][0-9]*$ || ${AGENT_HOME:-} != /* ]]; then \
      echo 'Build with the host agent account: --build-arg AGENT_UID=... --build-arg AGENT_GID=... (build.sh)' >&2; exit 1; \
    fi; \
    groupadd --non-unique --gid "$AGENT_GID" cloudroom-agent; \
    useradd --non-unique --uid "$AGENT_UID" --gid "$AGENT_GID" --no-create-home --home-dir "$AGENT_HOME" \
      --shell /bin/bash cloudroom-agent; \
    install -d -m 700 -o "$AGENT_UID" -g "$AGENT_GID" "$AGENT_HOME"

CMD ["sleep", "infinity"]
