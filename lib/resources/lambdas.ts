import * as cdk from 'aws-cdk-lib'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import * as logs from 'aws-cdk-lib/aws-logs'
import { NodejsFunction, SourceMapMode } from 'aws-cdk-lib/aws-lambda-nodejs'
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets'
import { Rule, Schedule } from 'aws-cdk-lib/aws-events'
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront'
import * as iam from 'aws-cdk-lib/aws-iam'
import { Construct } from 'constructs'
import * as path from 'path'
import { deployEnv } from '../utilities/config'
import { writeEdgeBucketConfig } from '../utilities/edgeMediaBucket'
import { attestationEnvWarnings } from '../utilities/attestationEnv'

export function createLambdas (scope: Construct, config: any, api?: any): any {
  // Surface missing attestation env at synth time — the client hides runtime
  // failures by design, so an empty key would otherwise go unnoticed forever.
  attestationEnvWarnings(config).forEach((warning) => console.warn(warning))

  const sharpLayerArn =
    'arn:aws:lambda:us-east-1:963958500685:layer:sharp-layer:2'

  // Create the Lambda function that will map GraphQL operations into Postgres
  const wisawFnLogGroup = new logs.LogGroup(scope, `${deployEnv()}-WiSaw-GraphQlMapFunction-cdk-LogGroup`, {
    logGroupName: `/aws/lambda/${deployEnv()}-cdk-wisaw-fn`,
    retention: logs.RetentionDays.ONE_DAY,
    removalPolicy: cdk.RemovalPolicy.DESTROY
  })

  const wisawFn = new NodejsFunction(
    scope,
    `${deployEnv()}-WiSaw-GraphQlMapFunction-cdk`,
    {
      // node-app-attest@2.2.0 requires node >= 24 (engines field).
      runtime: lambda.Runtime.NODEJS_24_X,
      // handler: "index.handler",
      entry: path.join(__dirname, '../../lambda-fns/index.ts'),
      handler: 'main',
      bundling: {
        minify: true,
        target: 'es2020',
        sourceMap: true,
        sourceMapMode: SourceMapMode.INLINE,
        sourcesContent: false,
        loader: { '.pem': 'text' }
        // externalModules: ["sharp"],
      },
      // layers: [
      //   lambda.LayerVersion.fromLayerVersionArn(
      //     scope,
      //     `${deployEnv()}-GraphQlMapFunction`,
      //     sharpLayerArn,
      //   ),
      // ],
      logGroup: wisawFnLogGroup,
      memorySize: 10240,
      // memorySize: 3008,
      timeout: cdk.Duration.seconds(30),
      environment: {
        ...config,
        DEEP_LINK_BASE_URL: process.env.DEEP_LINK_BASE_URL ?? '',
        MIN_APP_VERSION: config.MIN_APP_VERSION ?? '1.0.0',
        MIN_APP_BUILD: config.MIN_APP_BUILD ?? '0',
        UPDATE_MESSAGE: config.UPDATE_MESSAGE ?? ''
      }
    }
  )

  const processUploadedImageLambdaFunctionLogGroup = new logs.LogGroup(scope, `${deployEnv()}_processUploadedImage-LogGroup`, {
    logGroupName: `/aws/lambda/${deployEnv()}-cdk-wisaw-fn-processUploadedImage`, // Assuming default naming or explicit? Wait, the function name is not explicit in the original code?
    // Ah, looking at original code: functionName is NOT specified for processUploadedImageLambdaFunction.
    // If functionName is not specified, CDK generates one.
    // But I need to specify logGroupName to be sure, or let CDK manage it?
    // If I pass logGroup, CDK will use it.
    // But if I want to match existing logs, I need to know the name.
    // The original code didn't specify functionName, so it was auto-generated.
    // Wait, let me check the original code again.
    retention: logs.RetentionDays.ONE_DAY,
    removalPolicy: cdk.RemovalPolicy.DESTROY
  })

  const processUploadedImageLambdaFunction = new NodejsFunction(
    scope,
    `${deployEnv()}_processUploadedImage`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, '../../lambda-fns/lambdas/processUploadedImage/index.ts'),
      handler: 'main',
      bundling: {
        minify: true,
        target: 'es2020',
        sourceMap: true,
        sourceMapMode: SourceMapMode.INLINE,
        sourcesContent: false,
        externalModules: ['sharp'],
        loader: { '.pem': 'text' }
      },
      layers: [
        lambda.LayerVersion.fromLayerVersionArn(
          scope,
          `${deployEnv()}-processUploadedImage`,
          sharpLayerArn
        )
      ],
      logGroup: processUploadedImageLambdaFunctionLogGroup,
      memorySize: 10240,
      // memorySize: 3008,
      timeout: cdk.Duration.seconds(30),
      environment: {
        ...config,
        APPSYNC_GRAPHQL_ENDPOINT: api?.graphqlUrl ?? '',
        APPSYNC_API_KEY: api?.apiKey ?? ''
      }
    }
  )

  // Grant access to the AppSync API for subscription notifications
  if (api) {
    processUploadedImageLambdaFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['appsync:GraphQL'],
      resources: [`${String(api.arn)}/*`]
    }))
  }

  // Grant access to AWS Location Service for reverse geocoding (used by autoGroupPhotosIntoWaves)
  processUploadedImageLambdaFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ['geo-places:ReverseGeocode'],
    resources: ['*']
  }))

  const processDeletedImageLambdaFunctionLogGroup = new logs.LogGroup(scope, `${deployEnv()}_processDeletedImage-LogGroup`, {
    logGroupName: `/aws/lambda/${deployEnv()}-cdk-wisaw-fn-processDeletedImage`,
    retention: logs.RetentionDays.ONE_DAY,
    removalPolicy: cdk.RemovalPolicy.DESTROY
  })

  const processDeletedImageLambdaFunction = new NodejsFunction(
    scope,
    `${deployEnv()}_processDeletedImage`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      // handler: "index.handler",
      entry: path.join(__dirname, '../../lambda-fns/lambdas/processDeletedImage/index.ts'),
      handler: 'main',
      bundling: {
        minify: true,
        target: 'es2020',
        sourceMap: true,
        sourceMapMode: SourceMapMode.INLINE,
        sourcesContent: false,
        loader: { '.pem': 'text' }
        // externalModules: ["sharp"],
      },
      // layers: [
      //   lambda.LayerVersion.fromLayerVersionArn(
      //     scope,
      //     `${deployEnv()}-_processDeletedImage`,
      //     sharpLayerArn,
      //   ),
      // ],
      logGroup: processDeletedImageLambdaFunctionLogGroup,
      // memorySize: 10240,
      memorySize: 1024,
      timeout: cdk.Duration.seconds(30),
      environment: {
        ...config
      }
    }
  )

  const cleanupAbuseReportsLambdaFunctionLogGroup = new logs.LogGroup(scope, `${deployEnv()}_cleaupupAbuseReports-LogGroup`, {
    logGroupName: `/aws/lambda/${deployEnv()}-cdk-wisaw-fn-cleaupupAbuseReports`, // Assuming naming convention
    retention: logs.RetentionDays.ONE_DAY,
    removalPolicy: cdk.RemovalPolicy.DESTROY
  })

  const cleanupAbuseReportsLambdaFunction = new NodejsFunction(
    scope,
    `${deployEnv()}_cleaupupAbuseReports`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      // handler: "index.handler",
      entry: path.join(__dirname, '../../lambda-fns/lambdas/cleaupupAbuseReports/index.ts'),
      handler: 'main',
      bundling: {
        minify: true,
        target: 'es2020',
        sourceMap: true,
        sourceMapMode: SourceMapMode.INLINE,
        sourcesContent: false,
        loader: { '.pem': 'text' }
        // externalModules: ["sharp"],
      },
      // layers: [
      //   lambda.LayerVersion.fromLayerVersionArn(
      //     scope,
      //     `${deployEnv()}-_cleaupupAbuseReports`,
      //     sharpLayerArn,
      //   ),
      // ],
      logGroup: cleanupAbuseReportsLambdaFunctionLogGroup,
      // memorySize: 10240,
      memorySize: 1024,
      timeout: cdk.Duration.seconds(30),
      environment: {
        ...config
      }
    }
  )

  const cleanupAbuseReportsLambdaTarget = new LambdaFunction(
    cleanupAbuseReportsLambdaFunction
  )

  // eslint-disable-next-line no-new
  new Rule(scope, `${deployEnv()}_lambda-polling-rule`, {
    description: 'Rule to trigger scheduled lambda',
    // schedule: Schedule.rate(cdk.Duration.minutes(1)),
    schedule: Schedule.rate(cdk.Duration.hours(24)),
    targets: [cleanupAbuseReportsLambdaTarget]
  })

  let generateSiteMapLambdaFunction: NodejsFunction | undefined
  let injectMetaTagsLambdaFunctionPhoto: cloudfront.experimental.EdgeFunction | undefined
  let injectMetaTagsLambdaFunctionVideo: cloudfront.experimental.EdgeFunction | undefined
  let redirectLambdaEdgeFunction: cloudfront.experimental.EdgeFunction | undefined
  let injectStaticMetaTagsLambdaFunction: cloudfront.experimental.EdgeFunction | undefined

  if (deployEnv() === 'prod') {
    const generateSiteMapLambdaFunctionLogGroup = new logs.LogGroup(scope, `${deployEnv()}_generateSiteMap-LogGroup`, {
      logGroupName: `/aws/lambda/${deployEnv()}-cdk-wisaw-fn-generateSiteMap`,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY
    })

    generateSiteMapLambdaFunction = new NodejsFunction(
      scope,
      `${deployEnv()}_generateSiteMap`,
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        entry: path.join(__dirname, '../../lambda-fns/lambdas/generateSiteMap/index.ts'),
        handler: 'main',
        bundling: {
          minify: true,
          target: 'es2020',
          sourceMap: true,
          sourceMapMode: SourceMapMode.INLINE,
          sourcesContent: false,
          loader: { '.pem': 'text' }
        },
        logGroup: generateSiteMapLambdaFunctionLogGroup,
        memorySize: 1024,
        // The run also publishes SEO sidecars for recently changed photos on top of building
        // the sitemap, which the original 30s budget did not account for.
        timeout: cdk.Duration.seconds(120),
        environment: {
          ...config
        }
        // role: lambdaExecutionRole, // Assign the imported role to the Lambda function
      }
    )

    const generateSiteMapLambdaFunctionTarget = new LambdaFunction(
      generateSiteMapLambdaFunction
    )

    // eslint-disable-next-line no-new
    new Rule(scope, 'lambda-polling-rule', {
      description: 'Rule to trigger scheduled lambda',
      schedule: Schedule.rate(cdk.Duration.hours(5)),
      // schedule: Schedule.rate(cdk.Duration.minutes(1)),
      targets: [generateSiteMapLambdaFunctionTarget]
    })

    // lambda@edge function for ingecting OG meta tags on the fly
    const injectMetaTagsLambdaFunctionPhotoLogGroup = new logs.LogGroup(scope, `${deployEnv()}_injectPhotoMetaTagsLambdaFunction_photo-LogGroup`, {
      logGroupName: `/aws/lambda/us-east-1.${deployEnv()}-cdk-injectMetaTagsLambdaFn-photo`, // Edge functions usually have region prefix in log group name if executed in region, but for home region it might be different?
      // Actually, for Edge functions, the logs in us-east-1 are usually at /aws/lambda/us-east-1.<FunctionName>
      // But wait, if I create a LogGroup here, I am creating it in the region where the stack is deployed (us-east-1).
      // The EdgeFunction construct creates the function in us-east-1.
      // The logs for executions in us-east-1 will go to a log group in us-east-1.
      // The name of that log group is /aws/lambda/us-east-1.<FunctionName> ?
      // Or just /aws/lambda/<FunctionName> ?
      // For Lambda@Edge, the function name in CloudFront includes the region? No.
      // Let's check the original code or assumptions.
      // The original code didn't specify functionName for EdgeFunction?
      // Wait, let me check the original code for EdgeFunction.
      // It says: `${deployEnv()}_injectPhotoMetaTagsLambdaFunction_photo` as ID.
      // It does NOT specify functionName.
      // So CDK generates a function name.
      // If I want to manage the log group, I should probably specify the function name explicitly to be sure.
      // But if I specify functionName, I need to be careful about uniqueness.
      // Let's try to specify functionName for EdgeFunction to match what I expect for LogGroup.
      // Or, I can just pass the logGroup and let CDK/Lambda use it.
      // If I pass logGroup to EdgeFunction, does it enforce the name?
      // The `logGroup` prop in FunctionOptions forces the function to use that LogGroup.
      // So I can name the LogGroup whatever I want, and the Lambda will write to it (in the home region).
      // So I don't need to guess the name, I just need to give it a name.
      // But for Edge functions, the logs in OTHER regions are created automatically with name /aws/lambda/us-east-1.<FunctionName>.
      // So if I want consistency, I should probably name my home region log group similarly?
      // Or just let it be.
      // I'll just give it a name that makes sense.
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY
    })

    // Both injector edge functions are built from this one folder, so the bucket constant is
    // written once for both. It has to be a file rather than an environment variable: Lambda@Edge
    // rejects env vars outright (LambdaEdgeEnvironmentVariablesNotAllowed), and the documented
    // removeInEdge escape hatch only removes the variable at the edge - which is exactly where the
    // injector needs it. Without any value at all the reader falls back to a hardcoded production
    // name, so a dev or staging distribution would read prod sidecars while looking healthy.
    writeEdgeBucketConfig(
      path.join(__dirname, '../../lambda-fns/lambdas/injectMetaTagsLambdaFunction'),
      config.S3_BUCKET
    )

    injectMetaTagsLambdaFunctionPhoto =
      // new lambda.Function( // trying to define it as an Lambda@Edge function
      new cloudfront.experimental.EdgeFunction(
        scope,
        `${deployEnv()}_injectPhotoMetaTagsLambdaFunction_photo`,
        {
          runtime: lambda.Runtime.NODEJS_22_X,
          code: lambda.Code.fromAsset(
            path.join(
              __dirname,
              '../../lambda-fns/lambdas/injectMetaTagsLambdaFunction'
            )
          ),
          // code: lambda.Code.fromAsset('lambda-fns/lambdas.zip'),
          handler: 'photo.handler',
          memorySize: 128,
          timeout: cdk.Duration.seconds(5),
          // insightsVersion,
          logGroup: injectMetaTagsLambdaFunctionPhotoLogGroup
          // No env block here on purpose - see writeEdgeBucketConfig above: Lambda@Edge refuses
          // environment variables, so the bucket reaches this function through its code asset.
        }
      )

    const injectMetaTagsLambdaFunctionVideoLogGroup = new logs.LogGroup(scope, `${deployEnv()}_injectPhotoMetaTagsLambdaFunction_video-LogGroup`, {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY
    })

    injectMetaTagsLambdaFunctionVideo =
      // new lambda.Function( // trying to define it as an Lambda@Edge function
      new cloudfront.experimental.EdgeFunction(
        scope,
        `${deployEnv()}_injectPhotoMetaTagsLambdaFunction_video`,
        {
          runtime: lambda.Runtime.NODEJS_22_X,
          code: lambda.Code.fromAsset(
            path.join(
              __dirname,
              '../../lambda-fns/lambdas/injectMetaTagsLambdaFunction'
            )
          ),
          // code: lambda.Code.fromAsset('lambda-fns/lambdas.zip'),
          handler: 'video.handler',
          memorySize: 128,
          timeout: cdk.Duration.seconds(5),
          // insightsVersion,
          logGroup: injectMetaTagsLambdaFunctionVideoLogGroup
          // No env block here either - same reason as the photo injector.
        }
      )

    const redirectLambdaEdgeFunctionLogGroup = new logs.LogGroup(scope, `${deployEnv()}_redirectLambdaEdgeFunction-LogGroup`, {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY
    })

    redirectLambdaEdgeFunction =
      // new lambda.Function( // trying to define it as an Lambda@Edge function
      new cloudfront.experimental.EdgeFunction(
        scope,
        `${deployEnv()}_redirectLambdaEdgeFunction`,
        {
          runtime: lambda.Runtime.NODEJS_22_X,
          code: lambda.Code.fromAsset(
            path.join(
              __dirname,
              '../../lambda-fns/lambdas/redirectLambdaEdgeFunction'
            )
          ),
          // code: lambda.Code.fromAsset('lambda-fns/lambdas.zip'),
          handler: 'index.handler',
          memorySize: 128,
          timeout: cdk.Duration.seconds(5),
          // insightsVersion,
          logGroup: redirectLambdaEdgeFunctionLogGroup
          // environment: {
          //   ...config,
          // },
        }
      )

    // Head tags for the non-media routes (/, /about, /contact, /terms, /search). They used
    // to be served raw from S3 with no canonical and the homepage <title> on every route,
    // so four URLs looked like copies of wisaw.com/. Same code bundle as the photo/video
    // injector; only the handler entry point differs.
    const injectStaticMetaTagsLambdaFunctionLogGroup = new logs.LogGroup(scope, `${deployEnv()}_injectStaticMetaTagsLambdaFunction-LogGroup`, {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY
    })

    injectStaticMetaTagsLambdaFunction =
      new cloudfront.experimental.EdgeFunction(
        scope,
        `${deployEnv()}_injectStaticMetaTagsLambdaFunction`,
        {
          runtime: lambda.Runtime.NODEJS_22_X,
          code: lambda.Code.fromAsset(
            path.join(
              __dirname,
              '../../lambda-fns/lambdas/injectMetaTagsLambdaFunction'
            )
          ),
          handler: 'static.handler',
          memorySize: 128,
          timeout: cdk.Duration.seconds(5),
          logGroup: injectStaticMetaTagsLambdaFunctionLogGroup
        }
      )
  }

  processUploadedImageLambdaFunction.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      // permission policy to allow label detection from rekognition across all resources
      actions: [
        'rekognition:DetectLabels',
        'rekognition:DetectModerationLabels',
        'rekognition:DetectText'
      ],
      resources: ['*']
    })
  )

  return {
    wisawFn,
    processUploadedImageLambdaFunction,
    processDeletedImageLambdaFunction,
    cleanupAbuseReportsLambdaFunction,
    generateSiteMapLambdaFunction,
    injectMetaTagsLambdaFunctionPhoto,
    injectMetaTagsLambdaFunctionVideo,
    redirectLambdaEdgeFunction,
    injectStaticMetaTagsLambdaFunction
  }
}
