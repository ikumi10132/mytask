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
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { securityHeadersPolicy } from './csp.js';

// API Gateway のアクセスログの形 (1 リクエスト 1 行の JSON)。wakalabo-apps の ACCESS_LOG_FORMAT と同じにする。
// URL のパスやクエリ (トークンや ID が入る) と本文は残さず、ルートの名前 (routeKey) だけを残す
const ACCESS_LOG_FORMAT = JSON.stringify({
  t: '$context.requestTimeEpoch',
  id: '$context.requestId',
  route: '$context.routeKey',
  status: '$context.status',
  latency: '$context.responseLatency',
  ilatency: '$context.integrationLatency',
  sub: '$context.authorizer.claims.sub',
  ip: '$context.identity.sourceIp',
  ua: '$context.identity.userAgent',
  err: '$context.error.message',
  ierr: '$context.integrationErrorMessage',
})
  .replace('"$context.status"', '$context.status')
  .replace('"$context.responseLatency"', '$context.responseLatency');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LOCAL_DEV_URL = 'http://localhost:5173';
/**
 * ローカル開発 (npm run dev) の画面からの呼び出し。本番では許可せず、
 * `npx cdk deploy -c localDev=true` でデプロイしたときだけ許可する
 */
const devOrigins = (scope: Construct): string[] =>
  [true, 'true'].includes(scope.node.tryGetContext('localDev')) ? [LOCAL_DEV_URL] : [];

export interface MyTaskStackProps extends cdk.StackProps {
  /**
   * 独自ドメイン (例 mytask.wakalabo.net)。certificateArn とセットで指定する。
   * 証明書は CloudFront の決まりで us-east-1 に置く必要があり、CloudShell で AWS CLI から作成する (README 参照)
   */
  domainName?: string;
  certificateArn?: string;
  /** 家計簿 (kakeibo) のテーブルに支出を書くか */
  kakeibo: boolean;
  /** この API を画面から呼ぶほかのアプリの URL (おうちダッシュボードなど)。CORS で許可する */
  extraOrigins: string[];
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
      // AI の依頼 (PK = AIJOB) と 1 日の回数 (PK = AIUSE) は、期限が来たら自動で消える (タスクのデータには付けない)
      timeToLiveAttribute: 'ttl',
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

    // 応答ヘッダー: CSP (動かしてよいスクリプト・通信してよい相手) と安全のためのヘッダー (infra/lib/csp.ts)

    const securityHeaders = securityHeadersPolicy(this, 'SecurityHeaders', { distDir: path.join(root, 'web/dist'), region: this.region });

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: securityHeaders,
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
    const fn = new nodejs.NodejsFunction(this, 'ApiFunction', {
      entry: path.join(root, 'api/src/handler.ts'),
      projectRoot: root,
      depsLockFilePath: path.join(root, 'package-lock.json'),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(15),
      environment: {
        TABLE_NAME: table.tableName,
        USER_POOL_ID: wssoPoolId,
        KAKEIBO_TABLE: kakeibo?.name ?? '',
        NODE_OPTIONS: '--enable-source-maps',
      },
      bundling: { minify: true, sourceMap: true, externalModules: [] },
      logGroup: new logs.LogGroup(this, 'ApiLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY }),
    });
    table.grantReadWriteData(fn);
    // ショートカットのトークンの持ち主が、今もこのアプリを使えるかを確かめる (停止・削除・権限なしなら拒否)
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:ListUsers', 'cognito-idp:AdminListGroupsForUser'],
        resources: [`arn:aws:cognito-idp:${this.region}:${this.account}:userpool/${wssoPoolId}`],
      }),
    );
    if (kakeibo) {
      // 家計簿: カテゴリーを読み、MyTask! から記録した明細を作る・取り消す (それ以外の操作はしない)
      fn.addToRolePolicy(
        new iam.PolicyStatement({ actions: ['dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:DeleteItem'], resources: [kakeibo.arn] }),
      );
    }

    // ---------- AI のふりかえり (Amazon Bedrock の Claude) ----------
    // AI の答えは 30 秒を超えることがあり、API Gateway (30 秒で切れる) では待てない。
    // API は依頼を保存してワーカーを非同期で起動し、画面が数秒ごとに結果を取りに来る
    const aiWorker = new nodejs.NodejsFunction(this, 'AiWorker', {
      entry: path.join(root, 'api/src/ai-worker.ts'),
      projectRoot: root,
      depsLockFilePath: path.join(root, 'package-lock.json'),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(90),
      environment: {
        TABLE_NAME: table.tableName,
        // 推論の振り分け: global (世界中で動かす。割増なし) か au (オーストラリア内だけ。約 1 割高)。-c aiRouting=au で変えられる
        AI_ROUTING: this.node.tryGetContext('aiRouting') === 'au' ? 'au' : 'global',
        // -c aiModel=<モデル ID> を付けると、そのモデル ID だけを使う
        ...(this.node.tryGetContext('aiModel') ? { AI_MODEL: String(this.node.tryGetContext('aiModel')) } : {}),
        NODE_OPTIONS: '--enable-source-maps',
      },
      // 失敗しても自動でやり直さない (同じ依頼で 2 回お金がかからないように)
      retryAttempts: 0,
      bundling: { minify: true, sourceMap: true, externalModules: [] },
      logGroup: new logs.LogGroup(this, 'AiWorkerLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY }),
    });
    table.grantReadWriteData(aiWorker);
    // Bedrock (bedrock-runtime) で Claude を呼ぶ権限。振り分け (global. / au.) の推論プロファイルと、その先のモデルが対象。
    // global. の呼び出し先はリージョンが決まらないので、aws:RequestedRegion の条件は付けない
    aiWorker.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/*.anthropic.claude-*`,
          'arn:aws:bedrock:*::foundation-model/anthropic.claude-*',
        ],
      }),
    );
    aiWorker.grantInvoke(fn);
    fn.addEnvironment('AI_WORKER', aiWorker.functionName);

    // 通知は AWS からは送らない (朝 9 時のまとめは iPhone のオートメーションが /shortcut/today を読んで出す)

    const authorizer = new HttpJwtAuthorizer('WssoAuthorizer', `https://cognito-idp.${this.region}.amazonaws.com/${wssoPoolId}`, {
      jwtAudience: [wssoClientId],
    });
    const api = new apigw.HttpApi(this, 'HttpApi', {
      defaultAuthorizer: authorizer,
      corsPreflight: {
        allowOrigins: [...siteUrls, ...props.extraOrigins, ...devOrigins(this)],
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
      ['/today', [GET]],
      ['/auto/battery', [POST]],
      ['/logs', [GET]],
      ['/logs/{id}', [DELETE]],
      ['/kakeibo/categories', [GET]],
      ['/tokens', [GET, POST]],
      ['/tokens/{id}', [DELETE]],
      ['/ai/reflect', [POST]],
      ['/ai/jobs/{id}', [GET]],
    ];
    for (const [p, methods] of routes) api.addRoutes({ path: p, methods, integration });

    // iPhone のショートカットとウィジェット用: W-SSO ではなく、画面で発行したトークンを Lambda で確認する
    const none = new apigw.HttpNoneAuthorizer();
    api.addRoutes({ path: '/shortcut/widget', methods: [GET], integration, authorizer: none });
    api.addRoutes({ path: '/shortcut/today', methods: [GET], integration, authorizer: none });
    api.addRoutes({ path: '/shortcut/tasks', methods: [POST], integration, authorizer: none });
    api.addRoutes({ path: '/shortcut/done', methods: [POST], integration, authorizer: none });

    const stage = api.defaultStage?.node.defaultChild as apigw.CfnStage;
    stage.defaultRouteSettings = { throttlingBurstLimit: 20, throttlingRateLimit: 10 };
    // 操作のログ (誰が・どの操作を・結果・応答時間)。apps.wakalabo.net の「ログ」で見る (90 日で消える)
    const accessLogs = new logs.LogGroup(this, 'AccessLogs', {
      logGroupName: '/wakalabo/access/mytask',
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    stage.accessLogSettings = { destinationArn: accessLogs.logGroupArn, format: ACCESS_LOG_FORMAT };

    // ---------- 画面のデプロイ ----------
    new s3deploy.BucketDeployment(this, 'DeployWeb', {
      sources: [
        s3deploy.Source.asset(path.join(root, 'web/dist')),
        s3deploy.Source.jsonData('config.json', {
          // 画面のログ (開いた画面・画面のエラー) の送り先。wakalabo-apps が SSM に置く
          logUrl: ssm.StringParameter.valueForStringParameter(this, '/wakalabo/log/events-url'), apiUrl: api.apiEndpoint, ssoUrl, wssoClientId, region: this.region, kakeibo: !!kakeibo }),
      ],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
    });

    new cdk.CfnOutput(this, 'SiteUrl', { value: siteUrl });
    new cdk.CfnOutput(this, 'CloudFrontDomain', { value: distribution.distributionDomainName });
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });

    // おうちダッシュボード (smart-home-dashboard) が、画面からこの API を呼ぶために読む (ログイン中の W-SSO のトークンで呼ぶ)
    new ssm.StringParameter(this, 'ApiUrlParam', { parameterName: '/wakalabo/mytask/api-url', stringValue: api.apiEndpoint });
    new ssm.StringParameter(this, 'SiteUrlParam', { parameterName: '/wakalabo/mytask/site-url', stringValue: siteUrl });
  }
}
