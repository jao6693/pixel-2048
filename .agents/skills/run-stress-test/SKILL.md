---
name: run-stress-test
description: Run automated browser stress tests on Pixel 2048 and generate a game balance report.
---

# /run-stress-test Workspace Skill

When this skill is invoked:

1. Ensure the local dev server is running on http://localhost:3000.
2. Launch a headless browser session via /browser.
3. Click the 'AUTO [A]' button (#btn-autoplay) and wait until Game Over.
4. Capture a final screenshot to ./artifacts/stress_test_last.png.
5. Append final score, max tile, and timestamp to STRESS_TEST_LOG.md.
6. Output an executive summary table to the user.
