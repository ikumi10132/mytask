import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LOCAL_DEV_URL = 'http://localhost:5173';

export interface MyTaskStackProps extends cdk.StackProps {
  /**
   * 独自ドメイン (例 mytask.wakalabo.net)。certificateArn とセットで指定する。
   * 証明書は CloudFront の決まりで us-east-1 に置く必要があり、CloudShell で AWS CLI から作成する (README 参照)
   */
  domainName?: string;
  certificateArn?: string;
  /** 家計簿 (kakeibo) のテーブルに支出を書くか */
  kakeibo: boolean;
}

export class MyTaskStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MyTaskStackProps) {
    super(scope, id, props);

    // ---------- データ (DynamoDB) ----------
    // オンデマンド課金: 2 人分のタスクなら月 1 円にも満たない
    const table = new dynamodb.TableV2(this, 'Table', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN, // スタックを消してもデータは残す
    });

    // ---------- 画面 (S3 + CloudFront) ----------
    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    if (!!props.domainName !== !!props.certificateArn) {
      throw new Error('MYTASK_DOMAIN と MYTASK_CERT_ARN は両方指定してください');
    }
    if (props.certificateArn && !props.certificateArn.startsWith('arn:aws:acm:us-east-1:')) {
      throw new Error('CloudFront で使う証明書は us-east-1 で作成したものを指定してください');
    }
    const customDomain =
      props.domainName && props.certificateArn ? { name: props.domainName, certificateArn: props.certificateArn } : undefined;

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
      },
      defaultRootObject: 'index.html',
      errorResponses: [403, 404].map((httpStatus) => ({ httpStatus, responseHttpStatus: 200, responsePagePath: '/index.html' })),
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200, // 日本を含む
      ...(customDomain && {
        domainNames: [customDomain.name],
        certificate: acm.Certificate.fromCertificateArn(this, 'Certificate', customDomain.certificateArn),
      }),
    });
    const cloudfrontUrl = `https://${distribution.distributionDomainName}`;
    const siteUrls = customDomain ? [`https://${customDomain.name}`, cloudfrontUrl] : [cloudfrontUrl];
    const siteUrl = siteUrls[0]!;

    // ---------- ログイン: W-SSO (wakalabo-apps が SSM に置いた値を読む) ----------
    const wssoPoolId = ssm.StringParameter.valueForStringParameter(this, '/wakalabo/auth/user-pool-id');
    const wssoClientId = ssm.StringParameter.valueForStringParameter(this, '/wakalabo/auth/wsso-client-id');
    const ssoUrl = ssm.StringParameter.valueForStringParameter(this, '/wakalabo/auth/sso-url');

    // ---------- 家計簿 (kakeibo が SSM に置いたテーブル名を読む) ----------
    const kakeibo = props.kakeibo
      ? {
          name: ssm.StringParameter.valueForStringParameter(this, '/wakalabo/kakeibo/table-name'),
          arn: ssm.StringParameter.valueForStringParameter(this, '/wakalabo/kakeibo/table-arn'),
        }
      : undefined;

    // ---------- API (API Gateway + Lambda) ----------
    const common: nodejs.NodejsFunctionProps = {
      entry: path.join(root, 'api/src/handler.ts'),
      projectRoot: root,
      depsLockFilePath: path.join(root, 'package-lock.json'),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(15),
      environment: {
        TABLE_NAME: table.tableName,
        KAKEIBO_TABLE: kakeibo?.name ?? '',
        SITE_URL: siteUrl,
        NODE_OPTIONS: '--enable-source-maps',
      },
      bundling: { minify: true, sourceMap: true, externalModules: [] },
    };
    const fn = new nodejs.NodejsFunction(this, 'ApiFunction', {
      ...common,
      handler: 'handler',
      logGroup: new logs.LogGroup(this, 'ApiLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY }),
    });
    table.grantReadWriteData(fn);
    if (kakeibo) {
      // 家計簿: カテゴリーを読み、MyTask! から記録した明細を作る・取り消す (それ以外の操作はしない)
      fn.addToRolePolicy(
        new iam.PolicyStatement({ actions: ['dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:DeleteItem'], resources: [kakeibo.arn] }),
      );
    }

    // リマインドと朝のまとめ: 5 分ごとに動かす (月 8,640 回。Lambda の無料枠 100 万回に十分収まる)
    const tickFn = new nodejs.NodejsFunction(this, 'TickFunction', {
      ...common,
      handler: 'tick',
      timeout: cdk.Duration.seconds(60),
      logGroup: new logs.LogGroup(this, 'TickLogs', { retention: logs.RetentionDays.TWO_WEEKS, removalPolicy: cdk.RemovalPolicy.DESTROY }),
    });
    table.grantReadWriteData(tickFn);
    new events.Rule(this, 'TickSchedule', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new targets.LambdaFunction(tickFn, { retryAttempts: 0 })],
    });

    const authorizer = new HttpJwtAuthorizer('WssoAuthorizer', `https://cognito-idp.${this.region}.amazonaws.com/${wssoPoolId}`, {
      jwtAudience: [wssoClientId],
    });
    const api = new apigw.HttpApi(this, 'HttpApi', {
      defaultAuthorizer: authorizer,
      corsPreflight: {
        allowOrigins: [...siteUrls, LOCAL_DEV_URL],
        allowMethods: [apigw.CorsHttpMethod.GET, apigw.CorsHttpMethod.POST, apigw.CorsHttpMethod.PUT, apigw.CorsHttpMethod.DELETE],
        allowHeaders: ['authorization', 'content-type'],
        maxAge: cdk.Duration.hours(1),
      },
    });
    const integration = new HttpLambdaIntegration('ApiIntegration', fn);
    const { GET, POST, PUT, DELETE } = apigw.HttpMethod;
    const routes: [string, apigw.HttpMethod[]][] = [
      ['/tasks', [GET, POST]],
      ['/tasks/{id}', [PUT, DELETE]],
      ['/tasks/{id}/complete', [POST]],
      ['/tasks/{id}/keep', [POST]],
      ['/pick', [GET]],
      ['/logs', [GET]],
      ['/logs/{id}', [DELETE]],
      ['/summary', [GET]],
      ['/kakeibo/categories', [GET]],
      ['/tokens', [GET, POST]],
      ['/tokens/{id}', [DELETE]],
      ['/push', [GET]],
      ['/push/subscriptions', [POST]],
      ['/push/unsubscribe', [POST]],
      ['/push/settings', [PUT]],
      ['/push/test', [POST]],
    ];
    for (const [p, methods] of routes) api.addRoutes({ path: p, methods, integration });

    // iPhone のショートカットとウィジェット用: W-SSO ではなく、画面で発行したトークンを Lambda で確認する
    const none = new apigw.HttpNoneAuthorizer();
    api.addRoutes({ path: '/shortcut/widget', methods: [GET], integration, authorizer: none });
    api.addRoutes({ path: '/shortcut/tasks', methods: [POST], integration, authorizer: none });
    api.addRoutes({ path: '/shortcut/done', methods: [POST], integration, authorizer: none });

    const stage = api.defaultStage?.node.defaultChild as apigw.CfnStage;
    stage.defaultRouteSettings = { throttlingBurstLimit: 20, throttlingRateLimit: 10 };

    // ---------- 画面のデプロイ ----------
    new s3deploy.BucketDeployment(this, 'DeployWeb', {
      sources: [
        s3deploy.Source.asset(path.join(root, 'web/dist')),
        s3deploy.Source.jsonData('config.json', { apiUrl: api.apiEndpoint, ssoUrl, wssoClientId, region: this.region, kakeibo: !!kakeibo }),
      ],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
    });

    new cdk.CfnOutput(this, 'SiteUrl', { value: siteUrl });
    new cdk.CfnOutput(this, 'CloudFrontDomain', { value: distribution.distributionDomainName });
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });

    // ほかのアプリ (smart-home-dashboard など) が MyTask! のタスクを読むため
    new ssm.StringParameter(this, 'TableNameParam', { parameterName: '/wakalabo/mytask/table-name', stringValue: table.tableName });
    new ssm.StringParameter(this, 'TableArnParam', { parameterName: '/wakalabo/mytask/table-arn', stringValue: table.tableArn });
  }
}
