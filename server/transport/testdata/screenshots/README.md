# Large screenshot fixture

`report-6k.png.gz` contains one 6144 × 3456 RGB8 PNG. The PNG is 63,732,706 bytes; its SHA-256 is `4bc48041f42c38bfd19428a7c423fc2a6a237de99358bdc1bdb3c65bba4ae347`.

The Go Gateway and Desktop native tests read this archive. Extract the same PNG for both native Desktop QA runs. The `SERVER` mark remains legible at thumbnail size; the small checkerboard below it shows whether zoom uses original pixels. Test coincident paths with another image at the Desktop path during remote QA.

Regenerate intentionally from the repository root:

```sh
SCREENSHOT_FIXTURE_OUTPUT_DIR="$PWD/server/transport/testdata/screenshots" \
  just test server -- -count=1 -run '^TestGenerateLargeScreenshotFixture$' ./server/transport
```
