# MyTask!

2 人で使う、自分たち専用のタスク管理アプリです。ふつうのタスク管理とリマインドに加えて、次の機能があります。

| 機能 | 内容 |
|---|---|
| **前回から何日** | 「エアコンのフィルター掃除は 30 日ごと」のような家事を、決まった日ではなく「前回からの日数」で管理。目安に近づくと黄色、過ぎると赤 |
| **ホーム画面のウィジェット** | 「前回から何日」を iPhone のホーム画面・ロック画面に表示 (無料アプリ Scriptable) |
| **家計簿 (MyKakeibo!) と連携** | 「洗剤を買う」などを完了するときに金額を入れると、家計簿に支出として記録。日記から取り消すと家計簿の明細も消える |
| **今の元気度で選ぶ** | 「へとへと・15 分」のように選ぶと、合うタスクだけを出す |
| **放置タスクの確認** | 14 日間そのままのタスクに「まだやる / いつか / やめる」を聞く |
| **やったこと日記** | 完了の記録を日ごとに表示・取り消し。**AI でふりかえり**: 集計値だけ (タスク名・メモなし) を Amazon Bedrock の Claude Sonnet 5.5 に送ってアドバイスをもらう (1 人 1 日 10 回まで)。コピーして自分で Claude に貼ることもできる |
| **Siri・ショートカット** | 「MyTask に追加」「排水口掃除やった」を声で |
| **朝 9 時のお知らせ** | 期限・「知らせる日」・目安を過ぎた家事・放置タスクを、iPhone のオートメーションが通知 (AWS からは送らない) |
| **おうちダッシュボード連携** | ダッシュボードに今日のタスクを表示。電池が 20% 以下の機器があると「〇〇の電池交換」タスクを自動で作る |

```
[iPhone/PC] ─▶ CloudFront + S3 (React の画面)
     │
     ├─▶ API Gateway (W-SSO でログイン必須) ─▶ Lambda ─┬─▶ DynamoDB (MyTask!)
     │                                                └─▶ DynamoDB (家計簿のテーブル: 支出の明細を作る)
     └─▶ API Gateway /shortcut/* (トークン) ─▶ 同じ Lambda   ← ウィジェット・ショートカット・朝 9 時のオートメーション
[おうちダッシュボードの画面] ─▶ API Gateway /today・/auto/battery (同じ W-SSO のログイン)
```

AWS 側はなるべく小さくしています。Lambda は 1 つだけで、定期的に動く処理 (スケジューラー)・通知の仕組みは置いていません。
集計や「今の元気度」の絞り込みは画面 (ブラウザ) の中で計算します。

| ディレクトリ | 内容 |
|---|---|
| `api/` | Lambda (TypeScript)。`logic.ts` は日数の計算など DynamoDB に依存しない処理 |
| `web/` | 画面 (React + Vite)。`widget-script.ts` が Scriptable 用のスクリプトを作る |
| `infra/` | AWS CDK。S3 / CloudFront / API Gateway / Lambda / DynamoDB |

## はじめて使うまで (1 回だけ)

W-SSO (共通ログイン) は、登録した URL にしかログイン後に戻りません。wakalabo-apps には `https://mytask.wakalabo.net` で登録済みなので、
MyTask! は独自ドメイン `mytask.wakalabo.net` で開くようにします (kakeibo・waripo と同じ)。

### 1. 証明書を作る (CloudShell)

CloudFront で使う証明書は、AWS の決まりで **us-east-1** に作ります。

1. 証明書を申請し、確認用の CNAME を表示する
   ```bash
   ARN=$(aws acm request-certificate --region us-east-1 --domain-name mytask.wakalabo.net --validation-method DNS --query CertificateArn --output text) && echo "ARN=$ARN" && sleep 10 && aws acm describe-certificate --region us-east-1 --certificate-arn "$ARN" --query 'Certificate.DomainValidationOptions[0].ResourceRecord' --output table
   ```
2. 表示された CNAME (Name / Value) をお名前.com に登録し、状態が `ISSUED` になるまで待つ (数分〜30 分ほど)
   ```bash
   aws acm list-certificates --region us-east-1 --query 'CertificateSummaryList[].[DomainName,Status,CertificateArn]' --output table
   ```
3. `infra/cdk.json` の context に `"domainName": "mytask.wakalabo.net"` と `"certificateArn": "<表示された ARN>"` を書いて push する
   (ARN は秘密情報ではありません。Claude に ARN を伝えれば書き込みます)

### 2. MyTask! をデプロイする (CloudShell)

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

- 最後に `MyTask.CloudFrontDomain` が表示されます。お名前.com で `mytask` の CNAME をこの値に向けてください
- コードを更新したときも、同じコマンドを貼り付けるだけです

### 3. wakalabo-apps をデプロイする

wakalabo-apps の `shared/apps.ts` には MyTask! を登録済みです。wakalabo-apps をデプロイすると、
グループ `app-mytask` が作られ、W-SSO のログイン画面から MyTask! に戻れるようになります (wakalabo-apps の README のコマンド)。

### 4. 使う人をグループに入れる

ダッシュボード (apps.wakalabo.net) の「ユーザー管理」で、使う 2 人を `app-mytask` に入れます (admin は最初から使えます)。

### 5. iPhone の準備

- Safari で MyTask! を開き、共有メニュー →「ホーム画面に追加」
- 設定画面でトークンを発行し、手順どおりに
  - **朝 9 時のお知らせ**: ショートカット App の「オートメーション」で、毎日 9:00 に `/shortcut/today` を読んで `message` を通知に出す
  - **ウィジェット**: スクリプトをコピーして Scriptable に貼る

### 6. おうちダッシュボードをデプロイし直す

おうちダッシュボードは、MyTask! が SSM に置いた URL (`/wakalabo/mytask/api-url`・`site-url`) をデプロイのときに読みます。
MyTask! を初めてデプロイしたあとに、おうちダッシュボードも 1 回デプロイし直してください (smart-home-dashboard の README のコマンド)。
ダッシュボードの画面はブラウザから MyTask! の API を直接呼ぶので、おうちダッシュボードの AWS 側には何も増えません。
MyTask! の API は、cdk.json の `extraOrigins` に書いたおうちダッシュボードの URL からの呼び出しを許可しています (URL が変わったらここも変える)。

### AI を使う前に (初回だけ)

1. AWS マネジメントコンソールで **Amazon Bedrock** を開く (リージョンはプロジェクトで決まっているので選ばなくてよい。AWS Settings > View all projects > Overview > Additional Info > Region で確かめられる)
2. 左のメニューの「モデル」で **Claude Sonnet 5.5** と **Claude Sonnet 5** (断られたときの予備) を開き、利用の申請やフォームが出たら済ませる。「ワークベンチ」で返事が来れば使える (eventor・家計簿・MyTask! で共通なので、どれかで済ませていれば不要)
   Sydney (ap-southeast-2) ではリージョン内だけでは動かせないため、アプリは「グローバル」の振り分け (割増なし) で呼ぶ。オーストラリア内だけで動かしたいときは、デプロイのコマンドの `cdk deploy` に `-c aiRouting=au` を付ける (約 1 割高)
3. 使えないときは、プランで Bedrock が使えるか確かめる (`aws freetier get-account-plan-state`)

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

localhost:5173 からの API の呼び出しは本番では許可していません。開発するときだけ `cdk deploy` に `-c localDev=true` を付けてデプロイしてください (終わったら付けずにデプロイし直す)。

## データとバックアップ

- DynamoDB のテーブルは削除保護あり。スタックを消してもテーブルは残ります
- ポイントインタイムリカバリ (過去 35 日の任意の時点に戻せる) を有効にしています
- おうちダッシュボードが使うので、API と画面の URL を SSM (`/wakalabo/mytask/api-url`・`site-url`) に置いています

## 費用の目安

2 人で使うなら、ほぼ無料枠に収まります。

- Lambda: 画面・ウィジェット・オートメーションから呼ばれたときだけ動く (無料枠は月 100 万回)
- DynamoDB: オンデマンド。データは数 MB
- CloudFront / API Gateway: 個人利用の量ならほぼ 0 円
- CloudWatch Logs は 1 か月で自動削除
- AI のふりかえり: 使ったときだけ。1 回 1〜3 円ほど (Claude Sonnet 5.5: 入力 100 万トークン 2 USD・出力 10 USD)。1 人 1 日 10 回まで。AWS Settings > Billing で支出の上限 (spend limit) を決めておくと安心
- 常時稼働のサーバー・定期実行・通知の仕組み・NAT・固定 IP は使っていません

このアプリの AWS リソースには `app=mytask` のタグを付けてあり、ダッシュボードでアプリ別の利用料として集計されます。
