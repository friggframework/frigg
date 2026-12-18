const test = require('node:test');
const assert = require('node:assert/strict');
const { listTools, resolveTool, toolDigest } = require('./policy');

function fixture(kind = 'native') {
    const actor = { instanceId: 'i', orgId: 'o', userId: 'u' };
    const tool = { name: 'list', description: 'List calendars', inputSchema: { type: 'object', properties: {} },
        allowed: true, granted: true, access: 'read' };
    tool.sha256 = toolDigest(tool);
    const connector = { ...actor, id: 'c', name: 'calendar', kind, enabled: true, version: '1',
        status: 'PUBLISHED', tools: [tool] };
    return { actor, connectors: [connector], stored: {}, tool, connector };
}
const name = 'calendar__list';
function withheld(s) {
    assert.deepEqual(listTools(s), []);
    assert.equal(resolveTool(s, name).code, 'tool_unavailable');
}
test('native list and direct resolution share policy and observe revocation', () => {
    const s = fixture();
    assert.equal(listTools(s)[0].name, name);
    assert.deepEqual(listTools(s)[0], resolveTool(s, name));
    s.tool.granted = false;
    assert.deepEqual(listTools(s), []);
    assert.equal(resolveTool(s, name).code, 'connection_required');
    s.tool.allowed = false;
    withheld(s);
});
test('curated hashes cover description and schema but ignore key order', () => {
    const s = fixture('curated');
    s.tool.inputSchema = { properties: {}, type: 'object' };
    assert.equal(resolveTool(s, name)._meta.frigg.untrusted, true);
    s.tool.inputSchema.required = ['account'];
    withheld(s);
    delete s.tool.inputSchema.required;
    s.tool.description += '!';
    withheld(s);
});
test('organization connectors need opt-in, publication and matching scope', () => {
    const s = fixture('organization');
    withheld(s);
    s.stored.organization = true;
    s.actor.userId = 'other';
    assert.equal(resolveTool(s, name)._meta.frigg.curated, false);
    for (const key of ['orgId', 'instanceId', 'status', 'version']) {
        const changed = structuredClone(s);
        changed.connector[key] = '';
        withheld(changed);
    }
});
test('personal always write, independent feature gate and exact owner', () => {
    const s = fixture('personal');
    s.stored.organization = true;
    withheld(s);
    s.stored.personal = true;
    assert.equal(resolveTool(s, name)._meta.frigg.access, 'write');
    s.actor.userId = 'other';
    withheld(s);
});
test('stored connector cannot shadow even a disabled native connector', () => {
    const s = fixture('personal');
    s.stored.personal = true;
    s.connectors.push({ ...fixture().connector, enabled: false });
    withheld(s);
});
test('reject missing identity and ambiguous names', () => {
    const s = fixture();
    assert.throws(() => listTools({ ...s, actor: {} }), /invalid_actor/);
    s.connectors.push(s.connector);
    assert.throws(() => listTools(s), /connector_name_conflict/);
});
test('reject ambiguous separator boundaries and malformed remote tools', () => {
    const s = fixture('curated');
    s.tool.inputSchema = null;
    withheld(s);
    const native = fixture();
    native.connector.name = 'calendar_';
    withheld(native);
    assert.equal(resolveTool(native, 'calendar___list').code, 'tool_unavailable');
});
test('schema digest preserves ordinal ordering across locales', () => {
    const digest = toolDigest({
        name: 'sample', description: 'check', inputSchema: { properties: { 'é': {}, a: {}, Z: {} } },
    });
    assert.equal(digest, '48a57c04ce36082e947c4262ad77c6a1c2dc09630a1ebf71487e71900b8eaecc');
});
