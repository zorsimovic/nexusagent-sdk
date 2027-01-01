# One local stock report per completed UTC day

Use Node.js 22+ on Linux with a private, persistent local filesystem that supports hard links and directory sync. No packages, accounts, agents or network calls are required. The ordinary daily command and its existing output contract are unchanged. This opt-in command does not schedule jobs or send reports.

## Rehearse first

From the SDK root, use the synthetic rehearsal. It creates temporary files, exercises the real local release path and removes its temporary directory.

```sh
node examples/stock-watch/rehearse.mjs
```

| Test | Expected outcome |
| --- | --- |
| 100 units in both exports, C05 missing, 70 units of movement | review / hold |
| Independent count says five, CSV contains four | blocked / hold |
| Same products in a different order | pass / created |
| Retry the successful report | pass / already_released |

## Prepare the evidence

Use one trusted directory per feed, outside your checkout. Configure the exporter to write immutable snapshots for the last two **completed UTC days**. For each day provide YYYY-MM-DD.csv and YYYY-MM-DD.control. Files must be regular and distinct. Use UTF-8, two columns named sku and stock, one unique ID per record, at most 50,000 data rows and 2 MiB per CSV. Finish each export before making its control visible. Keep writer permissions restricted.

Each control file contains one line, at most 512 bytes, with six fields separated by literal tabs. Example layout for the later day of the rehearsal, with the digest shown as a placeholder:

```text
stock-v1	synthetic	2026-12-31	2027-01-01T01:00:00.000Z	4	<64 lowercase hexadecimal characters>
```

1. Format marker stock-v1.
2. Feed name, 1–48 lowercase ASCII letters or digits, with underscores or hyphens after the first character.
3. Date covered by the stock export in UTC.
4. Export completion time in UTC with milliseconds. The default contract requires completion between midnight and 06:00 UTC immediately after that day, inclusive, and never in the future. An exporter outside this window needs a different policy before adoption.
5. Expected number of records from an independent upstream count for that feed and date, excluding headers.
6. SHA-256 from the exporter over the original UTF-8 CSV without a leading BOM, retaining line endings. Deliver this evidence through a trusted channel. Reordering a file requires a matching source digest.

Do not derive the controls from the received copy. Checks catch transfer changes and count disagreements. They cannot authenticate the exporter or prove that a source supplied truthful values, timestamps or counts. If an attacker can replace both files, this is not a trust boundary.

## Preview and release

Choose an absolute directory and one stable feed name. The final two numbers are the maximum gross movement and maximum removed products. Both are required. A value equal to the limit passes.

```sh
node examples/stock-watch/release.mjs /srv/nexus-stock store-1 10 0
node examples/stock-watch/release.mjs /srv/nexus-stock store-1 10 0 --release
```

| Exit | Decision / action | Handling |
| --- | --- | --- |
| 0 | preview / none | No write. This does not check the release directory. |
| 0 | pass / created | One new private report exists. |
| 0 | pass / already_released | Same release already exists. Do nothing. |
| 2 | review / hold | Inspect changed or missing products and gross movement. |
| 1 | blocked / hold | Resolve missing evidence, invalid rows, dates, file access, or a conflicting release. |

Check the exit code, schema, period, decision and action together. Never trigger an external send on exit 0 alone. Treat missing or malformed output as a hold. A transport PASS in the separate MCP example does not approve a stock report.

## Recovery and privacy

The single durable output is releases/FEED-YYYY-MM-DD.json. It is both the report and the deduplication record. It contains aggregate quantities, thresholds, source controls, period, feed, schema and reasons. The CLI summary omits feed, amounts, IDs, paths and digests. Keep the report private. A retry recomputes the check and compares the complete report. Changes to the approved inputs or limits cannot replace an existing report. Investigate any conflict and handle corrections separately. Never delete or move an active receipt to force another release.

A fully written and synced temporary file is linked atomically to the final name without overwriting it. Readers should ignore hidden temporary files. If a crash interrupts cleanup, check the final file before taking further action. A repeat can recognize an already committed report after a crash. No coordination is provided between separate directories, machines or external senders. If a downstream service is added, use the feed and period as its idempotency key and reconcile ambiguous sends before any retry.

## Run the regression and retry tests

```sh
NEXUS_RELEASE_STRESS=1 node --test tests/client.test.mjs examples/reconcile/*.test.mjs examples/stock-watch/*.test.mjs
```

The stress test creates an initial report then performs 10,000 repeat checks in groups of 20. Other tests race 32 attempts and eight independent processes. MCP uses simulated responses and a loopback server only.
