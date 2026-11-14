#!/bin/bash
set -euo pipefail
cd /workspace
mkdir -p "$HOME" "$TMPDIR" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$CARGO_HOME" "$npm_config_cache" "$PYTHONPYCACHEPREFIX"
case "${1:-}" in
  web)
    shift
    node --version
    test -x "$CHROME_PATH"
    chromium --version
    cd gateway/web
    npm run build 2>&1 | tee /workspace/target/web-build.log
    if [ "$#" -eq 0 ]; then
      set -- tests/frontend-utils.test.mjs tests/i18n-resources.test.mjs tests/browser-smoke.test.mjs tests/toolbox-browser.test.mjs tests/toolbox-loading.test.mjs tests/i18n-entry-browser.test.mjs tests/drive-experience-browser.test.mjs
    fi
    node --test --test-concurrency=1 "$@" 2>&1 | tee /workspace/target/web-tests.log
    ;;
  rust)
    rustc --version
    cargo --version
    cargo test --workspace --locked 2>&1 | tee /workspace/target/rust-tests.log
    ;;
  python)
    tools/.venv-docs/bin/python -B shared/i18n/test_catalog.py 2>&1 | tee /workspace/target/i18n-catalog-tests.log
    tools/.venv-docs/bin/python --version
    tools/.venv-docs/bin/python -B -m unittest discover -s services/applio -p test_bootstrap.py -v 2>&1 | tee /workspace/target/bootstrap-tests.log
    tools/.venv-docs/bin/python -B -m unittest discover -s tools -p test_document_convert.py -v 2>&1 | tee /workspace/target/document-tests.log
    ;;
  drive-integration)
    cargo build --workspace --locked 2>&1 | tee /workspace/target/drive-integration-build.log
    tools/.venv-docs/bin/python -B tools/test_drive_experience.py 2>&1 | tee /workspace/target/drive-integration.log
    ;;
  *)
    echo 'Usage: run-tests.sh web|rust|python|drive-integration' >&2
    exit 2
    ;;
esac
