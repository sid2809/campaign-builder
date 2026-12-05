# Ads Buddy AI (repo: campaign-builder)

A dashboard that turns a list of article URLs into **paused** Google Ads search campaigns
(responsive search ads), for any domain and any ad account under the MCC.

The upload engine comes from [sid2809/rsa](https://github.com/sid2809/rsa) (Faith and Kitchen). That repo and its
services are separate and are not changed by this one.

## What a run does

1. **New run**: pick a domain, upload a CSV (`URL`, `Title`, `Keyword`; several keywords in one cell, separated by
   commas), set the run's options, answer "review before publishing?".
2. **Themes**: the model proposes themes. With review on, you confirm or edit them.
3. **Grouping**: each article is tagged with a theme and topic; code builds ad groups and campaigns
   (one theme per campaign).
4. **Ad copy**: 15 headlines and 4 descriptions per article (Message Batches API).
5. **Approve** (review on only): structure and copy, read-only.
6. **Preflight**: account and currency (INR), labels, countries and languages looked up in Google Ads, campaign
   names not already in the account, a validate-only check of one real campaign, a test campaign created,
   read back and removed.
7. **Upload**: campaigns are created paused. Optional pilot first (spread across themes). Buttons: Enable pilot,
   Upload rest, Enable. Google's review results are fetched once a day (can be turned off per run) and on "Refresh now".
8. **Report**: one line per row of the file, with the result and the reason. Nothing is left out silently.

## Countries and languages

The worker fetches Google's lists of countries and languages once (2 API operations) and stores them, so the forms
offer them by full name. Until they are loaded the forms take codes (`US`, `en`). Either way the preflight asks
Google for each one again before anything is created.

No country selected means worldwide: the campaign is created without location targeting, and the preflight checks
that its test campaign has none.

## Fixed rules

- Google Search only; Maximize Clicks with a max CPC cap; presence targeting; text asset automation off.
- Tracking suffix: the same as the rsa repo (`src/config.ts`).
- Budgets and CPC caps are in rupees; the preflight stops a run on an account that is not in INR.
- At most 3 ads per ad group (Google's limit for enabled responsive search ads).
- Google's daily limit is 15,000 operations per developer token, shared with every other tool on it.
  The app does not count operations and has no cap of its own: it uploads until Google refuses a request for the
  daily limit, waits until the time Google gives, and carries on. The Speed page shows when that last happened.

## Run it on Railway

Two services from this repo and one Postgres database, in the same project. Both services use the start command
`npm start`; the `ROLE` variable says which program a service runs.

**Dashboard service** (needs a public domain: Settings > Networking > Generate Domain; health check path `/health`)

| Variable | Value |
| --- | --- |
| `ROLE` | `web` |
| `DATABASE_URL` | Reference to the Postgres service's `DATABASE_URL` |
| `APP_PASSWORD` | The dashboard password (at least 12 characters) |
| `SESSION_SECRET` | Optional. If unset, sign-ins end when the password changes |

**Worker service** (no public domain)

| Variable | Value |
| --- | --- |
| `ROLE` | `worker` |
| `DATABASE_URL` | Reference to the Postgres service's `DATABASE_URL` |
| `ANTHROPIC_API_KEY` | Same key as the rsa services |
| `GOOGLE_ADS_DEVELOPER_TOKEN` | Same as the rsa services |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | The MCC ID |
| `GOOGLE_ADS_CLIENT_ID`, `GOOGLE_ADS_CLIENT_SECRET`, `GOOGLE_ADS_REFRESH_TOKEN` | Same as the rsa services |

Run exactly one worker (one replica): two workers would both act on the same runs.

A pass handles your clicks first (pause, enable), then uploads a run's campaigns for about 45 seconds; while campaigns
are still waiting the next pass follows at once, otherwise a minute later. So the status, Stop and your clicks are
never more than about a minute behind, also during a big upload.

### No cost while there is no work (optional)

By default both services run all the time. To stop paying for them while nothing is happening:

**Worker.** Set both of these on the worker service, together (either one alone is wrong):

1. Variable `EXIT_WHEN_IDLE` = `1`. The worker then exits when a pass changed nothing, no model batch is out and no
   campaign is due within 6 minutes. Every start makes at least one full pass first.
2. Settings > Cron Schedule = `*/5 * * * *`. Railway starts the worker every 5 minutes; a start is skipped while the
   worker is still running.

With only the variable, the worker exits and nothing starts it again. With only the schedule, the worker never exits,
so nothing changes. The cost: after a pause, a click on the dashboard (or a new run) is picked up within about
5 minutes instead of one. While a run is working, the worker stays on and passes once a minute as before.

**Dashboard.** Settings > Deploy > Serverless on. Railway puts it to sleep after about 10 minutes without traffic and
wakes it on the next visit (the first page can be slow or fail once). The dashboard has no background work and its
database connections close after 10 seconds without use, so it can sleep. The setting applies from the next deploy.

**Postgres** stays on.

## Develop

```
npm install
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/postgres npm test   # needs a local Postgres
npm run typecheck
```

The tests use an in-memory Google Ads account and a fake batch client (`test/fakes.ts`); every operation is checked
against the Google Ads API message definitions. They never call Google or Anthropic.

## Buttons on a run (since the redesign)

| Button | What it does |
|---|---|
| Pause campaigns (More menu), Pause / Enable on a row | The dashboard marks the campaigns; the worker changes them in Google Ads on its next pass. |
| Cancel enabling | Shown while an Enable click is waiting for the worker: takes the click back. Nothing is enabled until Enable is pressed again. |
| Stop run / Resume run | A stopped run writes no ad copy and uploads nothing. Pause, enable and the sync still work for what is already in Google Ads. |
| Retry failed | Campaigns that were not created, articles with no ad copy, and ads Google refused in an existing campaign get a fresh set of tries. |
| Duplicate run | Opens New run with the run's settings. |
| Delete run | Only for a run that is stopped or whose uploads are over; the run name must be typed. Either the run alone is forgotten, or its campaigns and budgets are first removed from Google Ads. If the removal fails, nothing is deleted. |

The app's name in the pages is Ads Buddy AI. The repo, the package, the session cookie (`cb`) and the Railway services keep their names.

## Upload speed

- Every run has a speed in campaigns per hour, chosen on the New run form (Gentle about 1,000 ads a day, Steady about 2,000, Full = no speed limit, only Google's daily limit, or Custom). There is no default.
- An account can have a limit in campaigns per hour, shared by every run on the account; runs that share it take turns (the run whose last upload is oldest goes first).
- Up to 60 an hour, campaigns are spaced evenly; above that, a number per minute. The worker passes once a minute, so the real speed is never above the setting and can be slightly below it.
- Everything is seen and changed on the Speed page, also while a run uploads. Google's daily limit is shown there too: reached or not, and when uploads resume.
- The limits cover creating campaigns only. Pause, enable, refresh, delete, late ads and the preflight are not slowed.

## Display path

The model writes two display path parts (15 characters each; letters, digits, hyphens) with the ad copy. A part that does not fit is left out, never cut. An ad Google refuses while it carries a path is sent once more without it.

## Main keyword first, the rest in reserve

A choice on the New run form ("Keywords"), per run. New runs only; a run keeps the choice it was started with.

- **All keywords with the campaign** (as before): every keyword of an article goes up with its campaign.
- **Main keyword first, the rest in reserve**: a campaign is created with one keyword per article, the first in
  its Keyword cell (if Google rejects that one, the article's next keyword is used). The other keywords are kept.

When the reserve is added:

- On its own, only while **no run has a campaign left to create**. A campaign that waits for anything counts:
  its turn, a speed limit, Google's daily limit, your approval, "Upload rest", a stopped run, a run whose
  campaigns are not laid out yet. A campaign that failed for good (3 tries; "Retry failed" brings it back) does
  not count, and neither does a run being deleted.
- Oldest run first, campaign by campaign. One request per campaign: all of its reserve is added or none.
  The keywords already in the campaign are read first, so nothing is added twice.
- Until Google refuses for the daily limit; then it waits like everything else and carries on.
- "Add reserve keywords now" on a run adds that run's reserve without waiting for other runs (its own
  campaigns still go first). "Back to automatic" undoes it for what is not added yet.
- A stopped run adds nothing. A reserve keyword Google rejects is left out with the reason, in the report's
  last column ("Reserve keywords"). A run is not done while it has reserve keywords to add.

## Bids: change bids, pause or turn on ads by URL

The **Bids** page takes a file of URLs (from the revenue team) for one account. A job goes through four steps;
nothing reaches Google Ads before step 3.

1. **The account is read** by the worker: which ad shows which URL, and where that ad's bid lives. Two queries
   (2 of Google's daily operations) however many ads the account has. The result is stored per account
   (`url_map`) and replaced at every read. Read an account again at any time on the Bids page ("Read again", or
   "Read this account" for one no job has used); a job that waits for you can have its preview redone.
2. **Preview.** The file's URLs are matched and every change is listed. A URL is compared with the ads' final
   URLs ignoring http/https, "www.", a final "/" and anything after "?"; letter case in the path matters.
3. **You press Apply.** Flagged changes need Apply or Skip from you first.
4. **The worker makes the changes** (one operation each, plus 1 to 3 queries to read the live values first)
   and logs each one. The log can be downloaded and outlives its job.

File formats (CSV, other columns are ignored):

- Bid changes: `Final URL, Current bid, New bid`. Bids as plain numbers in the account's currency.
- Pause list and turn-on list: `Final URL`.

Where a bid is changed:

- Search campaigns only: a Display campaign is left alone by a bid file and listed.
- Maximize Clicks campaign: the campaign's maximum CPC bid limit.
- Manual CPC campaign: the ad group's default bid.
- Left alone and listed with the reason: other bid strategies, a shared (portfolio) strategy, a Maximize
  Clicks campaign without a limit, a Manual CPC ad group without a default bid, a URL no ad shows.

You are asked (Apply or Skip per change) when:

- other URLs with an enabled ad share the bid (the change moves them too);
- the file's current bid is not the bid in Google Ads;
- the file gives different new bids for URLs under one bid (you pick the bid);
- a URL is in more than one place in the account;
- keywords of a Manual CPC ad group have a bid of their own (the change does not touch those).

At once or in steps, chosen per job and separately for bids going up and going down:

- In steps: each step changes the bid by at most the percentage you set (default 20%) of the bid at that
  moment, with the days you set between steps (default 2). 2 to 5 at 20% is 2.40, 2.88, 3.46, 4.15, 4.98, 5.00.
- Before every step the live bid is read. If it is not the bid this tool last set, the change stops and is
  flagged; nothing is overwritten.
- A newer job for the same campaign or ad group replaces the older one that is still on its way and carries
  on from the bid it had reached.

Pause and turn on:

- The ad of the URL is paused. The campaign's only ad: the campaign is paused instead, the ad is left as it
  is. Every ad of a campaign on the list: the ads and the campaign are paused.
- What is already paused is left alone and not remembered as paused by this tool.
- Turn on: the URL's ad is enabled if it is paused, and its campaign if that is paused, whoever paused them.
  One URL of a fully paused campaign turns on its ad and the campaign; the other ads stay paused. You are
  asked first when turning on a campaign would bring back other URLs whose ads are enabled. A paused ad
  group is reported and not touched.
