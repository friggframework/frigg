const { DummyIntegration } = require('./dummy-integration-class');

// A class whose Definition.name differs from its first module's name, so
// GET /api/integrations advertises `type: 'advertised-type'` while the class
// is named 'canonical'.
class AdvertisedTypeModule {
    static definition = {
        getName: () => 'advertised-type',
    };
}

class AdvertisedTypeIntegration extends DummyIntegration {
    static Definition = {
        ...DummyIntegration.Definition,
        name: 'canonical',
        modules: {
            advertised: AdvertisedTypeModule,
        },
    };
}

module.exports = { AdvertisedTypeIntegration };
