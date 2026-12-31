# Contributing to Moragheb

Use Node.js 22 and pnpm 9.11.0. Docker Compose is optional for the in-memory demo and required for the documented persistent local stack.

## Getting started

```sh
corepack enable
make install
make build
make demo
```

See [README.md](README.md) for persistent storage and configuration.

## Development workflow

- Branch from main and keep changes focused.
- Read [AGENTS.md](AGENTS.md) and [architecture](docs/ARCHITECTURE.md) before structural changes.
- Consult [plugin development](docs/PLUGIN_DEVELOPMENT.md) before plugin or authentication changes.
- Add regression tests for behavior changes.
- Run `make check` and `make build` before submitting a pull request.
- Describe changes, validation results, and any migration or configuration impact in the pull request.
- Never commit credentials, local environment files, or sensitive incident data.
