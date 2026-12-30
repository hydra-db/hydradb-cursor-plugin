# HydraDB Cursor Plugin

Persistent, cross-session memory for [Cursor](https://github.com/cursor/plugin-template),
powered by [HydraDB](https://hydradb.com).

It syncs your markdown docs into HydraDB and saves conversations as durable
memories, on the same underlying engine as the HydraDB Claude Code plugin
(`scripts/plugin.mjs`). On Cursor versions that accept context from the prompt hook,
the plugin recalls relevant notes on each user prompt. The `auto-recall` skill can
also search for remembered context when needed.

## Prerequisites

- Node.js >= 18 and npm
- A HydraDB account (API key + database) - [hydradb.com](https://hydradb.com)
- Cursor

## Quick start

```bash
make bootstrap
export HYDRADB_API_KEY="your-api-key"
export HYDRADB_DATABASE="your-database"
```

`make bootstrap` also creates `config.json` in this folder. The plugin reads that file only when
`HYDRADB_PLUGIN_CONFIG` names it: `export HYDRADB_PLUGIN_CONFIG="$PWD/config.json"`.

Install via Cursor's plugin/marketplace flow pointing at this repo. Validate the
layout against the [Cursor plugin template](https://github.com/cursor/plugin-template).

## Configuration & usage

Config keys, environment overrides, and capture/search/ingest modes are identical
to the Claude Code plugin - see [docs/usage.md](docs/usage.md) and `config.example.json`.

## HydraDB API

The plugin calls the HydraDB v2 API. For the API reference, see
[docs.hydradb.com/api-reference/v2](https://docs.hydradb.com/api-reference/v2).

## License

[Apache 2.0](LICENSE) - Copyright (c) 2026 HydraDB
