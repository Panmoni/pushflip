---
title: Operations
diataxis_type: how-to
last_compiled: 2027-01-01
---

# Operations

Runbooks and operational guides for deploying and running PushFlip in production.

| Page | What it covers |
|---|---|
| **[Dealer Runbook](dealer-runbook.md)** | How to run the dealer service in production: env setup, snarkjs parameters, health checks, error recovery (stub — fleshed out when the dealer first deploys to production) |
| **[Phase 2 Ceremony](phase-2-ceremony.md)** | How to contribute to, verify or run the ceremony that makes the deck proof's keys |
| **[Hosting & RPC](hosting-and-rpc.md)** | Infrastructure sizing for 2 concurrent games, resource budget, VPS provider selection (OVH), Helius RPC plan, bottom-line monthly cost |
| **[Podman rootless network traps](podman-rootless-network-traps.md)** | Why `podman build --network=host` is in the deploy script: the netavark TCP keep-alive bug that ate ~7 hours of debugging across pnpm and npm before the actual cause was found |
| **[Telegram Notifications](telegram-notifications.md)** | GitHub Actions workflow for push notifications: setup, verification, security, customization |
| **[Claude Hooks](claude-hooks.md)** | AI-assisted development safety nets: protected file guards, blocked command patterns, audit log, escape hatches |

## Related

- [Project History → Execution Plan](../history/index.md) for the deployment phasing and decisions log
- The repository [README](https://github.com/Panmoni/pushflip/blob/main/README.md) "Live Devnet Deployment" section for the current program ID and on-chain inspection commands
