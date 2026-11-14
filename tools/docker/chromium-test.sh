#!/bin/sh
# This launcher is only present in the disposable test image, without business mounts.
exec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage "$@"
