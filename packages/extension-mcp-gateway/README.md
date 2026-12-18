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

## Selecting the grant

Use `directoryTools(snapshot)` and `directoryLookup(snapshot, name)` from
`./directory` with current records from the trusted backend. The fixtures in
`directory.test.js` document this internal interface. Pass only current bindings,
never the entire revision history. Every call supplies a verified actor and
audience, a trusted millisecond clock, connector definitions, client delegation
and scoped entity metadata. Keep credentials in the runtime.

Native capabilities use API grants. Curated and stored upstream tools require
separate MCP grants. Organization credentials are eligible only on an organization
surface for explicitly configured native or curated connectors with no selected
user binding. A stale or ambiguous user binding requires resolution before a
different account can be used. Stored connectors require individual consent.
Declare a native tool's optional `supersedes: { connectorId, name }` in host
configuration to suppress a matching curated tool, including direct lookup.

An undelegated capability is invisible. A delegated capability without an active
binding reports `connection_required`. The result is a policy decision only.
The runtime must resolve the exact current entity again and fence authorization
changes through dispatch and reply. No HTTP requests or database operations run here.
