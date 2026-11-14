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
      set -- tests/frontend-utils.test.mjs tests/room-entry.test.mjs tests/i18n-resources.test.mjs tests/browser-smoke.test.mjs tests/toolbox-browser.test.mjs tests/toolbox-loading.test.mjs tests/i18n-entry-browser.test.mjs tests/drive-experience-browser.test.mjs tests/initial-password-browser.test.mjs tests/interface-flow-browser.test.mjs tests/downloader-progress-browser.test.mjs tests/applio-picker-browser.test.mjs tests/select-browser.test.mjs tests/task-dock-browser.test.mjs
    fi
    node --test --test-concurrency=1 "$@" 2>&1 | tee /workspace/target/web-tests.log
    ;;
  rust)
    rustc --version
    cargo --version
    cargo test --workspace --locked 2>&1 | tee /workspace/target/rust-tests.log
    ;;
  python)
    python3 -B shared/i18n/test_catalog.py 2>&1 | tee /workspace/target/i18n-catalog-tests.log
    python3 --version
    python3 -B -m unittest discover -s services/applio -p test_bootstrap.py -v 2>&1 | tee /workspace/target/bootstrap-tests.log
    python3 -B tools/test_backup_databases.py 2>&1 | tee /workspace/target/backup-tests.log
    ;;
  drive-integration)
    cargo build --workspace --locked 2>&1 | tee /workspace/target/drive-integration-build.log
    python3 -B tools/test_drive_experience.py 2>&1 | tee /workspace/target/drive-integration.log
    ;;
  watch-integration)
    cargo build --workspace --locked 2>&1 | tee /workspace/target/watch-integration-build.log
    python3 -B tools/test_watch_resilience.py 2>&1 | tee /workspace/target/watch-integration.log
    ;;
  applio-import-integration)
    cargo build --workspace --locked 2>&1 | tee /workspace/target/applio-import-build.log
    python3 -B tools/test_applio_import.py 2>&1 | tee /workspace/target/applio-import.log
    ;;
  *)
    echo 'Usage: run-tests.sh web|rust|python|drive-integration|watch-integration|applio-import-integration' >&2
    exit 2
    ;;
esac
