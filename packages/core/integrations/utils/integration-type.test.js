const {
    getAdvertisedIntegrationType,
    getAcceptedIntegrationTypes,
    integrationClassMatchesType,
    findIntegrationClassForType,
} = require('./integration-type');

function integrationClass(name, moduleNames) {
    const modules = {};
    for (const moduleName of moduleNames) {
        modules[`${moduleName}Key`] = {
            definition: { getName: () => moduleName },
        };
    }
    return { Definition: { name, modules } };
}

describe('integration type matching', () => {
    const sameNames = integrationClass('hubspot', ['hubspot', 'quo']);
    const differentNames = integrationClass('metaleadads', [
        'meta-leads',
        'quo-meta-leads',
    ]);

    describe('getAdvertisedIntegrationType', () => {
        it('returns the first module name, as GET /api/integrations lists it', () => {
            expect(getAdvertisedIntegrationType(differentNames)).toBe(
                'meta-leads'
            );
        });

        it('returns null when the class has no usable first module', () => {
            expect(getAdvertisedIntegrationType({ Definition: {} })).toBeNull();
            expect(
                getAdvertisedIntegrationType({
                    Definition: { modules: { a: {} } },
                })
            ).toBeNull();
            expect(
                getAdvertisedIntegrationType({
                    Definition: {
                        modules: {
                            a: {
                                definition: {
                                    getName: () => {
                                        throw new Error('boom');
                                    },
                                },
                            },
                        },
                    },
                })
            ).toBeNull();
            expect(getAdvertisedIntegrationType(undefined)).toBeNull();
        });
    });

    describe('getAcceptedIntegrationTypes', () => {
        it('lists Definition.name first, then the advertised type', () => {
            expect(getAcceptedIntegrationTypes(differentNames)).toEqual([
                'metaleadads',
                'meta-leads',
            ]);
        });

        it("leaves out an advertised type that is another class's name, when given the classes", () => {
            const shadow = integrationClass('hubspot-sync', ['hubspot']);
            expect(
                getAcceptedIntegrationTypes(shadow, [sameNames, shadow])
            ).toEqual(['hubspot-sync']);
            expect(
                getAcceptedIntegrationTypes(differentNames, [
                    sameNames,
                    differentNames,
                ])
            ).toEqual(['metaleadads', 'meta-leads']);
        });

        it('lists one type when both names are the same', () => {
            expect(getAcceptedIntegrationTypes(sameNames)).toEqual(['hubspot']);
        });
    });

    describe('integrationClassMatchesType', () => {
        it('matches Definition.name and the advertised type only', () => {
            expect(
                integrationClassMatchesType(differentNames, 'metaleadads')
            ).toBe(true);
            expect(
                integrationClassMatchesType(differentNames, 'meta-leads')
            ).toBe(true);
            expect(
                integrationClassMatchesType(differentNames, 'quo-meta-leads')
            ).toBe(false);
            expect(integrationClassMatchesType(differentNames, '')).toBe(false);
            expect(integrationClassMatchesType(differentNames, undefined)).toBe(
                false
            );
        });
    });

    describe('findIntegrationClassForType', () => {
        it('finds a class by Definition.name or by its advertised type', () => {
            const classes = [sameNames, differentNames];
            expect(findIntegrationClassForType(classes, 'metaleadads')).toBe(
                differentNames
            );
            expect(findIntegrationClassForType(classes, 'meta-leads')).toBe(
                differentNames
            );
            expect(findIntegrationClassForType(classes, 'hubspot')).toBe(
                sameNames
            );
        });

        it('prefers an exact Definition.name match over an advertised type', () => {
            // `shadow` advertises 'hubspot' (its first module) but is not named so.
            const shadow = integrationClass('hubspot-sync', ['hubspot']);
            expect(
                findIntegrationClassForType([shadow, sameNames], 'hubspot')
            ).toBe(sameNames);
        });

        it('returns undefined for an unknown type or bad input', () => {
            expect(
                findIntegrationClassForType([sameNames], 'unknown')
            ).toBeUndefined();
            expect(
                findIntegrationClassForType([sameNames], undefined)
            ).toBeUndefined();
            expect(
                findIntegrationClassForType(undefined, 'hubspot')
            ).toBeUndefined();
        });
    });
});
