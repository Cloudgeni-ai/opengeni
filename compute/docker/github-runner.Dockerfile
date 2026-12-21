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
# Everything that goes in is pinned, so a build installs the same
# versions and a refresh is a change of the versions below: GitHub's
# runner image by release and digest (the runner, its .NET and its Node),
# Ubuntu's packages and security updates, and git from the image's
# git-core PPA, by a snapshot of their archives, and Docker's packages by
# version. A layer cache can then never hold back an update, and an
# update never arrives unannounced. The build fails when a pin does not
# hold: a release whose digest was not bumped, a Docker the image did not
# install, or a Docker binary no package owns. Refreshing it: "Runner
# pools" in docs/operations.md.
ARG RUNNER_VERSION=2.339.1
ARG RUNNER_DIGEST=sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f

FROM ghcr.io/actions/actions-runner:${RUNNER_VERSION}@${RUNNER_DIGEST}
ARG RUNNER_VERSION
USER root
# GitHub's image carries Docker's static binaries too; the packages below
# are the Docker that runs. The copies go in a layer of their own, so the
# image holds one Docker, a scanner reads the binaries that run (a file
# replaced in the same layer leaves the old one visible below it), and
# `docker buildx` finds the package's plugin rather than an older copy
# that comes first on the CLI's plugin path. A base that moved them fails
# here.
RUN rm /usr/bin/containerd /usr/bin/containerd-shim-runc-v2 /usr/bin/ctr \
    /usr/bin/docker /usr/bin/docker-init /usr/bin/docker-proxy /usr/bin/dockerd \
    /usr/bin/runc /usr/local/lib/docker/cli-plugins/docker-buildx
# A time of snapshot.ubuntu.com (and of Launchpad's PPA snapshots):
# Ubuntu's archive, security updates included, as it was then.
ARG UBUNTU_SNAPSHOT=20261219T180000Z
ARG CONTAINERD_VERSION=2.4.3-1
ARG DOCKER_VERSION=29.10.2-1
ARG BUILDX_VERSION=0.39.1-1
ARG COMPOSE_VERSION=5.8.1-1
# Ubuntu's security updates, git and the tools jobs expect come from the
# snapshots; Docker's engine from Docker's repository, signed by its key
# alone (taken by fingerprint from what is downloaded). The image keeps
# its live sources (Ubuntu's, the PPA's and Docker's), so an image built
# FROM it installs current packages. The digest decides which runner is
# pulled, so a release bumped without its digest stops at the first check
# rather than building the old runner.
RUN set -eux; \
  . /etc/os-release; \
  fail() { echo "github-runner.Dockerfile: $*" >&2; exit 1; }; \
  grep -q "\"Runner.Listener/${RUNNER_VERSION}\"" /home/runner/bin/Runner.Listener.deps.json \
    || fail "the image is not runner ${RUNNER_VERSION}; set RUNNER_DIGEST to its digest"; \
  tmp=$(mktemp -d); \
  install -m 0755 -d /etc/apt/keyrings; \
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o "$tmp/docker.asc"; \
  gpg --homedir "$tmp" -q --import "$tmp/docker.asc"; \
  gpg --homedir "$tmp" --armor --export 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 \
    > /etc/apt/keyrings/docker.asc; \
  gpgconf --homedir "$tmp" --kill all; \
  [ -s /etc/apt/keyrings/docker.asc ] || fail "Docker's key 9DC85822… is not in what was downloaded"; \
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list; \
  sources="$tmp/sources.list.d"; \
  mkdir "$sources"; \
  for suite in "$VERSION_CODENAME" "$VERSION_CODENAME-updates" "$VERSION_CODENAME-security"; do \
    echo "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/${UBUNTU_SNAPSHOT} $suite main restricted universe multiverse"; \
  done > "$sources/ubuntu.list"; \
  ppa="/etc/apt/sources.list.d/git-core-ubuntu-ppa-${VERSION_CODENAME}.sources"; \
  sed "s|^URIs: https://ppa.launchpadcontent.net/|URIs: https://snapshot.ppa.launchpadcontent.net/|; s|^\(URIs: .*/ubuntu\)/\?$|\1/${UBUNTU_SNAPSHOT}/|" \
    "$ppa" > "$sources/git-core.sources"; \
  grep -qx "URIs: https://snapshot.ppa.launchpadcontent.net/git-core/ppa/ubuntu/${UBUNTU_SNAPSHOT}/" "$sources/git-core.sources" \
    || fail "$ppa no longer names the git-core PPA"; \
  cp /etc/apt/sources.list.d/docker.list "$sources/"; \
  apt="apt-get -qq -o Acquire::Retries=5 -o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts=$sources \
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"; \
  $apt -o APT::Update::Error-Mode=any update; \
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
  rm -rf /var/lib/apt/lists/* "$tmp"; \
  usermod -aG docker runner; \
  for file in /usr/bin/containerd* /usr/bin/ctr /usr/bin/docker* /usr/bin/runc \
    /usr/local/lib/docker/cli-plugins/* /usr/libexec/docker/cli-plugins/*; do \
    [ ! -e "$file" ] || dpkg -S "$file" >/dev/null 2>&1 || fail "$file is a Docker no package owns"; \
  done; \
  runs() { case "$2" in *"$1"*) echo "$2" ;; *) fail "expected $1, found: $2" ;; esac; }; \
  runs "version ${DOCKER_VERSION%-*}," "$(dockerd --version)"; \
  runs "version ${DOCKER_VERSION%-*}," "$(docker --version)"; \
  runs " v${CONTAINERD_VERSION%-*} " "$(containerd --version)"; \
  runs " v${BUILDX_VERSION%-*} " "$(docker buildx version)"; \
  [ "$(docker compose version --short)" = "${COMPOSE_VERSION%-*}" ] \
    || fail "expected Docker Compose ${COMPOSE_VERSION%-*}, found: $(docker compose version)"; \
  docker compose version; \
  runc --version | head -n 1
COPY --chmod=0755 docker/github-runner-start.sh /usr/local/bin/compute-runner-start
CMD ["/usr/local/bin/compute-runner-start"]
