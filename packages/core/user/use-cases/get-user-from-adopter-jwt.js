const Boom = require('@hapi/boom');

/**
 * STUB: Use case for retrieving a user from adopter-provided JWT token.
 *
 * This is a stub implementation for future JWT authentication support.
 * When implemented, this will allow adopters to use their own JWT tokens
 * for authentication instead of Frigg's native token system.
 *
 * FUTURE IMPLEMENTATION REQUIREMENTS:
 * - Validate JWT signature using jwtConfig.secret from app definition
 * - Support configurable signing algorithms (HS256, HS384, HS512, RS256, RS384, RS512)
 * - Extract user identifiers from JWT claims based on jwtConfig.userIdClaim and jwtConfig.orgIdClaim
 * - Find or create user based on extracted claim values
 * - Handle token expiration and validation errors
 * - Support refresh tokens (optional)
 * - Validate user ID conflicts if both individual and org IDs present in JWT
 *
 * RECOMMENDED IMPLEMENTATION:
 * - Use 'jsonwebtoken' package for JWT parsing and validation
 * - Cache JWT public keys for RS* algorithms
 * - Add comprehensive error handling for invalid tokens
 * - Log authentication attempts for security auditing
 *
 * @todo Implement JWT validation with jsonwebtoken package
 * @todo Add unit tests for JWT parsing and claim extraction
 * @todo Document adopter JWT integration guide in Frigg docs
 * @todo Add support for JWT refresh tokens
 * @todo Implement JWT public key caching for RS* algorithms
 *
 * @class GetUserFromAdopterJwt
 */
class GetUserFromAdopterJwt {
    /**
     * Creates a new GetUserFromAdopterJwt instance.
     * @param {Object} params - Configuration parameters.
     * @param {import('../repositories/user-repository-interface').UserRepositoryInterface} params.userRepository - Repository for user data operations.
     * @param {Object} params.userConfig - The user config in the app definition.
     */
    constructor({ userRepository, userConfig }) {
        this.userRepository = userRepository;
        this.userConfig = userConfig;
    }

    /**
     * Executes the use case.
     * @async
     * @param {string} jwtToken - The JWT token from the Authorization header.
     * @returns {Promise<import('../user').User>} The authenticated user object.
     * @throws {Boom} 501 Not Implemented - This feature is not yet available.
     */
    async execute(jwtToken) {
        throw Boom.notImplemented(
            'Adopter JWT authentication is not yet implemented. ' +
                'This feature is planned for a future Frigg release. ' +
                'Please use one of the supported authentication modes instead: ' +
                'friggToken (native bearer token) or xFriggHeaders (backend-to-backend with x-frigg-appUserId/appOrgId headers).'
        );
    }
}

module.exports = { GetUserFromAdopterJwt };


