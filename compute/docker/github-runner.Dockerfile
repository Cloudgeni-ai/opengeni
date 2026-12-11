# syntax=docker/dockerfile:1.7
# A GitHub Actions runner for compute's runner pools (ADR 23): GitHub's own
# runner image, a Docker engine for jobs, and a command that starts the
# runner with the just-in-time configuration a pool gives each sandbox.
# Build context: the compute/ directory.
#
#   docker build -f docker/github-runner.Dockerfile -t github-runner .
#
# A pool's base template is this image, or one built FROM it with a
# project's own tools; its warm templates are saved from sandboxes of it.
# Jobs run as `runner` (uid 1001, passwordless sudo, in the docker group)
# in /home/runner/_work, as on GitHub's own runners.
#
# Everything that goes in is pinned, so a build is reproducible and a
# refresh is a change of the versions below: GitHub's runner image by
# release and digest (the runner, its .NET and its Node), Ubuntu's
# packages and security updates by a snapshot of Ubuntu's archive, and
# Docker's packages by version. A layer cache can then never hold back an
# update, and an update never arrives unannounced.
ARG RUNNER_VERSION=2.339.0
ARG RUNNER_DIGEST=sha256:10b27a808cadac719f97ba54e0aad3f97de2809fae33a9d7c0e7173147952359

FROM ghcr.io/actions/actions-runner:${RUNNER_VERSION}@${RUNNER_DIGEST}
ARG RUNNER_VERSION
# A time of snapshot.ubuntu.com: Ubuntu's archive, security updates
# included, as it was then.
ARG UBUNTU_SNAPSHOT=20261211T000000Z
ARG CONTAINERD_VERSION=2.4.3-1
ARG DOCKER_VERSION=29.10.2-1
ARG BUILDX_VERSION=0.39.1-1
ARG COMPOSE_VERSION=5.8.1-1
USER root
# GitHub's image carries Docker's static binaries too; the packages below
# are the Docker that runs. The copies go in a layer of their own, so the
# image holds one Docker, a scanner reads the binaries that run (a file
# replaced in the same layer leaves the old one visible below it), and
# `docker buildx` finds the package's plugin rather than an older copy
# that comes first on the CLI's plugin path.
RUN rm -f /usr/bin/containerd /usr/bin/containerd-shim-runc-v2 /usr/bin/ctr \
    /usr/bin/docker /usr/bin/docker-init /usr/bin/docker-proxy /usr/bin/dockerd \
    /usr/bin/runc /usr/local/lib/docker/cli-plugins/docker-buildx
# Ubuntu's security updates and the tools jobs expect come from the
# snapshot; Docker's engine from Docker's repository, signed by its key
# (checked by fingerprint). The image keeps Ubuntu's own sources and
# Docker's, so an image built FROM it installs current packages. The
# digest decides which runner is pulled, so a release bumped without its
# digest stops at the first check rather than building the old runner.
RUN set -eux; \
  . /etc/os-release; \
  grep -q "\"Runner.Listener/${RUNNER_VERSION}\"" /home/runner/bin/Runner.Listener.deps.json; \
  install -m 0755 -d /etc/apt/keyrings; \
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc; \
  gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc \
    | grep -qx 'fpr:::::::::9DC858229FC7DD38854AE2D88D81803C0EBFCD88:'; \
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list; \
  sources=$(mktemp -d); \
  for suite in "$VERSION_CODENAME" "$VERSION_CODENAME-updates" "$VERSION_CODENAME-security"; do \
    echo "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/${UBUNTU_SNAPSHOT} $suite main restricted universe multiverse"; \
  done > "$sources/ubuntu.list"; \
  cp /etc/apt/sources.list.d/docker.list "$sources/"; \
  apt="apt-get -qq -o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts=$sources \
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"; \
  $apt update; \
  DEBIAN_FRONTEND=noninteractive $apt upgrade -y --with-new-pkgs >/dev/null; \
  suffix="~ubuntu.${VERSION_ID}~${VERSION_CODENAME}"; \
  DEBIAN_FRONTEND=noninteractive $apt install -y --no-install-recommends \
    ca-certificates curl git git-lfs gnupg iptables jq unzip util-linux xz-utils zip zstd \
    "containerd.io=${CONTAINERD_VERSION}${suffix}" \
    "docker-ce=5:${DOCKER_VERSION}${suffix}" \
    "docker-ce-cli=5:${DOCKER_VERSION}${suffix}" \
    "docker-buildx-plugin=${BUILDX_VERSION}${suffix}" \
    "docker-compose-plugin=${COMPOSE_VERSION}${suffix}" >/dev/null; \
  apt-get clean; \
  rm -rf /var/lib/apt/lists/* "$sources"; \
  usermod -aG docker runner; \
  docker --version; dockerd --version; containerd --version; runc --version; \
  docker buildx version; docker compose version
COPY --chmod=0755 docker/github-runner-start.sh /usr/local/bin/compute-runner-start
CMD ["/usr/local/bin/compute-runner-start"]
