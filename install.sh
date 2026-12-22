#!/usr/bin/env bash
set -euo pipefail

# Cross-platform POSIX bootstrap installer for agy-ctx.
# Requires Node.js >= 22.13.0 (built-in node:sqlite, zero npm dependencies).

MIN_MAJOR=22
MIN_MINOR=13
DEFAULT_REPO_URL="https://github.com/agy-ctx/agy-ctx.git"
REPO_URL="${AGY_CTX_REPO_URL:-$DEFAULT_REPO_URL}"
INSTALL_DIR="${AGY_CTX_INSTALL_DIR:-${HOME}/.local/share/agy-ctx}"
REPO_REF="${AGY_CTX_REF:-}"

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    fail "Node.js >= ${MIN_MAJOR}.${MIN_MINOR}.0 is required but 'node' was not found on PATH."
  fi

  local ver_raw major minor
  ver_raw="$(node -p 'process.versions.node' 2>/dev/null || true)"
  if [[ -z "$ver_raw" ]]; then
    fail "Unable to determine Node.js version."
  fi

  IFS='.' read -r major minor _ <<<"$ver_raw"
  if ! [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]]; then
    fail "Unexpected Node.js version format: ${ver_raw}"
  fi

  if (( major < MIN_MAJOR || (major == MIN_MAJOR && minor < MIN_MINOR) )); then
    fail "Node.js v${ver_raw} detected; agy-ctx requires Node.js >= ${MIN_MAJOR}.${MIN_MINOR}.0."
  fi
}

resolve_repo_root() {
  local script_path="${BASH_SOURCE[0]:-}"
  if [[ -n "$script_path" && -f "$script_path" ]]; then
    local script_dir
    script_dir="$(cd "$(dirname "$script_path")" && pwd)"
    if [[ -f "${script_dir}/scripts/install.mjs" && -f "${script_dir}/plugin.json" ]]; then
      printf '%s\n' "$script_dir"
      return 0
    fi
  fi

  if ! command -v git >/dev/null 2>&1; then
    fail "git is required to clone ${REPO_URL} into ${INSTALL_DIR}."
  fi

  if [[ -d "${INSTALL_DIR}/.git" ]]; then
    git -C "$INSTALL_DIR" pull --ff-only >/dev/null 2>&1 || true
  else
    mkdir -p "$(dirname "$INSTALL_DIR")"
    if [[ -n "$REPO_REF" ]]; then
      git clone --depth 1 --branch "$REPO_REF" "$REPO_URL" "$INSTALL_DIR"
    else
      git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
    fi
  fi

  if [[ ! -f "${INSTALL_DIR}/scripts/install.mjs" ]]; then
    fail "Cloned repository at ${INSTALL_DIR} is missing scripts/install.mjs."
  fi

  printf '%s\n' "$INSTALL_DIR"
}

main() {
  check_node

  local action="install"
  local args=()
  local arg
  local idx=0

  for arg in "$@"; do
    idx=$((idx + 1))
    if [[ "$arg" == "--uninstall" ]]; then
      action="uninstall"
      continue
    fi
    if (( idx == 1 )) && [[ "$arg" == "install" || "$arg" == "uninstall" ]]; then
      action="$arg"
      continue
    fi
    args+=("$arg")
  done

  local repo_root
  repo_root="$(resolve_repo_root)"

  if (( ${#args[@]} > 0 )); then
    exec node "${repo_root}/scripts/install.mjs" "$action" "${args[@]}"
  else
    exec node "${repo_root}/scripts/install.mjs" "$action"
  fi
}

main "$@"
