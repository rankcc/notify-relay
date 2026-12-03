# notify-relay

A stateless notification relay for Cloudflare Workers, Node, AWS Lambda and Azure Functions. It
authenticates incoming messages and delivers them to the channels named in the URL within the same
request. There is no queue, database, history or default channel.

Senders choose the content and channels. Adapters format and escape content for each channel;
`/alertmanager` also composes and shortens messages from alert groups. Deduplication, grouping and
escalation belong upstream. Send critical pages through an independent paging service.

```text
inbound adapters               message           outbound adapters
/webhook, /alertmanager  ──→  Message  ──→  deliver  ──→  loki, smtp, gmail, cfmail, bark, ntfy,
                                                          slack, discord, feishu, telegram, webhook
```

## API

```http
POST /webhook?channels=loki HTTP/1.1
Authorization: Bearer nr_...
Content-Type: application/json

{"title": "deploy done", "level": "low"}
```

| Query | Required | Meaning |
|---|---|---|
| `channels` | yes | Primary group: names of configured channels, comma-separated, delivered in parallel |
| `fallback` | no | Tried in order, only when the whole primary group failed, until one succeeds |
| `also` | no | Channels that get a copy, sent with the primary group. Whether a copy arrives changes neither the status nor whether the fallback is tried |

Unknown channels, a channel in two groups or missing `channels` produce a 400; a channel outside the
token's [allowlist](#authentication) produces a 403. Use configured [channel names](#channels), not types.

For example, `?channels=discord&also=loki` bases the status on Discord and sends a copy to Loki.
Sender retries also resend the copy.

`/webhook` takes the relay's own format:

| Field | Required | Meaning |
|---|---|---|
| `title` | yes | One line |
| `text` | no | Plain text |
| `rich` | no | Formatted text in the channel's own markup: HTML for `smtp`, `gmail` and `cfmail`, mrkdwn for `slack`, Markdown where a channel renders it |
| `level` | no | `low`, `normal` (default), `high` or `critical`. How loudly each channel notifies, never which channels |
| `url` | no | A link back to the source; https only, with no whitespace or control characters in it |
| `key` | no | On channels that support it, a new message with the same key replaces the previous one |
| `group` | no | Display grouping |
| `to` | no | Recipients by channel name, e.g. `{"mail": "ops@example.com"}`; see [Recipients](#recipients) |

Rendering channels prefer `rich` when supported and provided; mail sends it as an HTML alternative.
The relay does not derive `text` from `rich` or check that they agree. Each channel below lists the
metadata it uses. Empty `text`, `rich`, `key` and `group` values are omitted.

Unknown fields are a 400, so a misspelled field fails at the sender instead of being dropped. Bodies over
64 KB are a 413.

### Recipients

A channel delivers to its configured recipients (`TO` on mail channels) unless `to` names others for it:

```json
{"title": "invoice paid", "to": {"mail": "Jane <jane@example.com>"}}
```

Each entry must name a channel in `channels`, `fallback` or `also`, of a type that takes recipients
(`smtp`, `gmail`, `cfmail`), written in that type's syntax and admitted by the channel's `ALLOW_TO`; otherwise the
request is a 400 and nothing is delivered. A channel without an entry, a fallback included, uses its own
recipients. Any sender token that may use the channel can reach whoever `ALLOW_TO` admits, so keep it
narrow.

### Alertmanager and Grafana

`/alertmanager` takes the
[webhook notification](https://prometheus.io/docs/alerting/latest/configuration/#webhook_config) of
Prometheus Alertmanager. Grafana's
[webhook contact point](https://grafana.com/docs/grafana/latest/alerting/configure-notifications/manage-contact-points/integrations/webhook-notifier/)
posts the same, with fields of its own that the relay does not read. Give either the URL, channels
included, and the token as a bearer credential: the `Bearer` authorization scheme and its credentials in
Grafana, `http_config.authorization.credentials` in Alertmanager.

```http
POST /alertmanager?channels=discord HTTP/1.1
Authorization: Bearer nr_...
```

Each notification becomes one message for the alert group:

| Field | Value |
|---|---|
| `title` | `[FIRING:2] HostDown`, counting the alerts that fire, or `[RESOLVED] HostDown` once none does. The name is the `alertname` the alerts share, else the values of the labels they are grouped by |
| `text` | A paragraph per alert: its `summary` and `description` annotations or, when it has neither, the labels that tell it from the others. Firing alerts come first, and the resolved ones among them start with `[resolved]` |
| `level` | `normal` for a resolved group. A firing one has the level of its most severe firing alert, by the `severity` label: `critical` is `critical`, `warning` is `high`, `info` is `normal`, and any other value, or no label, is `high` |
| `url` | The `generatorURL` the alerts share, else `externalURL`. Left out when neither is a link `url` takes |
| `key` | `groupKey`, so on a channel that replaces by key, a group's notification replaces its previous one |
| `group` | The name in the title |

- Grouping, repeat intervals and resolved notifications are controlled by the sender.
- The adapter caps names at 100 characters, each alert at 300, and text at 1,200 characters and
  3,600 bytes. An `… and 5 more` suffix counts omitted alerts, including `truncatedAlerts` reported
  by the sender. Channel limits still apply after formatting and encoding.
- A notification without alerts is a 204. A body without an `alerts` array, or with an alert whose
  `status` is neither `firing` nor `resolved` or whose labels or annotations are not strings, is a 400.
- An alert about the relay's own availability cannot arrive through the relay. Keep a second contact
  point, such as mail, that does not pass through it.

### Responses

| Status | Meaning |
|---|---|
| 200 | At least one primary channel succeeded, or the primary group failed and a fallback succeeded |
| 204 | The inbound adapter produced no message (e.g. an empty alert group) |
| 400, 401, 403, 404, 405, 413 | The request is wrong; retrying will not help |
| 502 | Every channel in `channels` and `fallback` failed; retry |

200 and 502 list outcomes for attempted channels, including `also`:

```json
{"messages": [{"delivered": ["loki"], "failed": [{"channel": "bark", "error": "timeout"}]}]}
```

Channel settings of at least 8 characters are replaced with `<redacted>` in delivery errors.
Shorter values, such as ports, are left unchanged.

A 400 or 403 body is `{"error": "<reason>"}`. A 401 has no body and includes
`WWW-Authenticate: Bearer`. Success means a channel accepted the message, not that a person read it.
The relay does not persist failed deliveries; the sender must retry. A timeout or lost response can
leave delivery uncertain, so retries may duplicate messages. Supporting channels use `key` to replace
earlier notifications.

Each channel attempt times out after 5 seconds. A 429 with a numeric `Retry-After` from 0 to 2 seconds
is retried once within the request, with a fresh timeout. Missing, date-based or longer waits fail the
attempt. Feishu also retries code `11232` after one second; Telegram can supply the delay in its body.

### Health

`GET /healthz` needs no token; `HEAD` returns the same status without a body. It returns 200 when:

- At least one channel and source token exist.
- Every configured channel has a known type and nonempty required parameters.
- Every [channel allowlist](#authentication) belongs to a source with a token and names configured channels.

Otherwise it returns 503 without identifying missing settings. It does not validate parameter values
or contact providers, so 200 does not guarantee delivery. Use it as a deployment readiness probe.

### Logs

Each POST to `/webhook` or `/alertmanager` logs its source, status and delivery outcomes:

```json
{"message":"/webhook 200 from github, failed: loki","path":"/webhook","status":200,"source":"github","messages":[{"delivered":["discord"],"failed":[{"channel":"loki","error":"timeout"}]}]}
```

| Field | Value |
|---|---|
| `message` | Summary for log viewers |
| `path` | The endpoint |
| `status` | The status answered |
| `source` | The source of the token; left out for a 401 |
| `error` | The reason of a 400 or 403, cut at 200 characters, as it may quote the request |
| `messages` | The outcome per channel, as in the response; left out when nothing was sent |

- The level is error for 502, warning for other refusals or partial delivery failures, and info otherwise.
- `/healthz`, unknown paths and wrong methods leave no line.
- Cloudflare stores queryable objects in [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
  Other platforms write JSON to stdout, or stderr for warnings and errors.

## Authentication

Send `Authorization: Bearer <token>` and store each sender's token as `TOKEN_<SOURCE>`.
`TOKEN_GITHUB` identifies source `github`: names become lowercase and `_` becomes `-`.
The token determines the source; the request cannot override it.

- A secret may hold several tokens separated by spaces, so a rotation can overlap.
- Tokens are compared in constant time against every candidate. Failures are a bare 401.
- Tokens are never accepted in the query string, which ends up in logs.
- Use `https://` URLs. An HTTP redirect cannot protect a token already sent in plaintext; rotate any
  token sent over HTTP.

Generate a token with the `nr_` prefix, which makes it easy for secret scanners to recognise:

```bash
printf 'nr_%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
```

A token can use every channel unless restricted by `ALLOW_<SOURCE>_CHANNELS`:

```text
TOKEN_GRAFANA=nr_...                  # secret
ALLOW_GRAFANA_CHANNELS=discord,loki   # variable
```

- Naming a disallowed channel in any routing group returns 403 before delivery, whether it exists or not.
- A list that is set and empty admits nothing.
- `/healthz` catches lists with unknown sources or channels, including misspellings that would leave a
  source unrestricted.
- It is about channels only. Whom a mail channel may write to is that channel's `ALLOW_TO`.

## Channels

A *channel* is a named instance of a *channel type* such as `loki`. Multiple channels may share a type.
Settings are Worker bindings or environment variables, depending on the [platform](#platforms):

```text
CHANNEL_<NAME>_TYPE     the type, e.g. loki; declares the channel
CHANNEL_<NAME>_<PARAM>  one per parameter of that type; optional ones may be left out
```

The channel's name is `<NAME>` in lowercase with `_` turned into `-`, so `CHANNEL_HOME_LAB_TYPE` declares
`home-lab`, used as `?channels=home-lab`. Parameters are looked up by their exact names. The relay reads
variables and secrets alike; keep the sensitive parameters as secrets.

A name must not continue another channel's name with the start of one of its parameters, as the two would
then share a variable: `CHANNEL_MAIL_ALLOW_TO` is `ALLOW_TO` of `mail` and `TO` of `mail-allow` alike.

```text
CHANNEL_LOGS_TYPE=loki                  # variable
CHANNEL_LOGS_URL=https://logs-prod-000.grafana.net/loki/api/v1/push
CHANNEL_LOGS_USER=123456
CHANNEL_LOGS_TOKEN=...                  # secret
CHANNEL_ARCHIVE_TYPE=loki               # a second channel of the same type
...
```

Delivery errors are brief, such as `HTTP 400` or `timeout`. Provider response bodies are omitted except
for the specific error fields described below.

### `loki`

Pushes each message as one log line to Loki's `/loki/api/v1/push` with basic auth. Labels hold only
low-cardinality fields (`job="notify-relay"`, `source`, `level`); every other field, including `to`, is in
the line's JSON.

| Parameter | Keep as | Meaning |
|---|---|---|
| `URL` | variable | e.g. `https://logs-prod-000.grafana.net/loki/api/v1/push` |
| `USER` | variable | Basic auth user (the Loki instance ID on Grafana Cloud) |
| `TOKEN` | secret | Basic auth password; on Grafana Cloud, an access policy token with `logs:write` only |

### `smtp`

Submits an email to an SMTP server, a mailbox provider's or a sending service's. `title` is the subject,
`text` the plain-text body (the title again when there is none), and `rich`, when given, the HTML
alternative. `url`, `key`, `group` and `level` are not used: a link belongs in the content.

Each message opens its own connection and authenticates with `AUTH PLAIN` over TLS: implicit on port 465,
`STARTTLS` on any other. A server that refuses `STARTTLS` fails the delivery.

| Parameter | Keep as | Meaning |
|---|---|---|
| `HOST` | variable | The submission server, e.g. `smtp.example.com` |
| `PORT` | variable, optional | Defaults to 587. Workers cannot connect to port 25 |
| `USER` | variable or secret | The SMTP user name |
| `PASSWORD` | secret | Its password |
| `FROM` | variable | The sender; the server must let `USER` send as it |
| `TO` | variable or secret | The recipients unless `to` names others for this channel |
| `ALLOW_TO` | variable, optional | Recipients a message may name in `to`: `*`, `*@example.com` (not its subdomains) or addresses, comma-separated. Without it, none |

`TO` and recipients in `to` are one address or several, comma-separated, and `FROM` exactly one; each is
`address` or `Name <address>`, with a name holding a comma in double quotes. Names may be in any script;
addresses are ASCII, so an internationalised domain goes in its `xn--` form. A rejected SMTP step fails
delivery as e.g. `SMTP 535 on AUTH`.

With a mailbox provider, send from an account of its own: an app password usually opens the whole
mailbox over IMAP too, not only sending.

### `gmail`

Sends an email through the Gmail API, as the Google account that granted the refresh token. The mail is
the one `smtp` sends. Each message first exchanges the refresh token for an access token; nothing is
cached.

| Parameter | Keep as | Meaning |
|---|---|---|
| `CLIENT_ID` | variable | OAuth client of type *Desktop app* |
| `CLIENT_SECRET` | secret | That client's secret |
| `REFRESH_TOKEN` | secret | Granted with the `https://www.googleapis.com/auth/gmail.send` scope only |
| `TO` | variable or secret | The recipients unless `to` names others for this channel |
| `FROM` | variable, optional | The sender's name, as `Name <address>`. Without it, Gmail uses the account's own name |
| `ALLOW_TO` | variable, optional | Which recipients a message may name in `to`. Without it, none |

`TO`, `FROM` and `ALLOW_TO` work as for `smtp`. The `FROM` address must be the account's own or one of its
verified *Send mail as* aliases.

Getting the refresh token, once:

- Use a dedicated Google account for sending, so a runaway sender hits its daily limit, not yours.
- In Google Cloud, enable the Gmail API, add `gmail.send` under the OAuth consent screen's data access,
  and **publish the app to production**: in testing, refresh tokens expire after 7 days. An unverified app
  works for its owner; the consent screen shows a warning.
- Run the authorization-code flow with a loopback redirect (`http://127.0.0.1:<port>`),
  `access_type=offline` and `prompt=consent`, then exchange the code for the refresh token.

The token stays valid until the grant is revoked, the account's password changes, or it goes unused for
six months. A dead token fails delivery with `refresh token revoked or expired (invalid_grant)`;
`/healthz` cannot see it, since the parameters are still set.

### `cfmail`

Sends an email through [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/), in
beta. The content is what `smtp` sends: `title` as the subject, `text` (or the title) as the plain-text
body and `rich` as the HTML alternative. It sends one of two ways:

- **Through a `send_email` binding**, on Workers, when the Worker has one: no secret is needed. The binding
  is the deployment's, not in this repository's `wrangler.jsonc`:

  ```jsonc
  "send_email": [{ "name": "EMAIL" }]
  ```

  It may also restrict senders and recipients (`allowed_sender_addresses`,
  `allowed_destination_addresses`), which Cloudflare enforces whatever `TO` and `ALLOW_TO` say.
- **Through the REST API**, on any platform, with an account ID and an API token.

Given both, it uses the binding and leaves the token unused. Given neither, the channel is missing
`binding EMAIL or ACCOUNT_ID and TOKEN`.

| Parameter | Keep as | Meaning |
|---|---|---|
| `FROM` | variable | The sender, on a domain onboarded to Email Sending |
| `TO` | variable or secret | The recipients unless `to` names others for this channel |
| `ALLOW_TO` | variable, optional | Which recipients a message may name in `to`. Without it, none |
| `BINDING` | variable, optional | The `send_email` binding's name. Defaults to `EMAIL` |
| `ACCOUNT_ID` | variable, optional | The Cloudflare account, for the API |
| `TOKEN` | secret, optional | For the API: an API token with the *Email Sending: Edit* permission only |

`TO`, `FROM` and `ALLOW_TO` work as for `smtp`. Before the first mail:

- Onboard the sender's domain under *Email Service → Email Sending*. It must be on Cloudflare DNS; the
  records go on `cf-bounce.<domain>`, plus DMARC on the domain if it has none, so its MX stays as it is.
- On the Workers Free plan, mail goes only to the account's verified destination addresses (*Email
  Routing → Destination Addresses*), for free. Workers Paid sends to anyone, with a monthly quota.

Errors are the binding's code, such as `E_RECIPIENT_PLAN_RESTRICTED`, or the API's status and error
identifier, such as `HTTP 403 (email.recipient_plan_restricted)`; anything else the binding throws is
`binding refused the message`. A burst limit is retried once. The API may accept a message and reach no
recipient, which fails as `permanently bounced`, `recipient suppressed` or `not delivered`; reaching one
recipient of several counts as delivered.

### `bark`

Pushes to an iPhone or iPad through [Bark](https://github.com/Finb/Bark). `title` is the notification's
title, `text` its body, and `rich`, when given, Markdown that Bark shows instead of the body. `level` is
how it interrupts: `low` is passive (no sound, screen stays off), `normal` active, `high`
time-sensitive (breaks through a Focus), and `critical` a critical alert, which rings even in silent mode
once the app has that permission. `url` opens on tap, `group` gathers notifications, which Bark can mute
by group, and a message with the same `key` replaces the notification.

| Parameter | Keep as | Meaning |
|---|---|---|
| `KEY` | secret | The device key Bark's app shows. Whoever has it can push to the device |
| `SERVER` | variable, optional | A Bark server of your own, e.g. `https://bark.example.com`. Defaults to `https://api.day.app` |
| `ENCRYPTION` | variable, optional | `AES128-GCM`, `AES192-GCM`, `AES256-GCM` or the same with `CBC`: encrypts each push end to end |
| `ENCRYPTION_KEY` | secret, optional | The key set in Bark's encryption settings, 16, 24 or 32 ASCII characters to match `ENCRYPTION` |

- A channel pushes to one device. To reach several, configure a channel for each and name them all in
  `channels`.
- Without encryption, Bark's server and Apple's push service see each notification as sent. With it, they
  see the device key, the `key` digest, which the server replaces by, and ciphertext only the device can
  decrypt. Set the same algorithm, mode and key in the app; its IV does not matter, since each push
  carries a fresh one. Prefer GCM, which also detects tampering. The app's ECB is not offered. A push the
  app cannot decrypt shows as *Decryption Failed*.
- `key` reaches Bark as a digest, so a key of any length works. Replacing needs Bark 1.5.2 and
  bark-server 2.2.5 or later.
- Apple takes at most 4 KB per push, so a longer message fails, as `HTTP 500`; encrypted, about a quarter
  less fits.
- A wrong `ENCRYPTION` or `ENCRYPTION_KEY` fails without pushing.

### `ntfy`

Publishes to a topic on [ntfy](https://ntfy.sh), whose Android, iOS and web apps subscribe to it. `title` is
the notification's title and `text` its message, which `rich`, when given, replaces as Markdown. A
message with only a title shows it as the message, since ntfy fills an empty one with `triggered`.
`level` sets the priority: `low` is 2 (no sound or vibration), `normal` 3, `high` 4 and `critical` 5
(long vibration bursts and a pop-over). `url` opens on tap, and a message with the same `key` replaces
the notification. `group` is not used.

| Parameter | Keep as | Meaning |
|---|---|---|
| `TOPIC` | secret | Up to 64 of `A-Z`, `a-z`, `0-9`, `-` and `_`. Without access control on the server, whoever knows it can read and publish, so make it unguessable |
| `SERVER` | variable, optional | A server of your own, e.g. `https://ntfy.example.com`. Defaults to `https://ntfy.sh` |
| `TOKEN` | secret, optional | An access token (`tk_...`) for a server or topic that requires one |

- ntfy.sh needs no account. It limits each publisher, by IP address unless a token names an account,
  and a Worker shares its addresses with others; a token, or a server of your own, avoids that.
- A message over 4,096 bytes arrives as an attachment, or is refused where the server keeps none.
- `key` reaches ntfy as a digest, so a key of any length works. Replacing needs ntfy server 2.16 or
  later.
- iOS gets instant notifications through ntfy.sh's push relay, also for a server of your own, which then
  passes ntfy.sh only the message's ID.

### `slack`

Posts to a Slack channel through an
[incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks), always the
channel it was created for. `title` is a header, and the text the notification shows; `text` a
plain-text section, which `rich`, when given, replaces; `url` a link below them. `rich` is Slack's own
[mrkdwn](https://docs.slack.dev/messaging/formatting-message-text), not Markdown, passed on as written,
so a mention such as `<!channel>` in it notifies. Slack has nothing `level`, `key` or `group` could map
to.

| Parameter | Keep as | Meaning |
|---|---|---|
| `URL` | secret | The webhook URL, `https://hooks.slack.com/services/...`. Whoever has it can post to the channel |

- Slack refuses a header over 150 characters, and `text` or `rich` over 3,000.
- Slack takes about one post a second per webhook.

### `discord`

Posts an embed to a Discord channel through a
[webhook](https://discord.com/developers/docs/resources/webhook#execute-webhook), always the channel it
was created for. `title` is the embed's title, linked to `url` when one is given, and `text` its
description, which `rich`, when given, replaces. Discord renders Markdown in both, so whatever in the
title and `text` it would render as markup gets a backslash, to show as written; `rich` is
[Discord's Markdown](https://support.discord.com/hc/articles/210298617), passed on as written. `level`
colours the embed grey, blue, orange or red, and a `low` message goes silently, without a push or
desktop notification. `key` and `group` are not used.

| Parameter | Keep as | Meaning |
|---|---|---|
| `URL` | secret | The webhook URL, `https://discord.com/api/webhooks/...`. Whoever has it can post to the channel. With `?thread_id=...` appended, it posts into that thread |

- The relay sets `wait=true` on the URL, so a post counts as delivered only once Discord has saved the
  message; without it, Discord answers success even for one it dropped.
- A push notification shows the title and description raw: `rich` with its Markdown, and the title and
  `text` with their backslashes, which is why only actual markup gets one.
- A mention in `rich`, such as `<@123>`, shows but notifies no one: Discord never notifies of mentions in
  an embed.
- Discord refuses a title over 256 characters and a description over 4,096; the escapes in the title
  and `text` count.
- Members who turned off *Show embeds and preview website links* in their settings see the post empty.
- Discord blocks, for a while, an IP address that makes too many refused requests, and a Worker shares
  its addresses with others, so it may meet a 429 it did not cause; the container on a host of its own
  avoids that.
- A deleted webhook answers `HTTP 404`, and posting to it again and again gets the address blocked too,
  so remove a channel whose webhook is gone.

### `feishu`

Posts a card to a [Feishu](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot) or Lark
group through a custom bot, always the group it was added to. `title` is the card's header, and the
preview the chat list shows; `text` a plain-text block, which `rich`, when given, replaces; `url` the link
the card opens when tapped. `rich` is the card's own
[Markdown](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/rich-text),
passed on as written, so a mention such as `<at id=all></at>` in it notifies; Feishu refuses a post
mentioning all where the group does not allow it. `level` colours the header grey, blue, orange or
red. `key` and `group` are not used.

| Parameter | Keep as | Meaning |
|---|---|---|
| `URL` | secret | The bot's webhook URL, `https://open.feishu.cn/open-apis/bot/v2/hook/...`, or `https://open.larksuite.com/...` for Lark. Whoever has it can post to the group |
| `SECRET` | secret, optional | The bot's signing secret, when it has *signature verification* on. Each post is signed with the time, which must be within an hour of Feishu's |

- Feishu answers 200 for a refused post, with the reason in a code, so a failure reads e.g. `code 19024`:
  `19021` a wrong signature or clock, `19022` an address outside the bot's IP allowlist, `19024` no
  configured keyword in the message, `9499` a malformed post. With *custom keywords* on, the sender must
  put one in the title, `text` or `rich`. An IP allowlist cannot name a Worker, whose addresses are shared
  and change.
- The card needs Feishu 7.20 or later; older clients show only the header.
- A bot takes 100 posts a minute and 5 a second, and the whole post may be 20 KB. Code `11232`, Feishu
  being busy, is retried once after a second.

### `telegram`

Sends to a Telegram chat through a [bot](https://core.telegram.org/bots): a person who has started the
bot, a group it is in or a channel it administers. `title` is in bold, linked to `url` when one is
given, and `text` below it, as a message every client shows. With `rich`, the message goes instead as a
[rich message](https://core.telegram.org/bots/api#rich-message-formatting-options), whose Markdown
renders headings, lists and tables, below the title; `text` is then not sent. A `low` message goes
silently, notifying without a sound; Telegram has nothing else `level`, `key` or `group` could map to.

| Parameter | Keep as | Meaning |
|---|---|---|
| `TOKEN` | secret | The bot's token from [@BotFather](https://t.me/BotFather), `123456789:AA...`. Whoever has it can act as the bot |
| `CHAT` | variable | The chat's ID: a person's, positive; a group's, negative; a supergroup's or channel's, `-100...`. Or a public channel's `@name` |
| `THREAD` | variable, optional | A topic's ID, in a group with topics, to send there instead of *General* |
| `SERVER` | variable, optional | The Bot API server, `https://api.telegram.org` by default: a proxy of your own where that is blocked, or a [server of your own](https://github.com/tdlib/telegram-bot-api) |

A bot cannot write first: the person presses *Start* in its chat, or the bot is added to the group or
made an admin of the channel. Telegram then has an update naming the chat:

```bash
curl -s "https://api.telegram.org/bot$TOKEN/getUpdates" | grep -o '"chat":{"id":-*[0-9]*'
```

- `rich` is Telegram's Markdown for rich messages: GitHub's, tables included, with HTML. It also takes
  `$...$` as a formula, `==...==` as a highlight and `||...||` as a spoiler. A formula ends at a `$` that
  follows anything but a space, so `$5-$10` makes one, and it drops what it cannot typeset:
  `$5 到 $10，$400` shows as `510400`. Write each `$` as `\$`. An HTML tag Telegram does not know is
  dropped and its text kept, so `Vec<String>` shows as `Vec`. Markdown that does not parse shows as
  written, rather than failing.
- Rich messages came with Bot API 10.1 in June 2026, and a client older than that may show one as
  unsupported. A notification shows one as plain text, as it does any message.
- Telegram links URLs, `@names`, `#hashtags`, `$TICKERS` and `/commands` by itself. Link previews are
  off.
- A message without `rich` takes 4,096 characters, and is refused over that as
  `HTTP 400 (message is too long)`. A rich message takes 32,768, but Telegram cuts one over about 35,000
  bytes without saying so: some 11,000 Chinese characters.
- Telegram takes about a message a second per chat and 20 a minute per group.
- `api.telegram.org` is blocked in some countries, mainland China among them. A proxy in `SERVER` sees
  the token and every message.
- A refused message includes up to 100 characters of the API's reason, e.g. `HTTP 400 (chat not found)`
  or `HTTP 403 (bot was blocked by the user)`; a wrong `TOKEN` gives `HTTP 401 (Unauthorized)`.
  A group that became a supergroup has a new ID, and the old one fails. A
  `THREAD` that is not a topic ID, or a `SERVER` that is not an http(s) URL or holds a user or password,
  fails without sending.

### `webhook`

Posts the parsed message as JSON to a receiver such as n8n, Home Assistant or a script. The body always
includes the authenticated `source` and `level` (`normal` when omitted from `/webhook` input).
It omits `to` to keep other channels' recipients private, absent optional fields, and empty `text`,
`rich`, `key` and `group`:

```json
{"source": "github", "title": "deploy done", "text": "all green", "level": "high", "key": "deploy-1"}
```

`rich` is passed on as written, in whatever markup the receiver expects.

| Parameter | Keep as | Meaning |
|---|---|---|
| `URL` | secret | Where to post: `https://`, or `http://` on a network of your own. Whoever has a URL that holds a token can post to it |
| `SECRET` | secret, optional | Signs each post as [Standard Webhooks](https://www.standardwebhooks.com) does: `whsec_` and at least 24 random bytes in base64 |
| `TOKEN` | secret, optional | Sent as `Authorization: Bearer <TOKEN>`, for a receiver that checks only a header |

```bash
printf 'whsec_%s\n' "$(openssl rand -base64 32)"
```

A signed post carries `webhook-id`, `webhook-timestamp` (seconds) and `webhook-signature`: `v1,` and the
base64 HMAC-SHA256 of `<id>.<timestamp>.<body>`. The Standard Webhooks libraries check all three, and
refuse a timestamp more than five minutes off, e.g. in JavaScript:

```js
import { Webhook } from 'standardwebhooks'

new Webhook(secret).verify(body, headers) // throws unless the post is genuine; body exactly as received
```

- Any 2xx counts as delivered. Redirects fail to prevent a POST becoming a bodyless GET that appears
  successful. Set `URL` to the final destination.
- The receiver has the 5 seconds every channel has, so answer first and do the work after.
- Each signed attempt gets a new webhook ID, including retries. Use the message's `key` to identify repeats.
- The body grows with the message format (see [Contract](#contract)), so ignore fields you do not know.
- Over `http://`, the message and the token cross in the clear.
- A `SECRET` that is not base64 or shorter than 24 bytes fails every post, without posting.

## Platforms

The relay is the same on every platform: the same endpoints, settings and channels.

### Cloudflare Workers

`wrangler.jsonc` holds nothing deployment-specific. Variables are passed at deploy time and secrets are
set on the Worker:

```bash
npm ci
npx wrangler deploy --var CHANNEL_LOGS_TYPE:loki --var CHANNEL_LOGS_URL:https://... --var CHANNEL_LOGS_USER:123456
npx wrangler secret put CHANNEL_LOGS_TOKEN
npx wrangler secret put TOKEN_GITHUB
```

- wrangler removes variables a deploy does not mention, so pass every `--var` on every deploy (or keep
  them in a config of your own).
- Secrets cannot be set on a Worker that does not exist yet, which is why none are listed under
  `secrets.required`: the first deploy succeeds, then `/healthz` stays 503 until the secrets are in.
- `workers_dev` and preview URLs are off and no routes are declared. Attach a custom domain yourself
  (dashboard, Terraform, or `routes` in your own config); deploys then leave it alone.
- Bindings are not settings: declare the `send_email` binding a [`cfmail`](#cfmail) channel uses in a
  config of your own as well.
- A custom domain answers plain HTTP too, and passes it to the Worker, unless the zone's *Always Use
  HTTPS* is on.
- `observability` is on, so Cloudflare keeps the [logs](#logs), and a line of its own per invocation
  with the URL: the query names channels, and tokens travel in a header. Turn it off in a config of your
  own to keep nothing.

### Node

An HTTP server on Node 24 or later, built into one file with no dependencies:

```bash
npm ci
npm run build:node
PORT=8080 TOKEN_GITHUB=nr_... CHANNEL_LOGS_TYPE=loki CHANNEL_LOGS_URL=https://... ... node dist/node/index.mjs
```

- Settings are environment variables with the same names as on Workers. Every `TOKEN_*` variable is a
  sender token, every `CHANNEL_*_TYPE` declares a channel and every `ALLOW_*_CHANNELS` is a source's list
  of channels, so keep other variables of those shapes out of the process's environment.
- `PORT` is where it listens, 8080 by default, over plain HTTP: put a proxy or load balancer that
  terminates TLS in front of it.
- `SIGTERM` or `SIGINT` stops new connections; requests in flight finish first.
- Unlike a Worker, it can reach hosts on a private network, and port 25 where the host allows it.

### Docker

The Node server in an image of its own: `node:24-alpine` and the one bundled file, run as `node`, not
root. It runs wherever containers do, such as Cloud Run, Fly.io, Railway, Render, ECS or Kubernetes.

After the test and Docker jobs pass on `main`, CI publishes linux/amd64 and linux/arm64 images as
`ghcr.io/therank/notify-relay:sha-<commit>` (the first seven commit characters). It updates `latest`
only if that commit is still the tip of `main`.

```bash
docker run --publish 8080:8080 --env-file relay.env ghcr.io/therank/notify-relay:latest
```

- `relay.env` holds the settings, one `NAME=value` per line. Docker takes each value as written, quotes
  included.
- It serves plain HTTP, as on Node. Platforms such as Cloud Run terminate TLS in front of it; with
  `docker run`, a proxy has to.
- `latest` moves with every merge; pin `sha-<commit>` where a deploy must be repeatable.
- To build it yourself: `docker build --tag notify-relay .`. The base image is pinned by digest, and
  Dependabot proposes its updates weekly.
- Its `HEALTHCHECK` probes `/healthz`, so a relay that is not ready shows as unhealthy. A platform that
  probes on its own can point at `/healthz` as well.

#### Cloud Run

Cloud Run deploys public GHCR images directly. A Cloud Run function is a Cloud Run service built from
source and billed the same way, so on Google Cloud the image is also the serverless deploy:

```bash
gcloud run deploy notify-relay --image ghcr.io/therank/notify-relay:sha-<commit> \
    --region <region> --allow-unauthenticated --env-vars-file relay.env \
    --startup-probe httpGet.path=/healthz
```

- Settings come from the same `relay.env` as `docker run`, without `PORT`, which Cloud Run sets itself.
  gcloud reads a file ending in `.env` with python-dotenv, which, unlike Docker, drops quotes and a
  trailing ` #` comment and expands `${NAME}`; plain values mean the same to both.
- `--allow-unauthenticated` leaves authentication to the relay's tokens.
- Cloud Run ignores the image's `HEALTHCHECK` and by default only waits for the port to open. The startup
  probe holds a revision back until `/healthz` answers 200, so a deploy with incomplete settings fails
  instead of taking traffic.
- Each revision keeps the image it was deployed with, and Cloud Run caches GHCR images for up to an hour,
  so deploy a `sha-<commit>`. For higher availability, Google recommends pulling through an Artifact
  Registry remote repository.
- Google Cloud blocks port 25. A private network is reachable through Direct VPC egress or a connector.

### AWS Lambda

A function behind a Function URL or an HTTP API configured with
[payload format 2.0](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-lambda.html).
HTTP API format 1.0 and REST API events are unsupported and return 500.

```bash
npm ci
npm run build:lambda
(cd dist/lambda && zip ../lambda.zip index.mjs)
aws lambda create-function --function-name notify-relay --runtime nodejs24.x --handler index.handler \
    --zip-file fileb://dist/lambda.zip --role <execution role ARN> \
    --timeout 30 --environment file://env.json
aws lambda create-function-url-config --function-name notify-relay --auth-type NONE
aws lambda add-permission --function-name notify-relay --statement-id function-url \
    --action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE
aws lambda add-permission --function-name notify-relay --statement-id function-invoke \
    --action lambda:InvokeFunction --principal '*' --invoked-via-function-url
aws lambda put-function-concurrency --function-name notify-relay --reserved-concurrent-executions <n>
```

- Settings are the function's environment variables, as on Node: `env.json` is
  `{"Variables": {"TOKEN_GITHUB": "nr_...", ...}}`. Lambda allows 4 KB of them in all.
- `--auth-type NONE` leaves authentication to the relay's tokens; with `AWS_IAM`, senders would have to
  sign their requests. The two `add-permission` statements are the resource policy a public URL needs,
  which the console creates by itself; without either, the URL answers 403.
- The timeout must cover the slowest delivery: up to 5 seconds per channel attempt, with fallbacks tried
  one after another. Lambda's default of 3 seconds is too short.
- Every request is an invocation, one without a token too, and draws on the concurrency the account
  shares among all its functions in the region, 1,000 by default. Reserving `n` caps the relay at `n`
  and sets those aside for it, so a flood throttles only the relay. Lambda keeps 100 unreserved, so an
  account still on the lower quota AWS gives new accounts cannot reserve any yet; skip that command
  until AWS raises it.
- A function reaches a private network only from inside a VPC, and AWS blocks port 25 unless asked.

### Azure Functions

An HTTP function on the Node.js v4 programming model, in the Flex Consumption plan. `npm run build:azure`
writes the deploy package to `dist/azure`: the bundle, which holds `@azure/functions`, and the
`host.json` and `package.json` the host reads.

```bash
npm ci
npm run build:azure
(cd dist/azure && zip ../azure.zip host.json package.json index.js)
az functionapp create --name <app> --resource-group <group> --storage-account <account> \
    --flexconsumption-location <region> --runtime node --runtime-version 24 \
    --https-only true --maximum-instance-count <n>
az functionapp config appsettings set --name <app> --resource-group <group> \
    --settings FUNCTIONS_REQUEST_BODY_SIZE_LIMIT=1048576 @settings.json
az functionapp deployment source config-zip --name <app> --resource-group <group> --src dist/azure.zip
```

- Settings are the app's application settings, which the function sees as environment variables, as on
  Node: `settings.json` is `{"TOKEN_GITHUB": "nr_...", ...}`, with every value a string.
- The function takes every path and method under the app's root, without the usual `/api` prefix, and
  as `anonymous`, leaving authentication to the relay's tokens.
- An app accepts plain HTTP unless created with `--https-only true`, which redirects it to HTTPS.
- Every request is an execution, one without a token too, and the app scales out with them, to 100
  instances by default. `--maximum-instance-count` caps that; `az functionapp scale config set` changes
  it later.
- The host reads a body that comes with a length into memory before the function runs, up to 100 MB by
  default. `FUNCTIONS_REQUEST_BODY_SIZE_LIMIT` bounds that: up to 1 MB, a body over 64 KB still gets the
  relay's 413; past it, the host answers an empty 500. A chunked body streams to the function, which
  turns on HTTP streams because the host would otherwise hand it over empty.
- A private network, and port 25 on the subscription types Azure allows it, are reachable only through
  virtual network integration.

## Development

Requires Node 24 or later. The TypeScript core uses web APIs (`fetch`, `crypto`, streams) and an injected
TCP connector: `cloudflare:sockets` on Workers, `node:net` and `node:tls` elsewhere. Platform entries live
in `src/platforms`. Bundles are self-contained; Azure also bundles `@azure/functions` for host integration.

```bash
npm ci
npm test            # vitest: the core on both Workers (Miniflare) and Node, and each platform's own
npm run typecheck   # wrangler types, then tsc over src and test, with Workers' types and with Node's
npm run build       # bundles for Workers (wrangler deploy --dry-run, no credentials), Node, Lambda, Azure
npm run dev         # a local Worker
```

- `worker-configuration.d.ts` is generated by `wrangler types` and not committed, since it changes with
  every wrangler release.
- Outbound adapters get `fetch` and `connect` passed in, so tests assert on what a fake `fetch` or a
  scripted fake server receives instead of mocking globals.
- The Node tests need `openssl` on the path, to make a throwaway certificate.
- `test/docker/smoke.sh <image>` runs a built image as a deployment would and checks it serves, runs as a
  user other than root, passes its `HEALTHCHECK` and stops cleanly on `docker stop`.
- `test/lambda/smoke.sh [dist/lambda]` runs the Lambda bundle in AWS's Node 24 base image, whose Runtime
  Interface Emulator invokes it as Lambda would.
- `test/azure/smoke.sh [dist/azure]` runs the Azure package in Microsoft's Functions host image for
  Node 24, with bodies sent with a length and chunked, and one past the host's limit.

`npm run test:live` sends through real channels instead, and reads back what it can:

| Channel | What it sends and reads back | Needs |
|---|---|---|
| `loki` | A push, read back by query | `LIVE_LOKI_URL`, `LIVE_LOKI_USER`, `LIVE_LOKI_TOKEN` (`logs:write` and `logs:read`) |
| `ntfy` | A message on a fresh topic on ntfy.sh, read back with its priority, Markdown and sequence ID | |
| `webhook` | A signed post to the same topic, which ntfy keeps as the message, read back as the JSON sent | |
| `smtp` | Mail to one server, plain text over 587 and HTML over 465 | `LIVE_SMTP_HOST`, `LIVE_SMTP_USER`, `LIVE_SMTP_PASSWORD`, `LIVE_SMTP_FROM`, `LIVE_SMTP_TO` |
| `gmail` | HTML mail through the Gmail API | `LIVE_GMAIL_CLIENT_ID`, `LIVE_GMAIL_CLIENT_SECRET`, `LIVE_GMAIL_REFRESH_TOKEN`, `LIVE_GMAIL_FROM`, `LIVE_GMAIL_TO` |
| `cfmail` | HTML mail through the Email Sending API, when all four are set; the binding is tested against Miniflare's in `npm test` only | `LIVE_CFMAIL_ACCOUNT_ID`, `LIVE_CFMAIL_TOKEN`, `LIVE_CFMAIL_FROM`, `LIVE_CFMAIL_TO` (a verified destination address on the Free plan) |

Mail passes once it shows up in the recipients' mailbox, among the newest mail read over IMAP on 993
(`LIVE_IMAP_HOST`, `LIVE_IMAP_USER`, `LIVE_IMAP_PASSWORD`), so `LIVE_SMTP_TO`, `LIVE_GMAIL_TO` and
`LIVE_CFMAIL_TO` must all deliver there. That mailbox may be the sender's own: folders that may hold the sender's copy (sent,
drafts, trash, and virtual ones such as all mail) are skipped. Landing in junk still passes, with a
warning.

It also checks that the relay refuses a request without a token and a body over 64 KB, and takes one
sent chunked. Each body links the commit and the run.

Channels nothing can be read back from are tested when their variables are set. The test passes once
the channel's server accepts the message, and only the channel shows the rest:

| Set | Sends |
|---|---|
| `LIVE_BARK_KEY` | A push to that device, in a group of its own |
| `LIVE_BARK_ENCRYPTION` and `LIVE_BARK_ENCRYPTION_KEY` too, as set in the app | A second push, encrypted, as `bark-sealed`; the phone shows *Decryption Failed* if it cannot decrypt it |
| `LIVE_SLACK_URL` | mrkdwn and a link, to that webhook's channel |
| `LIVE_DISCORD_URL` | An embed with Markdown |
| `LIVE_FEISHU_URL` | A card with Markdown to that bot's group, signed with `LIVE_FEISHU_SECRET` when the bot verifies signatures |
| `LIVE_TELEGRAM_TOKEN` and `LIVE_TELEGRAM_CHAT` | A message and, silently, a rich message with a table |

With `LIVE_IMAGE` naming an image, the relay under test is a container of it, given the same settings,
instead of the Worker. The [Live](.github/workflows/live.yml) workflow runs it both ways on `main`,
weekly and by hand.

To test a deployment instead, set `LIVE_RELAY_URL` to its URL and `LIVE_RELAY_TOKEN` to a token of its
own, and `LIVE_NTFY_TOPIC` to an unguessable topic for its ntfy channel; `LIVE_TARGET` names it in the
messages, its host by default. The deployment needs the same settings, with that token as `TOKEN_LIVE`.
`node test/live/settings.ts` prints them from the `LIVE_*` variables in the form a platform takes: `env`
for `relay.env`, `json` for Azure's `settings.json` or `wrangler secret bulk`, and `lambda` for
`env.json`:

```bash
export LIVE_RELAY_TOKEN=nr_... LIVE_NTFY_TOPIC=notify-relay-live-$(openssl rand -hex 16)
node test/live/settings.ts lambda > env.json
LIVE_RELAY_URL=https://... LIVE_TARGET=Lambda npm run test:live
```

The file holds every secret the live test has; delete it, and the deployment, when done.

### Adding an adapter

- Inbound: implement `Inbound` (`parse(body) → Draft[]`, throwing `BadRequest` on invalid input) and map
  a path to it in `src/app.ts`.
- Outbound: implement `Outbound` (`type`, `params`, `send(message, params, ctx)`) and register it in
  `src/outbound/index.ts`. `send` gets the channel's own parameters, never the environment; `params` is
  what a channel of the type must configure and what `/healthz` checks; `optional` lists the ones it may
  configure, passed when set and never checked. A type that uses a platform binding names its default
  in `binding`: the core finds that one, or the one a channel names in `BINDING`, and passes only it, as
  `ctx.binding`. `missing(params, binding)` reports what a list cannot, such as needing either a binding
  or a set of parameters. A thrown error's message reaches the sender, with the
  channel's settings redacted, so keep anything else private, such as a server's text, out of it. A type
  that takes recipients implements `recipients(value, params)`, returning why it refuses an entry of
  `to`, and reads its own entry as `message.to?.[ctx.channel]`. `TYPE` is reserved.
- Platform: add an entry under `src/platforms` that turns the platform's request into a `Request` and
  calls `handle(request, env, deps)`, with the platform's settings as `env`, and `fetch`, `connect`,
  `now`, `sleep` and `log` in `deps`. `connect` provides `Connection` from `src/core/deliver.ts`, the
  part of Cloudflare's sockets API that `smtp` uses; `log` is `logLine` from `src/core/log.ts` unless
  the platform keeps what is logged as an object.

### Contract

The message format only grows: new optional fields are fine, changing or removing fields is not. A
format that needs an incompatible change gets a new endpoint instead.

## Security

See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
