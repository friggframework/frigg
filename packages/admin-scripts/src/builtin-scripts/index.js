const { RefreshOAuthTokensScript } = require('./refresh-oauth-tokens-script');

// Registered by the bootstrap when the app definition sets `admin.includeBuiltinScripts`.
const BUILTIN_SCRIPTS = [RefreshOAuthTokensScript];

module.exports = { BUILTIN_SCRIPTS, RefreshOAuthTokensScript };
