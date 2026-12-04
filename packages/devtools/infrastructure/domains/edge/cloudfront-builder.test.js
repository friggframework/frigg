/**
 * Tests for the CloudFront edge builder: an opt-in CloudFront distribution in
 * front of the HTTP API, so that clients get hybrid post-quantum TLS key
 * exchange (API Gateway HTTP APIs support only the classical TLS_1_2 policy).
 */

const {
    CloudFrontBuilder,
    CACHING_DISABLED_POLICY_ID,
    ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID,
} = require('./cloudfront-builder');

const CERT_ARN =
    'arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

describe('CloudFrontBuilder', () => {
    let builder;
    const originalSkipDiscovery = process.env.FRIGG_SKIP_AWS_DISCOVERY;

    beforeEach(() => {
        builder = new CloudFrontBuilder();
        delete process.env.FRIGG_SKIP_AWS_DISCOVERY;
    });

    afterEach(() => {
        if (originalSkipDiscovery === undefined) {
            delete process.env.FRIGG_SKIP_AWS_DISCOVERY;
        } else {
            process.env.FRIGG_SKIP_AWS_DISCOVERY = originalSkipDiscovery;
        }
    });

    describe('shouldExecute()', () => {
        it('runs only when cloudFront.enable is true', () => {
            expect(
                builder.shouldExecute({ cloudFront: { enable: true } })
            ).toBe(true);
            expect(
                builder.shouldExecute({ cloudFront: { enable: false } })
            ).toBe(false);
            expect(builder.shouldExecute({})).toBe(false);
        });

        it('skips local builds', () => {
            process.env.FRIGG_SKIP_AWS_DISCOVERY = 'true';
            expect(
                builder.shouldExecute({ cloudFront: { enable: true } })
            ).toBe(false);
        });

        it('has no builder dependencies (osls creates the HttpApi)', () => {
            expect(builder.getDependencies()).toEqual([]);
            expect(builder.getName()).toBe('CloudFrontBuilder');
        });
    });

    describe('validate()', () => {
        it('accepts the minimal configuration', () => {
            const result = builder.validate({ cloudFront: { enable: true } });
            expect(result.errors).toEqual([]);
        });

        it('accepts a custom domain with a us-east-1 ACM certificate', () => {
            const result = builder.validate({
                cloudFront: {
                    enable: true,
                    domainNames: ['api.example.com'],
                    certificateArn: CERT_ARN,
                    priceClass: 'PriceClass_All',
                },
            });
            expect(result.errors).toEqual([]);
        });

        it('refuses an unknown price class', () => {
            const result = builder.validate({
                cloudFront: { enable: true, priceClass: 'PriceClass_Cheap' },
            });
            expect(result.errors.join('\n')).toMatch(/priceClass/);
        });

        it('refuses domainNames without a certificateArn, and the reverse', () => {
            expect(
                builder
                    .validate({
                        cloudFront: {
                            enable: true,
                            domainNames: ['api.example.com'],
                        },
                    })
                    .errors.join('\n')
            ).toMatch(/certificateArn/);
            expect(
                builder
                    .validate({
                        cloudFront: { enable: true, certificateArn: CERT_ARN },
                    })
                    .errors.join('\n')
            ).toMatch(/domainNames/);
        });

        it('refuses a certificate outside us-east-1 (CloudFront reads ACM only there)', () => {
            const result = builder.validate({
                cloudFront: {
                    enable: true,
                    domainNames: ['api.example.com'],
                    certificateArn: CERT_ARN.replace('us-east-1', 'eu-west-1'),
                },
            });
            expect(result.errors.join('\n')).toMatch(/us-east-1/);
        });

        it('refuses domainNames that are not a list of strings', () => {
            const result = builder.validate({
                cloudFront: {
                    enable: true,
                    domainNames: 'api.example.com',
                    certificateArn: CERT_ARN,
                },
            });
            expect(result.errors.join('\n')).toMatch(/domainNames/);
        });
    });

    describe('build()', () => {
        it('puts a distribution in front of the HttpApi with caching disabled', async () => {
            const result = await builder.build(
                { cloudFront: { enable: true } },
                {}
            );
            const distribution = result.resources.FriggCloudFrontDistribution;

            expect(distribution.Type).toBe('AWS::CloudFront::Distribution');
            const config = distribution.Properties.DistributionConfig;
            expect(config.Enabled).toBe(true);
            expect(config.PriceClass).toBe('PriceClass_100');
            expect(config.HttpVersion).toBe('http2and3');

            expect(config.Origins).toHaveLength(1);
            const [origin] = config.Origins;
            expect(origin.DomainName).toEqual({
                'Fn::Join': [
                    '',
                    [
                        { Ref: 'HttpApi' },
                        '.execute-api.',
                        { Ref: 'AWS::Region' },
                        '.amazonaws.com',
                    ],
                ],
            });
            expect(origin.CustomOriginConfig).toEqual(
                expect.objectContaining({
                    OriginProtocolPolicy: 'https-only',
                    OriginSSLProtocols: ['TLSv1.2'],
                    OriginReadTimeout: 30,
                })
            );

            const behavior = config.DefaultCacheBehavior;
            expect(behavior.TargetOriginId).toBe(origin.Id);
            expect(behavior.ViewerProtocolPolicy).toBe('https-only');
            expect(behavior.AllowedMethods).toEqual(
                expect.arrayContaining([
                    'GET',
                    'HEAD',
                    'OPTIONS',
                    'PUT',
                    'PATCH',
                    'POST',
                    'DELETE',
                ])
            );
            expect(behavior.CachePolicyId).toBe(CACHING_DISABLED_POLICY_ID);
            expect(behavior.OriginRequestPolicyId).toBe(
                ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID
            );
        });

        it('uses only the stack name as Comment, to stay within the 128-character limit', async () => {
            const result = await builder.build({ cloudFront: { enable: true } }, {});
            const config = result.resources.FriggCloudFrontDistribution.Properties.DistributionConfig;

            // CloudFormation stack names are at most 128 characters.
            expect(config.Comment).toBe('${self:service}-${self:provider.stage}');
        });

        it('uses the AWS managed policy ids for CachingDisabled and AllViewerExceptHostHeader', () => {
            expect(CACHING_DISABLED_POLICY_ID).toBe(
                '4135ea2d-6df8-44a3-9df3-4b5a84be39ad'
            );
            expect(ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID).toBe(
                'b689b0a8-53d0-40ab-baf2-68738e2966ac'
            );
        });

        it('uses the default CloudFront certificate without a custom domain', async () => {
            const result = await builder.build(
                { cloudFront: { enable: true } },
                {}
            );
            const config =
                result.resources.FriggCloudFrontDistribution.Properties
                    .DistributionConfig;

            expect(config.ViewerCertificate).toEqual({
                CloudFrontDefaultCertificate: true,
            });
            expect(config).not.toHaveProperty('Aliases');
        });

        it('uses the ACM certificate, SNI and TLS 1.2+ with a custom domain', async () => {
            const result = await builder.build(
                {
                    cloudFront: {
                        enable: true,
                        domainNames: ['api.example.com'],
                        certificateArn: CERT_ARN,
                        priceClass: 'PriceClass_200',
                    },
                },
                {}
            );
            const config =
                result.resources.FriggCloudFrontDistribution.Properties
                    .DistributionConfig;

            expect(config.Aliases).toEqual(['api.example.com']);
            expect(config.PriceClass).toBe('PriceClass_200');
            expect(config.ViewerCertificate).toEqual({
                AcmCertificateArn: CERT_ARN,
                SslSupportMethod: 'sni-only',
                MinimumProtocolVersion: 'TLSv1.2_2021',
            });
        });

        it('exports the public URL and the distribution id as stack outputs', async () => {
            const result = await builder.build(
                { cloudFront: { enable: true } },
                {}
            );

            expect(result.outputs.FriggCloudFrontUrl.Value).toEqual({
                'Fn::Join': [
                    '',
                    [
                        'https://',
                        {
                            'Fn::GetAtt': [
                                'FriggCloudFrontDistribution',
                                'DomainName',
                            ],
                        },
                    ],
                ],
            });
            expect(result.outputs.FriggCloudFrontDistributionId.Value).toEqual({
                Ref: 'FriggCloudFrontDistribution',
            });
        });

        it('adds no IAM statements, functions or environment to the app', async () => {
            const result = await builder.build(
                { cloudFront: { enable: true } },
                {}
            );

            expect(result.iamStatements).toEqual([]);
            expect(result.functions).toEqual({});
            expect(result.environment).toEqual({});
        });
    });
});
