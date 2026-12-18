# MCP gateway policy

First internal slice of [ADR-070](../../docs/architecture-decisions/070-mcp-gateway.md)
and [ADR-071](../../docs/architecture-decisions/071-bring-your-own-mcp-server.md).
Run `npm test -w @friggframework/extension-mcp-gateway` from the repository root.

This private package has no listener, network client, storage or automatic extension registration.
It filters a trusted, per-request snapshot into tool names and metadata for the host.
See `policy.test.js` for the input shape. Treat the snapshot as internal only.
Never accept connectors, actor context, feature flags, access classes, grant booleans
or approved hashes from a remote tool or a calling assistant.

The host authenticates its backend caller and resolves current membership, client policy
and the correct API or MCP entity before building the snapshot. Join approved policy
with the live definition by connector ID and tool name. Preserve the reviewed hash
separately from the live schema. Normalize absent descriptions to an empty string.
Use the same digest function for pinning and checking. This first slice restricts
names to unambiguous gateway identifiers. Registration will need safe aliases for other names.

Rebuild the snapshot before each call. The returned descriptor is for lookup only.
Before execution, recheck the exact grant, connector version and tool against the
same owner. The host must enrich connection errors, enforce response bounds, record
drift and usage, and keep write confirmation with the caller. Stored connectors stay
outside the workflow capability registry. No remote I/O is enabled here.
