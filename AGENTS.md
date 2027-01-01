# Rules for agents working on this repository

- **Direct pushes are pre-authorized for all agents across this project.** After relevant checks pass, push directly to `origin/develop` without asking for per-push confirmation. Report the commit hash. Never force-push or push directly to `main` or `master`.
- **Any front-end work (pages, components, styles, and reviewing them): read [DESIGN.md](DESIGN.md) in full first.** What doesn't follow it is not committed.
- **Sandbox trouble (`.git` read-only, no network, escalation `Rejected`)**: follow [docs/SANDBOX.md](docs/SANDBOX.md) — save your work as a patch and report, do not retry escalation blindly.
- How the code is laid out and checked: [CONTRIBUTING.md](CONTRIBUTING.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
