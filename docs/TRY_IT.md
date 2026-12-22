# Try it locally / ローカルで試す

[English overview](../README.md) · [日本語の概要](../README.ja.md) · [機能と利用条件](FEATURES.md)

Use only fictional data, a dedicated local environment and a fresh browser profile. The steps below describe expected behavior from the source. An end-to-end run of this guide on a fresh installation is still pending.

専用のローカル環境と新しいブラウザプロファイルを使い、架空のデータだけで試します。以下は公開ソースから読み取れる操作と期待結果です。新規環境でのガイドの通し確認は未了です。

| Your starting point / 開始時の状態 | Steps / 進み方 |
| --- | --- |
| Empty database / 空のDB | **1 → 2 → 3**. Finish when your fictional site appears on the home page. / ホームに架空のサイト名が出たら完了です。 |
| Prepared local test environment / 準備済みのローカル試験環境 | **2 → 4 → 5**. Use the existing configuration and an assigned contributor or leader account. / 既存の設定と、記録者またはリーダーの試験アカウントを使います。 |

Use a recent Chromium browser in normal mode with all optional app features left at their defaults. The app does not install sample data. Keep all connections to the app and database local. Do not use a shared or live service.

最近のChromium系ブラウザを通常モードで使い、アプリの任意機能は既定のままにします。サンプルデータの自動登録はありません。アプリとDBの接続先は手元の試験環境に限定し、共用環境や稼働中のサービスは使いません。

## 1. Prepare / 準備

Use a fresh copy of the source in a dedicated, disposable environment with Docker running, Node.js 22 (22.13 or later in the 22.x line), pnpm 10.33.0 and a fresh browser profile. Make sure localStorage, IndexedDB, Web Locks and BroadcastChannel are available. Use only local services. Keep real accounts, records, credentials, images and locations out. Work from the folder containing `package.json`. Stop if a project, port or `.env.local` already belongs to another setup.

専用の使い捨て環境に新しいソース一式を置き、Dockerを起動します。Node.js 22系の22.13以降、pnpm 10.33.0、新しいブラウザプロファイルを使います。localStorage、IndexedDB、Web Locks、BroadcastChannelが利用できることを確認します。実アカウント、実データ、他環境の資格、画像、位置情報を持ち込まず、ローカルだけに接続します。以下は `package.json` がある場所で実行します。既存のプロジェクト、ポート、`.env.local` と競合したら、そこで止めてください。

```sh
pnpm install --frozen-lockfile
pnpm db:start
pnpm exec supabase status
```

The first start downloads images and applies migrations to the empty local database. Keep the output private. Copy [the example](../.env.example) to `.env.local` with your file manager. **Edit and save it before starting the app.**

初回起動時にイメージを取得し、空のローカルDBにマイグレーションが適用されます。出力は共有しないでください。[設定例](../.env.example)をファイル操作で `.env.local` にコピーし、**アプリ起動前に編集して保存** します。

| Setting / 設定 | Local value / ローカルで使う値 |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Local project API URL / 同じ環境のAPI URL。既定は `http://127.0.0.1:54321` |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Replace the sample with the **publishable** key from that stack / 同じ環境の公開用キーで見本を置換 |
| `MEDIA_MAX_BYTES`, `NEXT_PUBLIC_MEDIA_MAX_BYTES` | Leave both at `52428800` / 両方とも既定のまま |
| Optional test values and staged features / 試験用変数と段階導入機能 | Keep comments, blank values and `false` as supplied / コメント、空欄、無効設定を維持 |

Never put a secret or service-role key in browser settings. If the local API URL or publishable key is missing, stop. Do not substitute a hosted project.

秘密鍵やサービス用の特権キーをブラウザ用設定に入れないでください。ローカルのAPI URLと公開用キーが揃わなければ中止します。外部のプロジェクトには接続しません。

## 2. Sign in / ログイン

**Fresh setup only.** Open local Supabase Studio at `http://127.0.0.1:54323` with the default ports. In **Authentication → Users → Add user**, create a confirmed test account with a fictional address such as `observer@example.invalid` and a disposable password. The app has no sign-up screen.

**新規環境のみ**　既定ポートなら `http://127.0.0.1:54323` でローカルのStudioを開きます。**Authentication → Users → Add user** で、架空のメールアドレス（例として `observer@example.invalid`）と使い捨てパスワードを使い、確認済みの試験用アカウントを1つ作ります。アプリに新規登録画面はありません。

**Both routes.** Check that the local stack is running and the app settings match it. If the app is already running, use its local address. Otherwise, start it from the project directory.

**両方の環境で共通**　ローカルのDBなどが起動し、アプリの設定がその環境に対応していることを確認します。アプリが起動済みならそのローカルアドレスを使います。未起動ならプロジェクトのディレクトリで次を実行します。

```sh
pnpm dev --hostname 127.0.0.1
```

With the default app port, open `http://127.0.0.1:3000`. Enter the test email and password, then select **ログイン** (Sign in). Expect the home page with **サイト** (Sites). Keep this origin and one tab on one device throughout the exercise.

既定ポートなら `http://127.0.0.1:3000` で試験用のメールアドレスとパスワードを入力し、**ログイン** を押します。ホームに **サイト** が表示されるのが目印です。同じ接続先、同じ端末、同じタブで続けます。

With a prepared account, skip to step 4. / 準備済みのアカウントなら手順4へ進みます。

## 3. A fictional site / 架空のサイト

Select **サイトを管理・作成** (Manage or create sites). Enter **紙の森** in **サイト名** (Site name), leave the description blank and select **サイトを作成** (Create site). Look for **紙の森** on the site detail page. Return to **ホーム** and check the name under **サイト**.

**サイトを管理・作成** を開き、「サイト名」に「紙の森」と入力します。説明は空欄のまま **サイトを作成** を押します。詳細画面に「紙の森」と表示され、**ホーム** に戻って「サイト」欄にも名前があれば、この手順は完了です。

**Stop here on a new stack.** The heading **調査を開始** contains a notice about read-only legacy surveys. This form creates a legacy site. It does not set up a v2 site, active Program, leader role or session membership. Missing survey controls are expected for a new account. Leave the feature switches off.

**新規環境ではここまでです。** 「調査を開始」には旧調査の参照専用の案内が出ます。今作った旧方式のサイトからは、v2サイト、有効なProgram、リーダー権限、調査への参加資格は得られません。新規アカウントで調査の操作が見えなくても、機能設定は変更しません。

## 4. Choose an open survey / 受付中の調査を選ぶ

Use an empty local test session. If you already belong to one as a contributor, go straight to **Find your session**. A viewer can only read permitted information.

観察がまだないローカル試験用セッションを使います。すでに記録者として参加済みなら **調査を見つける** に進みます。閲覧者ができるのは許可された情報の参照までです。

### Start a session if needed / 必要な場合のみ調査を開始

Use this route only if you lead an active Program and also have access to the v2 site. The creator joins as a contributor. If a result is unclear, stop before trying to create another session.

有効なProgramのリーダーで、別途v2サイトの利用権限がある方の手順です。作成者は記録者になります。作成結果が分からなければ、もう一度作成せずに止めます。

| Step / 順番 | Japanese interface / 画面での操作 | What to check |
| --- | --- | --- |
| 1 | ホームで「公式セッションを管理」→「新しい公式セッションを開始」 | Open session management and start a new session. |
| 2 | 「Program を選択」「サイトを選択」で対象を選び、「このサイトの地点を確認」を押す | Choose the Program and site, then check the site's locations. |
| 3 | 「公式セッションの Program」を再確認し、「サイト全体（設定なし）」「今、公式セッションを開始する」を選ぶ | Recheck the Program. Use the whole site and start now. |
| 4 | タイムゾーンを確認し、「公式セッションを開始」を1回押す | Check the time zone and start once. |
| 5 | 「公式セッションを作成し、開始しました。」を確認し、「公式セッション管理」→「ホーム」で戻る | Wait for confirmation, then return home via session management. |

### Find your session / 調査を見つける

Under **進行中の調査** (Ongoing surveys), check the displayed place and start time. For example, look for **紙の池** (Paper Pond) if that is the displayed name. Choose **続ける →** (Continue) and look for the form headed **観察を追加** (Add observation). Confirm that the observation list is empty.

ホームの「進行中の調査」で、表示される場所の名前（例「紙の池」）と開始時刻を確かめます。「続ける →」で開き、「観察を追加」という見出しの入力欄があり、観察一覧が空であることを確認します。

Home shows at most five ongoing v2 sessions from your contributor memberships. A place name may be hidden. An open row can also lead to a viewer page. If you cannot distinguish the session, cannot load it or do not see the form, stop and check the intended session, access and connection. An empty list alone does not tell you why. Do not create a duplicate.

ホームには記録者として参加している進行中のv2調査が最大5件表示され、場所の名前が伏せられる場合もあります。「続ける →」から閲覧画面に進む場合もあります。同名で区別できない、読み込めない、フォームがない場合は、対象、権限、通信を確認してください。一覧が空というだけでは原因は分かりません。同じ調査を作り直さないでください。

## 5. Save two notes / 本文を2件残す

Stay online. In the **観察を追加** form, enter one row of the table at a time. Check **観察日時** (Observation date and time) each time and fill it in if blank. Leave the count empty and use no photos. Expand **詳細（任意）** (Optional details) to enter **メモ** (Notes). Leave the first name field empty. For the other fields, copy only the Japanese examples.

オンラインのまま、「観察を追加」の入力欄に次の表の内容を1件ずつ入れます。毎回「観察日時」を確かめ、空なら入力します。個体数は空欄、写真なしで、「詳細（任意）」を開いて「メモ」を記入します。1件目の名前には何も入力しません。ほかの欄には日本語の例だけを入力します。

| Order / 順番 | 名前（和名など、不明なら空欄可） / Name | メモ / Notes |
| --- | --- | --- |
| 1 | Leave blank / 空欄 | 白い花びらが五枚 / Five white petals |
| 2 | 紙のチョウ / Paper butterfly | 青い羽を広げた / It spread its blue wings |

After each entry, press **観察を保存** (Save observation) once. **端末に保存しました。** confirms a local save. Wait for the entry in the **観察** (Observations) list below the form. Check that the first note has cleared from the form before typing the second.

1件ごとに「観察を保存」を1回押します。「端末に保存しました。」はブラウザへの保存を知らせる表示です。下の「観察」一覧にその行が出るのを待ちます。2件目は、入力欄から1件目のメモが消えたことを確かめてから入力します。

**If an entry does not appear**, pause here. Check **端末内の未送信データ** (Unsent data) for **送信中** (Sending), **送信待ち** (Pending), **保留** (On hold) or **失敗** (Failed). Check the connection, destination and access. Keep the browser data. Avoid manual resends and duplicate entries.

**一覧に反映されなければ、ここで中断します。** 「端末内の未送信データ」に「送信中」「送信待ち」「保留」「失敗」がないかを見て、通信・送信先・権限を確認します。ブラウザのデータを残し、手動での再送や同じ観察の再入力は避けてください。

### Read both notes again / 2件を読み返す

Once both entries appear, reload online. Expect exactly two rows, **（名前未記入）** (Unnamed) and **紙のチョウ**. Use the names and times to open each in turn. On **観察内容を編集** (Edit observation), read **メモ** and compare it with the table. Select **調査に戻る** (Return to survey) each time. Leave all fields unchanged. If either note is missing or differs, stop and keep the browser data.

両方が表示されたらオンラインで再読み込みし、「（名前未記入）」と「紙のチョウ」の2件だけがあることを確認します。名前と時刻を手掛かりに1件ずつ開き、「観察内容を編集」で「メモ」を表と照合します。どの項目も変更・保存せず、その都度「調査に戻る」を押します。どちらかが見当たらない、または内容が違う場合は、ブラウザのデータを残して中断します。

## Other checks and shutdown / 別の確認と終了

Only stop services you started for this exercise. For a prepared environment managed by someone else, leave the services running and skip this section.

停止するのは今回自分で起動したサービスだけです。他の人が管理する準備済み環境では、この節を飛ばしてサービスをそのままにしてください。

For a separate production-mode check, stop the dev server with Ctrl+C, use a fresh profile, keep the local stack running and replace the dev command with the two commands below. Only the production build registers the service worker in supported browsers. Offline navigation can show a fallback page. An open survey is not guaranteed to reopen offline.

本番ビルド相当の確認は開発サーバーをCtrl+Cで止め、新規プロファイルで行います。ローカルスタックを起動した状態で、開発サーバーの代わりに順に実行します。対応ブラウザでのサービスワーカー登録は本番ビルド時だけです。圏外では案内ページになり、同じ調査に戻れない場合があります。

```sh
pnpm build
pnpm start --hostname 127.0.0.1
```

Stop the app server with Ctrl+C. When finished, stop only your disposable stack from this project's directory. Stopping is not a backup.

Ctrl+Cでアプリのサーバーを止めます。試用が終わったら、このプロジェクトのディレクトリから専用スタックだけを停止します。停止だけではバックアップになりません。

```sh
pnpm db:stop
```

[Development and tests / 開発と検証](../CONTRIBUTING.md) · [Private reporting / 非公開の報告](../SECURITY.md)
