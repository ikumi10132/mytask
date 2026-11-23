import * as cdk from 'aws-cdk-lib';
import { MyTaskStack } from '../lib/mytask-stack.js';

const app = new cdk.App();

// 画面・API・データ。CloudShell からデプロイする (README 参照)
const stack = new MyTaskStack(app, 'MyTask', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    // kakeibo・smart-home-dashboard と同じリージョン
    region: process.env.CDK_DEFAULT_REGION ?? 'ap-southeast-2',
  },
  // 独自ドメインとその証明書 (us-east-1 の ACM)。cdk.json の context に書く。
  // 環境変数 MYTASK_DOMAIN / MYTASK_CERT_ARN でも上書きできる
  domainName: process.env.MYTASK_DOMAIN || app.node.tryGetContext('domainName') || undefined,
  certificateArn: process.env.MYTASK_CERT_ARN || app.node.tryGetContext('certificateArn') || undefined,
  // 家計簿と連携するか (kakeibo を先にデプロイしておく必要がある)。cdk.json の context で false にすると連携しない
  kakeibo: app.node.tryGetContext('kakeibo') !== false && app.node.tryGetContext('kakeibo') !== 'false',
  // この API を画面から呼ぶほかのアプリ (cdk.json の context)
  extraOrigins: (app.node.tryGetContext('extraOrigins') as string[] | undefined) ?? [],
});

// アプリごとの利用料を出すための目印。ダッシュボード (apps.wakalabo.net) が Cost Explorer でこのタグごとに集計する
cdk.Tags.of(stack).add('app', 'mytask');
