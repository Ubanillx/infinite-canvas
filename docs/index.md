# Infinite Canvas Documentation Index

## Overview

- [Quick Start](/docs/overview/quick-start)
- [Codex App Plugin](/docs/overview/codex-app-plugin)
- [Features](/docs/overview/features)
- [Deploy on Render](/docs/overview/render)
- [Docker Deployment](/docs/overview/docker)
- [Jenkins Deployment](/docs/overview/jenkins)
- [Third-party Prompt Sources](/docs/overview/third-party-prompt-repositories)

## Canvas Guide

- [Canvas Node Guide](/docs/canvas/canvas-node-manual)
- [Canvas Shortcuts](/docs/canvas/canvas-shortcuts)

## Development and Data

- [Local Development](/docs/development/local-development)
- [Upstream 1.0 local workbench](/zh-CN/docs/development/upstream-local)
- [Debugging and Test Tooling](/docs/development/debug-tooling)
- [Canvas Data Structure](/docs/development/canvas-data-structure)
- [How the Local Codex Connection Works](/docs/development/local-codex-canvas)
- [Interface Design System](/docs/development/theme-system)

## Business

- [Open-source License](/docs/business/license)
- [Business Cooperation](/docs/business/business)

## Support and Security

- [Report a Vulnerability](/docs/support/security)
- [Sponsor the Project](/docs/support/sponsor)

## Project Progress

- [Changelog](/docs/progress/changelog)
- [Local Agent Integration Plan](/docs/progress/local-agent-integration-plan)
- [Prompt Chip Input Plan](/docs/progress/prompt-chip-input-plan)
- [Canvas Template Plan](/docs/progress/canvas-template-plan)
- [Canvas Media References and Safe Garbage Collection Plan](/docs/progress/canvas-media-lifecycle-plan)
- [Pending Tests](/docs/progress/pending-test)
- [TODO](/docs/progress/todo)

## Notes

- The application needs PostgreSQL and S3-compatible object storage (RustFS by default). Workspace data lives on the server; browsers keep caches only.
- AI keys are server-managed; browsers use authenticated same-origin proxies and snapshots exclude server credentials.
- Prompt sources are fetched by the server; administrators can back up every workspace to WebDAV from the server, manually or on an interval, with snapshot retention and per-workspace restore.
