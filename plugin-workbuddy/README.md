# Poly Swarm for WorkBuddy

The WorkBuddy package uses the shared Poly Swarm server through the local socket relay. The host is selected explicitly with `--host workbuddy`; MCP transport and task selection are kept separate. WorkBuddy must use an explicit `swarm_id` or trusted conversation binding for an existing task. Creating a task requires an absolute `repo_root`.

## Open the native side panel

The inline card's **打开侧栏 / 定位侧栏** button calls `poly_swarm_open` directly through the WorkBuddy App API. The tool metadata requests the host's native panel, and the returned `ui_focus` selects the task. Pending-approval badges use the same route and focus the worker who needs attention. No chat instruction is sent, and the panel request always carries the card's exact task ID with `auto_select: false`.

If an older host-owned MCP connection returns `MCP server "poly-swarm" is started by the Agent`, the card shows a refresh message and stops polling instead of repeating a failed call. Other call errors remain visible without blocking read-only updates.

## Local verification

Use the repository's offline checks; they use local fixtures and mock adapters:

```sh
pnpm run typecheck
pnpm run build
pnpm test
```

These checks verify the server routing and UI state machines. The actual WorkBuddy host must still be exercised in its UI to confirm that `workbuddy.ui.launchSurface=panel` opens the expected side panel and that inline card sizing matches the host container.
