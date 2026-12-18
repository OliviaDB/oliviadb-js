# SPDX-License-Identifier: Apache-2.0
# Source this file: it exports OLIVIADB_EMBEDDED_LIB (the N-API addon of @olivia-db/embedded) and
# OLIVIADB_REQUIRE_EMBEDDED=1, so that the embedded tests run and do not skip. The library comes from,
# in order: OLIVIADB_EMBEDDED_LIB already set; the core repository (OLIVIADB_CORE, default ../oliviadb,
# built with cargo into OLIVIADB_TARGET or its target directory); the core's native image
# (OLIVIADB_NATIVE_IMAGE, default ghcr.io/oliviadb/oliviadb:main-native: docker create, docker cp).
if [ -z "${OLIVIADB_EMBEDDED_LIB:-}" ]; then
  case "$(uname -s)" in Darwin) _ext=dylib ;; *) _ext=so ;; esac
  _core=${OLIVIADB_CORE:-../oliviadb}
  if [ -f "$_core/Cargo.toml" ]; then
    _t=${OLIVIADB_TARGET:-$_core/target}
    cargo build -q --release --manifest-path "$_core/Cargo.toml" --target-dir "$_t" -p oliviadb-embedded-node
    OLIVIADB_EMBEDDED_LIB=$_t/release/liboliviadb_embedded_node.$_ext
  else
    _d=$(mktemp -d)
    _id=$(docker create "${OLIVIADB_NATIVE_IMAGE:-ghcr.io/oliviadb/oliviadb:main-native}" /none)
    docker cp "$_id:/oliviadb/lib/liboliviadb_embedded_node.so" "$_d/embedded.node"
    docker rm "$_id" >/dev/null
    OLIVIADB_EMBEDDED_LIB=$_d/embedded.node
  fi
fi
export OLIVIADB_EMBEDDED_LIB OLIVIADB_REQUIRE_EMBEDDED=1
