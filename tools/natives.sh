#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# The N-API addons of @olivia-db/embedded (OliviaDB/oliviadb#212) and @olivia-db/dli, from the core's GitHub Release of
# the same version: usage tools/natives.sh X.Y.Z (gh with GH_TOKEN). Each platform's archive is
# checked against the release's SHA256SUMS; liboliviadb_embedded_node goes to
# oliviadb-embedded/native/<os>-<arch>/embedded.node, liboliviadb_dli_node to
# oliviadb-dli/native/<os>-<arch>/dli.node. Stops when any platform is missing.
set -eu
cd "$(dirname "$0")/.."
v=${1:?usage: tools/natives.sh X.Y.Z}
tag=v$v
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
rm -rf oliviadb-embedded/native oliviadb-dli/native
gh release download "$tag" --repo OliviaDB/oliviadb --dir "$work" --pattern SHA256SUMS
for pair in x86_64-unknown-linux-gnu:linux-x86_64 aarch64-unknown-linux-gnu:linux-aarch64 \
            aarch64-apple-darwin:macos-aarch64 x86_64-apple-darwin:macos-x86_64; do
  target=${pair%%:*}
  plat=${pair#*:}
  archive=oliviadb-$tag-$target.tar.gz
  gh release download "$tag" --repo OliviaDB/oliviadb --dir "$work" --pattern "$archive"
  (cd "$work" && grep " \./$archive\$" SHA256SUMS | sha256sum -c -)
  # What the core's release workflow built on that tag (GitHub artifact attestation), not only
  # what SHA256SUMS of the same release says.
  gh attestation verify "$work/$archive" --repo OliviaDB/oliviadb \
    --signer-workflow OliviaDB/oliviadb/.github/workflows/release.yml --source-ref "refs/tags/$tag"
  tar -xzf "$work/$archive" -C "$work"
  case $plat in macos-*) ext=dylib ;; *) ext=so ;; esac
  for pair2 in embedded_node:oliviadb-embedded/native/$plat/embedded.node dli_node:oliviadb-dli/native/$plat/dli.node; do
    lib=$work/oliviadb-$tag-$target/liboliviadb_${pair2%%:*}.$ext
    out=${pair2#*:}
    [ -f "$lib" ] || { echo "natives: $archive has no liboliviadb_${pair2%%:*}.$ext" >&2; exit 1; }
    mkdir -p "$(dirname "$out")"
    cp "$lib" "$out"
  done
  # The notices of the crates linked into each addon go with it, and no others (OliviaDB/oliviadb#953,
  # #1123): the release SBOM reads them.
  cp "$work/oliviadb-$tag-$target/THIRD_PARTY_LICENSES-embedded-node.txt" oliviadb-embedded/THIRD_PARTY.md
  cp "$work/oliviadb-$tag-$target/THIRD_PARTY_LICENSES-dli-node.txt" oliviadb-dli/THIRD_PARTY.md
done
find oliviadb-embedded/native oliviadb-dli/native -type f
