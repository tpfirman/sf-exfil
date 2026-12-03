# seed-org

Apex that fills a **non-production** org with synthetic, linked data so sf-exfil has something realistic to export. It refuses to run unless the org is a sandbox, scratch org or Developer Edition.

## What it creates

Per account (defaults, all adjustable through `SfxSeedData.Options`):

| Object | Count | Notes |
|---|---|---|
| Account | 1 | ~20% are children of another account; billing/shipping addresses with geolocation |
| Contact | 3 | `ReportsTo` chains; emails `@seed.example.com` |
| Opportunity | 2 | random stage; half the open ones move a stage on, so `OpportunityHistory` has rows |
| OpportunityLineItem | 2 per opp | from 10 seed products in the standard price book |
| OpportunityContactRole, Event | 1 per opp | |
| Case, CaseComment | 2, 1 per case | some parent/child cases |
| Lead | 2 | not converted |
| Task | 1 per contact and lead | |
| CampaignMember | 1 per lead + 1 contact | only if the running user is a Marketing User |
| Asset | 1 | |
| Contract | every 3rd account | Draft |
| Files | per account | a ContentVersion on the account (every 4th has 2 versions, every 5th is also linked to a contact), a ContentNote on the first opportunity (needs Notes, see below), and an Attachment on the first case of every 2nd account |

ContentNote only exists when Notes is turned on (**Setup > Notes Settings > Enable Notes**). Without it the seed skips notes and logs a warning. Turn it on if you want to test the export of notes (`SNOTE` files saved as `.html`).

Shared setup, created once: 10 `Product2` with price book entries, and 6 Campaigns in a hierarchy.

Text fields deliberately include quotes, commas, newlines and non-ASCII characters to exercise the writers.

## Storage

Developer Edition orgs have **5 MB** of data storage, and most records count as 2 KB. With the defaults that's about 60 KB per account, so keep to **around 70 accounts**. A Developer sandbox (200 MB) or scratch org takes a few thousand. `run()` checks free storage first and refuses if the run would use more than 90% of it.

That also means a Developer Edition org can't reach the 50k records that make the planner choose Bulk 2.0. Use a sandbox for that.

## Usage

From this directory:

```sh
sf project deploy start --source-dir force-app --target-org sfx-dev
sf apex run --file scripts/seed.apex --target-org sfx-dev      # edit o.accounts first
sf data query --file scripts/status.soql --target-org sfx-dev  # watch the batch
sf apex run --file scripts/cleanup.apex --target-org sfx-dev   # remove it all again
```

`SfxSeedData.runNow(options)` does the same in a single transaction for small volumes. To run the Apex tests on deploy, add `--test-level RunSpecifiedTests --tests SfxSeedDataTest`.

## Cleanup and validation rules

Cleanup skips any record it can't delete, logs why (`could not delete …`), and ends by logging the seed records that remain. `SfxSeedCleanup.remaining()` returns the same counts.

Opportunities are deleted before accounts, because Salesforce won't delete an account that has Closed Won opportunities. Deleting opportunities changes the roll-up fields on their account, so any Account validation rule based on such a roll-up runs again and can block the delete. The Trailhead `Minimum_Spending_Validation` rule on `Support_tier__c` is one example. In an org with such a rule, deactivate it before running cleanup.

## Markers (used by cleanup)

- `Account.AccountNumber` starts with `SFXSEED-` (children are found through their account)
- Lead emails end with `@seed.example.com`
- Campaign names and file titles start with `SFX Seed - `
- `Product2.ProductCode` starts with `SFXSEED-`
