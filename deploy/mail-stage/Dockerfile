# Private staging only; no web release, panel or public listener.
# The exact independently verified Hestia checkout is a separate build context.
FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd
ENV DEBIAN_FRONTEND=noninteractive PYTHONDONTWRITEBYTECODE=1
RUN printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d \
    && chmod 755 /usr/sbin/policy-rc.d \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
      exim4-daemon-heavy=4.99.1-1ubuntu1.7 \
      dovecot-core=1:2.4.2+dfsg1-3ubuntu2.1 \
      dovecot-imapd=1:2.4.2+dfsg1-3ubuntu2.1 \
      ca-certificates openssl python3 \
    && rm -rf /var/lib/apt/lists/* \
    && for slot in 1 2 3 4 5 6 7 8; do useradd --no-create-home --uid "$((29000 + slot))" --gid mail --shell /usr/sbin/nologin "bapx-mail-$slot"; done \
    && groupadd --system bapx-mail-auth \
    && usermod -a -G mail,bapx-mail-auth Debian-exim \
    && usermod -a -G mail,bapx-mail-auth dovecot \
    && chgrp Debian-exim /usr/sbin/exim4 \
    && chmod 4750 /usr/sbin/exim4 \
    && mkdir -p /opt/bapx-mail/upstream /config /var/lib/bapx-mail /var/spool/bapx-mail \
    && rm -f /etc/exim4/exim4.conf \
    && ln -s /run/bapx-mail/exim.conf /etc/exim4/exim4.conf \
    && { test ! -e /etc/exim4/domains || rmdir /etc/exim4/domains; } \
    && ln -s /run/bapx-mail/domains /etc/exim4/domains
COPY --from=hestia install/deb/exim/exim4.conf.4.95.template /opt/bapx-mail/upstream/
COPY --from=hestia install/common/dovecot/2.4/conf.d/auth-passwdfile.conf.ext /opt/bapx-mail/upstream/
COPY --from=hestia install/common/dovecot/2.4/conf.d/90-quota.conf /opt/bapx-mail/upstream/
COPY --from=hestia LICENSE /opt/bapx-mail/upstream/LICENSE
COPY stage.py /opt/bapx-mail/stage.py
LABEL org.opencontainers.image.source="https://github.com/getwinharris/agency" \
      io.bapx.hestia.revision="d84cc0afba6e5ee785009aa04569d8a017e86a4a"
ENTRYPOINT ["python3","-B","/opt/bapx-mail/stage.py"]
