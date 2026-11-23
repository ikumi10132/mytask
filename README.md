# MyTask!

2 人で使う、自分たち専用のタスク管理アプリです。ふつうのタスク管理とリマインドに加えて、次の機能があります。

| 機能 | 内容 |
|---|---|
| **前回から何日** | 「エアコンのフィルター掃除は 30 日ごと」のような家事を、決まった日ではなく「前回からの日数」で管理。目安に近づくと黄色、過ぎると赤 |
| **ホーム画面のウィジェット** | 「前回から何日」を iPhone のホーム画面・ロック画面に表示 (無料アプリ Scriptable) |
| **家計簿 (MyKakeibo!) と連携** | 「洗剤を買う」などを完了するときに金額を入れると、家計簿に支出として記録。日記から取り消すと家計簿の明細も消える |
| **今の元気度で選ぶ** | 「へとへと・15 分」のように選ぶと、合うタスクだけを出す |
| **放置タスクの確認** | 14 日間そのままのタスクに「まだやる / いつか / やめる」を聞く |
| **やったこと日記** | 完了の記録を日ごとに表示・取り消し。集計値だけ (タスク名なし) を書き出して Claude に貼れる |
| **Siri・ショートカット** | 「MyTask に追加」「排水口掃除やった」を声で |
| **通知** | リマインドの時刻と、毎朝 8 時のまとめ (Web プッシュ) |

```
[iPhone/PC] ─▶ CloudFront + S3 (React の画面)
     │
     ├─▶ API Gateway (W-SSO でログイン必須) ─▶ Lambda ─┬─▶ DynamoDB (MyTask!)
     │                                                └─▶ DynamoDB (家計簿のテーブル: 支出の明細を作る)
     └─▶ API Gateway /shortcut/* (トークン) ─▶ 同じ Lambda   ← ウィジェット・ショートカット
EventBridge (5 分ごと) ─▶ Lambda (tick) ─▶ Web プッシュ (リマインド・朝のまとめ)
```

| ディレクトリ | 内容 |
|---|---|
| `api/` | Lambda (TypeScript)。`logic.ts` は日数の計算など DynamoDB に依存しない処理 |
| `web/` | 画面 (React + Vite)。`widget-script.ts` が Scriptable 用のスクリプトを作る |
| `infra/` | AWS CDK。S3 / CloudFront / API Gateway / Lambda / DynamoDB / EventBridge |

## はじめて使うまで (1 回だけ)

順番に意味があります: MyTask! の URL が決まってから、W-SSO (wakalabo-apps) にその URL を登録します。

### 1. MyTask! をデプロイする (CloudShell)

このアカウント (新しい AWS エクスペリエンス) は、AWS が管理する制限 (SCP) で GitHub との OIDC 連携が禁止されているため、
GitHub Actions からはデプロイできません。AWS コンソールの **CloudShell** からデプロイします。
CDK の bootstrap は smart-home-dashboard で済んでいるので不要です。
家計簿と連携するので、**kakeibo を先にデプロイ**しておいてください (`/wakalabo/kakeibo/table-name` を読みます)。

1. AWS コンソール右上の `>_` アイコンで CloudShell を開く (リージョンは ap-southeast-2)
2. 次をまとめて貼り付けて Enter

```bash
curl -so- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash >/dev/null && source ~/.nvm/nvm.sh && nvm install 22 >/dev/null \
  && cd /tmp && rm -rf mytask && git clone --depth 1 https://github.com/ikumi10132/mytask.git && cd mytask \
  && npm ci && npm run build && cd infra && npx cdk deploy MyTask --require-approval never
```

- 最後に `MyTask.SiteUrl` (画面の URL) が表示されます。メモしておいてください
- コードを更新したときも、同じコマンドを貼り付けるだけです

### 2. W-SSO に MyTask! を登録する (wakalabo-apps)

wakalabo-apps の `shared/apps.ts` の `APPS` に次を足して、wakalabo-apps をデプロイします。
これで、W-SSO のログイン画面から MyTask! に戻れるようになり、グループ `app-mytask` が作られます。
`url` は手順 1 の `SiteUrl` (独自ドメインを設定したら、そちら) にします。

```ts
  {
    id: 'mytask',
    name: 'MyTask!',
    description: '前回から何日・家計簿連携つきのタスク管理',
    icon: '✅',
    url: 'https://xxxxxxxx.cloudfront.net',
    repo: 'ikumi10132/mytask',
    stack: 'MyTask',
  },
```

### 3. 使う人をグループに入れる

ダッシュボード (apps.wakalabo.net) の「ユーザー管理」で、使う 2 人を `app-mytask` に入れます (admin は最初から使えます)。

### 4. iPhone の準備

- Safari で MyTask! を開き、共有メニュー →「ホーム画面に追加」(通知はホーム画面から開いたときだけ受け取れます)
- 設定画面で「この端末で通知を受け取る」
- ウィジェットは設定画面の手順どおりに (トークンを発行 → スクリプトをコピー → Scriptable に貼る)

## 独自ドメイン (mytask.wakalabo.net、任意)

kakeibo と同じ方法です。証明書は CloudFront の決まりで **us-east-1** に作ります (CloudShell の AWS CLI で)。

1. 証明書を申請し、確認用の CNAME を表示する
   ```bash
   ARN=$(aws acm request-certificate --region us-east-1 --domain-name mytask.wakalabo.net --validation-method DNS --query CertificateArn --output text) && echo "ARN=$ARN" && sleep 10 && aws acm describe-certificate --region us-east-1 --certificate-arn "$ARN" --query 'Certificate.DomainValidationOptions[0].ResourceRecord' --output table
   ```
2. 表示された CNAME をお名前.com に登録し、状態が `ISSUED` になるまで待つ
   ```bash
   aws acm list-certificates --region us-east-1 --query 'CertificateSummaryList[].[DomainName,Status,CertificateArn]' --output table
   ```
3. `infra/cdk.json` の context に `domainName` と `certificateArn` を書いてデプロイ
4. お名前.com で `mytask` の CNAME を、出力された `MyTask.CloudFrontDomain` に向ける
5. wakalabo-apps の `shared/apps.ts` の `url` を独自ドメインに変えてデプロイ

## 家計簿との連携について

- タスクの編集画面で「完了したら家計簿に記録」をオンにし、カテゴリー・店名・いつもの金額を設定します
- 完了するときに金額を入れたときだけ記録します (空なら記録しません)。カテゴリーなしにすると、家計簿の「未確認」に入ります
- 家計簿では記録元が「MyTask!」と表示されます (kakeibo 側の対応が必要。kakeibo の `source: 'mytask'`)
- MyTask! の Lambda が家計簿のテーブルに許されているのは、カテゴリーの読み取りと、明細の作成・削除だけです
- 連携をやめるときは `infra/cdk.json` の `"kakeibo": false` にしてデプロイします

## ローカル開発

デプロイ後の出力値で `web/public/config.json` を作ります (`config.example.json` を参照)。

```bash
npm run dev   # http://localhost:5173
npm test      # API のテスト (DynamoDB はメモリ上の簡易版に差し替え)
```

## データとバックアップ

- DynamoDB のテーブルは削除保護あり。スタックを消してもテーブルは残ります
- ポイントインタイムリカバリ (過去 35 日の任意の時点に戻せる) を有効にしています
- ほかのアプリが読めるように、テーブル名を SSM (`/wakalabo/mytask/table-name`・`table-arn`) に置いています

## 費用の目安

2 人で使うなら、ほぼ無料枠に収まります。

- Lambda: 5 分ごとの確認で月 8,640 回 + 画面の操作 (無料枠は月 100 万回)
- DynamoDB: オンデマンド。データは数 MB
- CloudFront / API Gateway / EventBridge: 個人利用の量ならほぼ 0 円
- CloudWatch Logs は 2 週間〜1 か月で自動削除
- 常時稼働のサーバー・NAT・固定 IP は使っていません

このアプリの AWS リソースには `app=mytask` のタグを付けてあり、ダッシュボードでアプリ別の利用料として集計されます。
