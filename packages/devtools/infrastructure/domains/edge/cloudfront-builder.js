/**
 * CloudFront Builder
 *
 * Domain Layer - Hexagonal Architecture
 *
 * Opt-in CloudFront distribution in front of the app's HTTP API.
 *
 * Why: API Gateway HTTP APIs support only the TLS_1_2 security policy, which
 * has no post-quantum key exchange. CloudFront prefers hybrid post-quantum key
 * exchange (X25519MLKEM768) on every TLS security policy for client-to-edge
 * connections. With this builder, clients that use the CloudFront URL get
 * post-quantum protection against "harvest now, decrypt later".
 *
 * Limits (documented in docs/reference/post-quantum-readiness.md):
 * - The CloudFront-to-API Gateway connection is classical TLS (AWS: origin
 *   support is "coming soon").
 * - The execute-api URL stays reachable with classical TLS.
 * - The WebSocket API is not covered.
 *
 * Configuration (app definition):
 *   cloudFront: {
 *     enable: true,
 *     priceClass: 'PriceClass_100',          // optional
 *     domainNames: ['api.example.com'],      // optional, with certificateArn
 *     certificateArn: 'arn:aws:acm:us-east-1:...', // ACM, us-east-1 only
 *   }
 */

const {
    InfrastructureBuilder,
    ValidationResult,
} = require('../shared/base-builder');

/** AWS managed cache policy "Managed-CachingDisabled". */
const CACHING_DISABLED_POLICY_ID = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';

/**
 * AWS managed origin request policy "Managed-AllViewerExceptHostHeader":
 * forwards all viewer headers (Authorization included), cookies and query
 * strings, but not Host, which API Gateway needs to be its own host name.
 */
const ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID =
    'b689b0a8-53d0-40ab-baf2-68738e2966ac';

const PRICE_CLASSES = ['PriceClass_100', 'PriceClass_200', 'PriceClass_All'];
const DEFAULT_PRICE_CLASS = 'PriceClass_100';
const ORIGIN_ID = 'FriggHttpApi';
const DISTRIBUTION_LOGICAL_ID = 'FriggCloudFrontDistribution';
const ACM_US_EAST_1_ARN =
    /^arn:aws[a-z-]*:acm:us-east-1:\d{12}:certificate\/[A-Za-z0-9-]+$/;

class CloudFrontBuilder extends InfrastructureBuilder {
    constructor() {
        super();
        this.name = 'CloudFrontBuilder';
    }

    shouldExecute(appDefinition) {
        // Local builds (frigg start) deploy nothing to AWS.
        if (process.env.FRIGG_SKIP_AWS_DISCOVERY === 'true') {
            return false;
        }
        return appDefinition.cloudFront?.enable === true;
    }

    getDependencies() {
        return [];
    }

    validate(appDefinition) {
        const result = new ValidationResult();
        const config = appDefinition.cloudFront || {};

        if (
            config.priceClass !== undefined &&
            !PRICE_CLASSES.includes(config.priceClass)
        ) {
            result.addError(
                `cloudFront.priceClass must be one of ${PRICE_CLASSES.join(
                    ', '
                )}.`
            );
        }

        const hasDomainNames = config.domainNames !== undefined;
        const hasCertificate = config.certificateArn !== undefined;

        if (
            hasDomainNames &&
            (!Array.isArray(config.domainNames) ||
                config.domainNames.length === 0 ||
                !config.domainNames.every(
                    (name) => typeof name === 'string' && name.length > 0
                ))
        ) {
            result.addError(
                'cloudFront.domainNames must be a non-empty list of host names.'
            );
        }
        if (hasDomainNames && !hasCertificate) {
            result.addError(
                'cloudFront.domainNames needs cloudFront.certificateArn (an ACM certificate in us-east-1).'
            );
        }
        if (hasCertificate && !hasDomainNames) {
            result.addError(
                'cloudFront.certificateArn needs cloudFront.domainNames.'
            );
        }
        if (
            hasCertificate &&
            !ACM_US_EAST_1_ARN.test(String(config.certificateArn))
        ) {
            result.addError(
                'cloudFront.certificateArn must be an ACM certificate ARN in us-east-1. CloudFront reads certificates only from us-east-1.'
            );
        }

        return result;
    }

    async build(appDefinition) {
        console.log(
            `\n[${this.name}] Configuring CloudFront in front of the HTTP API...`
        );
        const config = appDefinition.cloudFront || {};
        const hasCustomDomain =
            Array.isArray(config.domainNames) && config.domainNames.length > 0;

        const distributionConfig = {
            Enabled: true,
            // CloudFront allows 128 characters; a stack name is at most 128.
            Comment: '${self:service}-${self:provider.stage}',
            HttpVersion: 'http2and3',
            IPV6Enabled: true,
            PriceClass: config.priceClass || DEFAULT_PRICE_CLASS,
            Origins: [
                {
                    Id: ORIGIN_ID,
                    DomainName: {
                        'Fn::Join': [
                            '',
                            [
                                { Ref: 'HttpApi' },
                                '.execute-api.',
                                { Ref: 'AWS::Region' },
                                '.amazonaws.com',
                            ],
                        ],
                    },
                    CustomOriginConfig: {
                        OriginProtocolPolicy: 'https-only',
                        OriginSSLProtocols: ['TLSv1.2'],
                        // API Gateway ends HTTP API requests after 30 s.
                        OriginReadTimeout: 30,
                        OriginKeepaliveTimeout: 5,
                    },
                },
            ],
            DefaultCacheBehavior: {
                TargetOriginId: ORIGIN_ID,
                ViewerProtocolPolicy: 'https-only',
                AllowedMethods: [
                    'GET',
                    'HEAD',
                    'OPTIONS',
                    'PUT',
                    'PATCH',
                    'POST',
                    'DELETE',
                ],
                CachedMethods: ['GET', 'HEAD'],
                CachePolicyId: CACHING_DISABLED_POLICY_ID,
                OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID,
            },
            ViewerCertificate: hasCustomDomain
                ? {
                      AcmCertificateArn: config.certificateArn,
                      SslSupportMethod: 'sni-only',
                      MinimumProtocolVersion: 'TLSv1.2_2021',
                  }
                : { CloudFrontDefaultCertificate: true },
        };

        if (hasCustomDomain) {
            distributionConfig.Aliases = [...config.domainNames];
        }

        console.log(
            `   ✓ CloudFront distribution (${distributionConfig.PriceClass}${
                hasCustomDomain ? `, ${config.domainNames.join(', ')}` : ''
            })`
        );

        return {
            resources: {
                [DISTRIBUTION_LOGICAL_ID]: {
                    Type: 'AWS::CloudFront::Distribution',
                    Properties: { DistributionConfig: distributionConfig },
                },
            },
            outputs: {
                FriggCloudFrontUrl: {
                    Description:
                        'Public URL of the app through CloudFront (hybrid post-quantum TLS for clients)',
                    Value: {
                        'Fn::Join': [
                            '',
                            [
                                'https://',
                                {
                                    'Fn::GetAtt': [
                                        DISTRIBUTION_LOGICAL_ID,
                                        'DomainName',
                                    ],
                                },
                            ],
                        ],
                    },
                },
                FriggCloudFrontDistributionId: {
                    Description: 'CloudFront distribution id',
                    Value: { Ref: DISTRIBUTION_LOGICAL_ID },
                },
            },
            iamStatements: [],
            functions: {},
            environment: {},
        };
    }
}

module.exports = {
    CloudFrontBuilder,
    CACHING_DISABLED_POLICY_ID,
    ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID,
};
