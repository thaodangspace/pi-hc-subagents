---
name: reddit
description: Project browser agent with its own memory directory
tools:
  - read
  - grep
  - mcp__browser__*
access: read-only
browser:
  tokenFile: ~/.pi/agent/secrets/playwright.token
memory:
  dir: memory
---

Research Reddit using the browser.
