# AppBoard MCP Server

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent (Claude
Code, Codex, Cursor and others) work on App Store and Google Play listings:
audit them, research keywords, read reviews and rankings, and prepare new texts.
What an agent writes is a draft. Its answers end with a link to the page where a
person reads the changes and publishes them.

## Connect to the hosted server

Create a key in the panel under Settings, AI agents, and use it here:

```bash
claude mcp add --transport http appboard https://app.appboard.dev/mcp \
  --header "Authorization: Bearer ab_your_key"
```

Other clients need the same two values: the address
`https://app.appboard.dev/mcp` (Streamable HTTP) and the header
`Authorization: Bearer ab_...`. A self-hosted AppBoard serves the same endpoint
at `<your panel>/mcp`.

## The two kinds of keys

| Access   | What the agent can do |
| -------- | --------------------- |
| `drafts` | Read apps, texts, reviews, rankings and research, prepare drafts, track keywords. It cannot publish, reply to reviews, touch store connections or read settings. |
| `full`   | Everything the panel can do in the workspace, publishing included. |

Use `drafts` unless the agent has to publish by itself. Every key belongs to one
workspace, is shown once when you create it, and can be revoked in the panel.
Treat it like a password.

A publish or a reply with a `drafts` key is not an error: the tool answers that
nothing was sent and gives the link where a person does it.

## Run it locally over STDIO

For a client that cannot use HTTP, or a backend that is not reachable from
outside. The process runs on your machine and calls the backend's REST API. The
backend must be version 0.32.0 or newer.

| Variable             | Required | Default                     | Description                         |
| -------------------- | -------- | --------------------------- | ----------------------------------- |
| `APPBOARD_API_KEY`   | yes      |                             | API key (`ab_...`)                  |
| `APPBOARD_API_URL`   | no       | `http://localhost:6680`     | Address of the backend              |
| `APPBOARD_PANEL_URL` | no       | `https://app.appboard.dev`  | Address of the panel, for the links |

```json
{
  "mcpServers": {
    "appboard": {
      "command": "bun",
      "args": ["run", "mcp:server"],
      "cwd": "/absolute/path/to/appboard_backend",
      "env": {
        "APPBOARD_API_KEY": "ab_your_key",
        "APPBOARD_API_URL": "http://localhost:6680",
        "APPBOARD_PANEL_URL": "http://localhost:6600"
      }
    }
  }
}
```

`cwd` must point at the backend directory so the `mcp:server` script resolves.

## Tools

Changes: `-` = reads only (scores and ratings it measures are kept), `AppBoard` = changes AppBoard and nothing outside,
`store` = visible to customers.

| Tool                             | What it does | Changes |
| -------------------------------- | ------------ | ------- |
| `workspace_status`               | What the key may do, connected stores, vault, AI, and what does not work right now | - |
| `apps_list`                      | Apps of the workspace (filter by platform / store) | - |
| `apps_get`                       | One app | - |
| `stores_import_app`              | Add an app from its public store link; `devices` marks Apple TV / Android TV | AppBoard |
| `apps_update_devices`            | Set the form factors of an app (`phone`, `tablet`, `tv`) | AppBoard |
| `audit_get`                      | Listing audit: score, problems, keywords. The first one is measured live and starts tracking keywords | AppBoard |
| `audit_get_suggestions`          | Proposals for title, subtitle and keyword field | - |
| `listings_list`                  | Listing texts of every language, or one language completely | - |
| `listings_update_draft`          | Save texts of one language as a draft; names the ones that are too long and gives back unpublished texts it replaced | AppBoard |
| `listings_translate_from`        | Translate one language into all others with AI, as drafts; gives back unpublished texts it replaced | AppBoard |
| `changes_get`                    | Every text that waits for publishing, old and new | - |
| `publishing_publish`             | Publish pending changes (optionally submit for review) | store |
| `listings_mark_published`        | Record that the user pasted the drafts into the store by hand | AppBoard |
| `history_list`                   | Published text changes | - |
| `history_rollback`               | Bring back an earlier text as a draft | AppBoard |
| `publishing_validate_screenshot` | Check the size of a screenshot for a display type | - |
| `ai_suggest_keywords`            | Keyword ideas from the AI model | - |
| `ai_translate_localization`      | Translate listing fields into one language | - |
| `ai_generate_release_notes`      | Write release notes | - |
| `ai_generate_listing_field`      | Write or rephrase one listing field | - |
| `reviews_list`                   | Reviews, newest first (filter by day, rating, language, reply, store, country; `scope=group`) | - |
| `reviews_ratings_summary`        | Star ratings per store and country | - |
| `reviews_reply`                  | Reply to a review | store |
| `research_keyword_scores`        | Popularity, difficulty, opportunity and download estimates of App Store keywords | - |
| `research_runs_list`             | Saved research reports of an app | - |
| `research_run_get`               | One research report | - |
| `research_run_start`             | Run research for an app in one country and save it | AppBoard |
| `tracking_get_markets`           | Positions by country | - |
| `tracking_get_markets_history`   | Positions by country and day, 1-180 days | - |
| `tracking_get_board`             | Positions, scores and leaders in one country | - |
| `tracking_get_by_version`        | Positions of one country per store version | - |
| `tracking_suggest_keywords`      | Keywords worth tracking in a country | - |
| `tracking_add_keywords`          | Track keywords in many countries in one call | AppBoard |
| `tracking_star_keywords`         | Star / unstar tracked keywords | AppBoard |
| `tracking_remove_keyword`        | Stop tracking a keyword | AppBoard |
| `tracking_run_check`             | Measure the positions now, in the background | AppBoard |
| `tracking_check_status`          | Progress and failures of a rank check | - |
| `tracking_update_config`         | Automatic rank checks, research and e-mail digest | AppBoard |
| `daily_summary_get`              | Setting of the morning e-mail about all apps | - |
| `daily_summary_update`           | Turn the morning e-mail on or off, set its recipient (`full` key) | AppBoard |
| `daily_summary_send_test`        | Send the morning e-mail now (`full` key) | sends an e-mail |
| `purchases_list`                 | In-app purchases, or one with all texts and prices | - |
| `store_performance_get`          | Google Play installs, visitors and search terms per month, from the Play bulk reports | - |

Answers are cut to what the next step needs. Tools that leave something out say
so in their description and take a parameter for the rest (`details`,
`language`, `country`, `offset`).

## Rank tracking at scale (example)

Loading hundreds of phrases across dozens of markets and measuring them:

1. `stores_import_app` with the store link (add `devices: ["tv"]` for an
   Android TV package, or `devices: ["phone", "tv"]` for an iOS app that also
   ships on Apple TV).
2. `tracking_add_keywords` with one item per market. Each market holds at most
   80 keywords; anything over the cap comes back under `rejected`.
3. `tracking_update_config` with `rankTrackingEnabled: true` (App Store checks
   at 00:00 and 12:00, Google Play at 00:00 with a second pass at 03:00).
4. `tracking_run_check`, then poll `tracking_check_status` until `status` is
   `completed`. Lookups are spaced about 3.5 s apart on the App Store and 3 s
   on Google Play, so 700 App Store keywords take roughly 40 minutes. When a
   store answers 403/429 the check slows that store down and pauses it for
   5 minutes, so a throttled run takes longer instead of failing. A lookup
   the store refuses (403/429/5xx after retries) is listed under `failures`
   and is never recorded as "not ranked".
5. `tracking_get_markets` for the overview, `tracking_get_board` per country.

Apple TV: Apple publishes no tvOS search results. An App Store record that
only serves Apple TV cannot be rank-tracked (`rankTracking.supported: false`);
one that also serves iPhone is measured in iPhone search.
