#!/bin/sh
# Fail unless every package a system-package step planned (one "package
# version" pair per line, from docker/debian-package-plan.sh) is installed at
# that version or newer. The plan and the step each fetch the archive indexes,
# and right after Debian publishes a mirror can still serve the older state;
# without this check that step's layer, holding the older version, would be
# cached under the newer plan. A newer version passes: the next plan has it.
set -eu

while read -r package planned; do
  installed="$(dpkg-query -W -f '${Version}' "$package" 2>/dev/null || true)"
  if ! dpkg --compare-versions "$installed" ge "$planned"; then
    echo "check-package-plan: $package is ${installed:-not installed}, older than its planned $planned" >&2
    exit 1
  fi
done <"$1"
