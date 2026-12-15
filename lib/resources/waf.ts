import * as wafv2 from 'aws-cdk-lib/aws-wafv2'
import { Construct } from 'constructs'
import { deployEnv } from '../utilities/config'

export function createWaf (scope: Construct, apiArn: string): void {
  const webAcl = new wafv2.CfnWebACL(
    scope,
    `${deployEnv()}-WiSaw-WebACL`,
    {
      name: `${deployEnv()}-cdk-wisaw-waf`,
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `${deployEnv()}-cdk-wisaw-waf`,
        sampledRequestsEnabled: true
      },
      rules: [
        {
          name: `${deployEnv()}-rate-limit-per-ip`,
          priority: 1,
          action: { block: {} },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: `${deployEnv()}-rate-limit-per-ip`,
            sampledRequestsEnabled: true
          },
          statement: {
            rateBasedStatement: {
              limit: 1000,
              aggregateKeyType: 'IP'
            }
          }
        },
        {
          name: `${deployEnv()}-aws-ip-reputation-list`,
          priority: 10,
          overrideAction: { none: {} },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: `${deployEnv()}-aws-ip-reputation-list`,
            sampledRequestsEnabled: true
          },
          statement: {
            managedRuleGroupStatement: {
              vendorName: 'AWS',
              name: 'AWSManagedRulesAmazonIpReputationList'
            }
          }
        },
        {
          name: `${deployEnv()}-aws-common-rule-set`,
          priority: 20,
          overrideAction: { none: {} },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: `${deployEnv()}-aws-common-rule-set`,
            sampledRequestsEnabled: true
          },
          statement: {
            managedRuleGroupStatement: {
              vendorName: 'AWS',
              name: 'AWSManagedRulesCommonRuleSet',
              // SizeRestrictions_BODY has a hard 8192-byte cap and blocks
              // recordDeviceAttestation: its base64 App Attest proof (CBOR +
              // Apple cert chain) is the app's only >8 KB request body, and the
              // proof must travel verbatim. Excluding body-SIZE inspection does
              // not widen the injection surface: the API is JSON-only POST to
              // /graphql, every resolver uses parameterized SQL, AppSync enforces
              // its own request-size limit, and the group's content-inspection
              // rules (XSS/RFI/SQLi) stay active. Do not remove this exclusion.
              excludedRules: [{ name: 'SizeRestrictions_BODY' }]
            }
          }
        }
      ]
    }
  )

  new wafv2.CfnWebACLAssociation(
    scope,
    `${deployEnv()}-WiSaw-WebACL-Association`,
    {
      webAclArn: webAcl.attrArn,
      resourceArn: apiArn
    }
  )
}
