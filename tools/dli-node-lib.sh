# SPDX-License-Identifier: Apache-2.0
# Source this file: it exports OLIVIADB_DLI_NODE_LIB (the N-API addon of @olivia-db/dli) and
# OLIVIADB_REQUIRE_DLI=1, so that the DL/I tests run and do not skip. The library comes from, in
# order: OLIVIADB_DLI_NODE_LIB already set; the core repository (OLIVIADB_CORE, default
# ../oliviadb, built with cargo into OLIVIADB_TARGET or its target directory); the core's native
# image (OLIVIADB_NATIVE_IMAGE, default ghcr.io/oliviadb/oliviadb:main-native: docker create,
# docker cp).
if [ -z "${OLIVIADB_DLI_NODE_LIB:-}" ]; then
  case "$(uname -s)" in Darwin) _ext=dylib ;; *) _ext=so ;; esac
  _core=${OLIVIADB_CORE:-../oliviadb}
  if [ -f "$_core/Cargo.toml" ]; then
    _t=${OLIVIADB_TARGET:-$_core/target}
    cargo build -q --release --manifest-path "$_core/Cargo.toml" --target-dir "$_t" -p oliviadb-dli-node
    OLIVIADB_DLI_NODE_LIB=$_t/release/liboliviadb_dli_node.$_ext
  else
    _d=$(mktemp -d)
    _id=$(docker create "${OLIVIADB_NATIVE_IMAGE:-ghcr.io/oliviadb/oliviadb:main-native}" /none)
    docker cp "$_id:/oliviadb/lib/liboliviadb_dli_node.so" "$_d/dli.node"
    docker rm "$_id" >/dev/null
    OLIVIADB_DLI_NODE_LIB=$_d/dli.node
  fi
fi
export OLIVIADB_DLI_NODE_LIB OLIVIADB_REQUIRE_DLI=1
