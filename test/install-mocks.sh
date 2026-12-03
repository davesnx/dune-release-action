#!/bin/bash
set -euo pipefail

bin="$PWD/.test-bin"
mkdir -p "$bin"

cat > "$bin/dune-release" << 'MOCK'
#!/bin/bash
echo "$*" >> "$(dirname "$0")/dune-release.log"
case "$1" in
  lint)
    if [[ -f test-package.opam ]] && grep -q "opam-version" test-package.opam; then
      echo "Lint passed"
      exit 0
    else
      echo "Lint failed: invalid opam file"
      exit 1
    fi
    ;;
  distrib)
    echo "Creating distribution..."
    mkdir -p _build
    touch _build/test-package-0.1.0.tbz
    exit 0
    ;;
  *)
    echo "Mock dune-release: $@"
    exit 0
    ;;
esac
MOCK

cat > "$bin/opam" << 'MOCK'
#!/bin/bash
if [[ "$1" == "exec" ]] && [[ "$2" == "--" ]]; then
  shift 2
  exec "$@"
else
  echo "Mock opam: $@"
  exit 0
fi
MOCK

chmod +x "$bin/dune-release" "$bin/opam"

if [[ -n "${GITHUB_ENV:-}" ]]; then
  echo "PATH=$bin:$PATH" >> "$GITHUB_ENV"
fi
