'use strict';

const { createHash } = require('node:crypto');

// All inputs except toolName are trusted, normalized snapshots from the host.
// Authorization and grant resolution must be repeated for each list and call.
const id = (s) => typeof s === 'string' && s.trim().length > 0;
const validPart = (s) => id(s) && /^[a-zA-Z0-9_.-]+$/.test(s) && !s.includes('__') && !s.startsWith('_') && !s.endsWith('_');

// Digest keys follow UTF-16 code-unit order, independent of host locale.
function compareKeys(a, b) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
}

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort(compareKeys).map((k) => [k, canonical(value[k])]));
}

// Input schemas are JSON parsed by the transport. Provider annotations never
// select access. The same digest is used for review and drift detection.
function toolDigest({ name, description, inputSchema }) {
    if (!validPart(name) || typeof description !== 'string' ||
        !inputSchema || Array.isArray(inputSchema) || typeof inputSchema !== 'object') {
        throw new TypeError('invalid_tool');
    }
    return createHash('sha256').update(JSON.stringify(canonical({ name, description, inputSchema }))).digest('hex');
}

function visible(connector, actor, stored) {
    if (connector.instanceId !== actor.instanceId || !id(connector.id) ||
        !validPart(connector.name) || connector.enabled !== true) return false;
    if (connector.kind === 'native' || connector.kind === 'curated') return true;
    if (connector.status !== 'PUBLISHED' || connector.orgId !== actor.orgId ||
        !id(connector.version)) return false;
    if (connector.kind === 'organization') return stored.organization === true;
    return connector.kind === 'personal' && stored.personal === true &&
        connector.userId === actor.userId;
}

function candidate(connector, tool) {
    if (tool.allowed !== true || !validPart(tool.name)) return null;
    const source = connector.kind === 'native' ? 'native' : 'remote';
    const access = connector.kind === 'personal' ? 'write' : tool.access;
    if (!['read', 'write'].includes(access)) return null;
    if (source === 'remote') {
        if (typeof tool.sha256 !== 'string') return null;
        try {
            if (tool.sha256 !== toolDigest(tool)) return null;
        } catch {
            return null;
        }
    }
    const meta = { connector: connector.name, source, access };
    if (source === 'remote') {
        meta.curated = connector.kind === 'curated';
        meta.untrusted = true;
        if (!meta.curated) meta.ownerKind = connector.kind;
    }
    return { name: connector.name + '__' + tool.name, _meta: { frigg: meta } };
}

function addTools(result, connector) {
    for (const tool of connector.tools) {
        const item = candidate(connector, tool);
        if (!item) continue;
        if (result.has(item.name)) throw new Error('tool_name_conflict');
        // Host supplies per-tool authorization after resolving the current
        // client, owner and API or MCP grant. No credentials in this view.
        result.set(item.name, { item, granted: tool.granted === true });
    }
}

function catalog({ actor, connectors, stored = {} }) {
    if (![actor?.instanceId, actor?.orgId, actor?.userId].every(id)) throw new Error('invalid_actor');
    const result = new Map();
    const reserved = new Set();
    // Reserve the whole curated/native namespace even when a tool is
    // unavailable. Registration must allocate a distinct prefix for stored tools.
    for (const c of connectors) {
        if (c.instanceId === actor.instanceId && ['native', 'curated'].includes(c.kind)) reserved.add(c.name);
    }
    const namespaces = new Set();
    for (const c of connectors) {
        if (!visible(c, actor, stored)) continue;
        if (['personal', 'organization'].includes(c.kind) && reserved.has(c.name)) continue;
        if (namespaces.has(c.name)) throw new Error('connector_name_conflict');
        namespaces.add(c.name);
        addTools(result, c);
    }
    return result;
}

function listTools(snapshot) {
    return [...catalog(snapshot).values()].filter((x) => x.granted).map((x) => x.item);
}

function resolveTool(snapshot, toolName) {
    const row = catalog(snapshot).get(toolName);
    if (!row) return { code: 'tool_unavailable' };
    if (!row.granted) return { code: 'connection_required', connector: row.item._meta.frigg.connector };
    return row.item;
}

module.exports = { listTools, resolveTool, toolDigest };
