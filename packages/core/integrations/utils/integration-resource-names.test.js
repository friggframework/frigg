const {
    MAX_LAMBDA_HANDLER_LENGTH,
    isValidIntegrationName,
    toPascalIdentifier,
    getIntegrationResourceNames,
    getIntegrationQueueUrlEnvKey,
    findIntegrationNameProblems,
    findOverlongHandlers,
    getIntegrationFunctions,
} = require('./integration-resource-names');

const defs = (...names) => names.map((name) => ({ name }));

describe('integration resource names', () => {
    describe('getIntegrationResourceNames', () => {
        it('derives AWS-safe ids for a hyphenated name', () => {
            const names = getIntegrationResourceNames('meta-leads');

            expect(names.queueLogicalId).toBe('MetaLeadsQueue');
            expect(names.queueUrlEnvKey).toBe('META_LEADS_QUEUE_URL');
            expect(names.basePath).toBe('/api/meta-leads-integration');
            expect(names.webhookBasePath).toBe(
                '/api/meta-leads-integration/webhooks'
            );
            expect(names.routerFunctionKey).toBe('meta-leads');
            expect(names.webhookFunctionKey).toBe('meta-leadsWebhook');
            expect(names.queueWorkerFunctionKey).toBe('meta-leadsQueueWorker');
            expect(names.extensionFunctionKey('lead-ads')).toBe(
                'meta-leads__leadads'
            );
            expect(names.queueWorkerExportKey).toBe('meta-leads');
            expect(names.queueWorkerHandler).toBe(
                'node_modules/@friggframework/core/handlers/workers/integration-defined-workers.handlers.meta-leads.queueWorker'
            );
        });

        it('derives AWS-safe ids for an underscored name', () => {
            const names = getIntegrationResourceNames('meta_leads');

            expect(names.queueLogicalId).toBe('MetaLeadsQueue');
            expect(names.queueUrlEnvKey).toBe('META_LEADS_QUEUE_URL');
        });

        // Deployed stacks must keep their logical ids and env keys: any
        // change here replaces a live queue.
        it.each([
            ['hubspot', 'HubspotQueue', 'HUBSPOT_QUEUE_URL'],
            ['myIntegration', 'MyIntegrationQueue', 'MYINTEGRATION_QUEUE_URL'],
            ['zohoCRM', 'ZohoCRMQueue', 'ZOHOCRM_QUEUE_URL'],
            ['metaleadads', 'MetaleadadsQueue', 'METALEADADS_QUEUE_URL'],
            ['axisCare', 'AxisCareQueue', 'AXISCARE_QUEUE_URL'],
            ['s3', 'S3Queue', 'S3_QUEUE_URL'],
        ])(
            'keeps the existing ids of %s',
            (name, queueLogicalId, queueUrlEnvKey) => {
                const names = getIntegrationResourceNames(name);
                expect(names.queueLogicalId).toBe(queueLogicalId);
                expect(names.queueUrlEnvKey).toBe(queueUrlEnvKey);
                expect(names.queueLogicalId).toBe(
                    `${name.charAt(0).toUpperCase()}${name.slice(1)}Queue`
                );
            }
        );

        it('derives a logical id of letters and digits only', () => {
            expect(toPascalIdentifier('a-b_c-1d')).toBe('ABC1d');
        });

        it('getIntegrationQueueUrlEnvKey matches the full derivation', () => {
            expect(getIntegrationQueueUrlEnvKey('meta-leads')).toBe(
                getIntegrationResourceNames('meta-leads').queueUrlEnvKey
            );
        });
    });

    describe('isValidIntegrationName', () => {
        it.each(['meta-leads', 'zohoCRM', 'my_app', 's3', 'a-b-c', 'a1-2b'])(
            'accepts %s',
            (name) => {
                expect(isValidIntegrationName(name)).toBe(true);
            }
        );

        it.each([
            'meta-',
            '-meta',
            'a--b',
            'a-_b',
            '1abc',
            'meta leads',
            'meta.leads',
            '',
            undefined,
            42,
        ])('refuses %p', (name) => {
            expect(isValidIntegrationName(name)).toBe(false);
        });
    });

    describe('findIntegrationNameProblems', () => {
        it('finds nothing for distinct valid names', () => {
            expect(
                findIntegrationNameProblems(
                    defs('meta-leads', 'hubspot', 'zohoCRM')
                )
            ).toEqual([]);
        });

        it('reports a name that breaks the pattern', () => {
            const problems = findIntegrationNameProblems(defs('meta-'));
            expect(problems).toEqual([
                expect.objectContaining({
                    code: 'integration-name-invalid',
                    name: 'meta-',
                }),
            ]);
        });

        it('reports two names that share a queue logical id', () => {
            const problems = findIntegrationNameProblems(
                defs('meta-leads', 'metaLeads')
            );
            expect(problems).toEqual([
                expect.objectContaining({
                    code: 'integration-name-collision',
                    name: 'metaLeads',
                    message: expect.stringContaining('MetaLeadsQueue'),
                }),
            ]);
        });

        it('reports two names that share a queue URL env key', () => {
            const problems = findIntegrationNameProblems(
                defs('meta-leads', 'meta_leads')
            );
            expect(problems).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        code: 'integration-name-collision',
                        message: expect.stringContaining(
                            'META_LEADS_QUEUE_URL'
                        ),
                    }),
                ])
            );
        });

        it('reports names that differ only by case (same env key)', () => {
            const problems = findIntegrationNameProblems(
                defs('metaLeads', 'metaleads')
            );
            expect(problems).toEqual([
                expect.objectContaining({
                    code: 'integration-name-collision',
                    name: 'metaleads',
                    message: expect.stringContaining('METALEADS_QUEUE_URL'),
                }),
            ]);
        });

        it.each([
            ['report', 'ReportQueue'],
            ['admin-script', 'AdminScriptQueue'],
            ['internal-error', 'InternalErrorQueue'],
            ['dbMigration', 'DbMigrationQueue'],
        ])('reports %s against the Frigg queue %s', (name, id) => {
            const problems = findIntegrationNameProblems(defs(name));
            expect(problems).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        code: 'integration-name-collision',
                        name,
                        message: expect.stringContaining(id),
                    }),
                ])
            );
        });

        it.each(['auth', 'user', 'health', 'dlqProcessor'])(
            'reports %s against the Frigg function of that key',
            (name) => {
                expect(findIntegrationNameProblems(defs(name))).toEqual([
                    expect.objectContaining({
                        code: 'integration-name-collision',
                        name,
                        message: expect.stringContaining(
                            `function key "${name}", which a Frigg function`
                        ),
                    }),
                ]);
            }
        );

        it('allows prisma, which is a layer key and not a function', () => {
            expect(findIntegrationNameProblems(defs('prisma'))).toEqual([]);
        });

        it('matches Frigg function keys exactly, not by prefix', () => {
            expect(findIntegrationNameProblems(defs('authWebhook'))).toEqual(
                []
            );
        });

        it("reports a name that equals another integration's function key", () => {
            const problems = findIntegrationNameProblems([
                { name: 'foo', webhooks: true },
                { name: 'fooWebhook' },
            ]);
            expect(problems).toEqual([
                expect.objectContaining({
                    code: 'integration-name-collision',
                    name: 'fooWebhook',
                    message: expect.stringContaining(
                        'function key "fooWebhook"'
                    ),
                }),
            ]);
        });

        it('reports a name whose handler is too long', () => {
            const name = 'a'.repeat(26);
            expect(
                findIntegrationNameProblems([{ name, webhooks: true }])
            ).toEqual([
                expect.objectContaining({
                    code: 'integration-name-too-long',
                    name,
                }),
            ]);
        });

        it('leaves binding keys of one integration that sanitize alike to the builder', () => {
            const route = { extension: { routes: [{ path: '/x' }] } };
            expect(
                findIntegrationNameProblems([
                    { name: 'foo', extensions: { 'a-b': route, ab: route } },
                ])
            ).toEqual([]);
        });

        it('leaves exact duplicates to the caller', () => {
            expect(findIntegrationNameProblems(defs('a', 'a'))).toEqual([]);
        });
    });

    describe('getIntegrationFunctions', () => {
        it('lists the functions in build order with their handlers', () => {
            const functions = getIntegrationFunctions({
                name: 'meta-leads',
                webhooks: { enabled: true },
                extensions: {
                    'lead-ads': { extension: { routes: [{ path: '/x' }] } },
                    empty: { extension: { routes: [] } },
                },
            });
            expect(functions.map((fn) => fn.key)).toEqual([
                'meta-leads',
                'meta-leadsWebhook',
                'meta-leadsQueueWorker',
                'meta-leads__leadads',
            ]);
            expect(functions[1].handler).toBe(
                'node_modules/@friggframework/core/handlers/routers/integration-webhook-routers.handlers.meta-leadsWebhook.handler'
            );
        });
    });

    describe('findOverlongHandlers', () => {
        it('finds nothing for a short name', () => {
            expect(
                findOverlongHandlers({
                    name: 'meta-leads',
                    webhooks: true,
                    extensions: {
                        leadAds: { extension: { routes: [{ path: '/x' }] } },
                    },
                })
            ).toEqual([]);
        });

        it('reports the webhook handler of a long name', () => {
            const name = 'a'.repeat(26);
            const overlong = findOverlongHandlers({ name, webhooks: true });
            expect(overlong).toEqual([
                getIntegrationResourceNames(name).webhookHandler,
            ]);
            expect(overlong[0].length).toBeGreaterThan(
                MAX_LAMBDA_HANDLER_LENGTH
            );
            expect(findOverlongHandlers({ name })).toEqual([]);
        });
    });
});
