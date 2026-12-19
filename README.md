# OpenCode Training Wheels

Structure-only scaffold for an OpenCode V2 learning-mode plugin.
No plugin behavior is implemented yet; the entrypoints are placeholders and are not ready to load.

Planned command: `/training-wheels-protocol`.

## Layout

- `src/index.ts`: server plugin entrypoint.
- `src/tui.tsx`: terminal UI plugin entrypoint.
- `src/rpc.ts`: shared RPC methods and events.
- `src/server/`: protocol, commands, tools, and external adapters.
- `src/ui/`: learning and review interface components.
- `src/shared/`: shared types.
- `tests/`: future tests.

The first integration targets cmux with a shared editor pane.

Plugin reference: https://opencode.ai/docs/build/plugins
