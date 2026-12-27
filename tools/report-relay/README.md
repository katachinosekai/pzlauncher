# Report relay

Cloudflare Worker that receives "Report a problem" submissions and files them as issues in the private repo katachinosekai/bug-reports. One relay and one repo for all apps: each report carries an `app` field that must be in `APPS` in worker.js (now `pzlauncher`, `hidrelay`); issues get the label `app:<app>` and a `[<app>]` title prefix, logs go to `reports/<app>/<date>/<id>.zip`. The GitHub token lives only in the Worker, never in the apps.

| App | Label | Report types | Logs path |
|---|---|---|---|
| `pzlauncher` | `app:pzlauncher` (+ `crash`) | problem report | `reports/pzlauncher/<date>/<id>.zip` |
| `hidrelay` | `app:hidrelay` (+ `crash`, `rim-capture`) | problem report, `rim-capture` | `reports/hidrelay/<date>/<id>.zip`, `reports/hidrelay/rim-captures/<date>/<id>.json` |

### Report type `rim-capture` (hidrelay only)

Form fields `app=hidrelay`, `type=rim-capture`, `payload=<JSON text>` (other fields are ignored; no attachments). The whole request must be at most 64 KiB (hidrelay requests are capped at 64 KiB before parsing, via the `X-Report-Client` header). The payload is validated strictly in `rim-capture.js`: at most 16 KiB, schema `hidrelay-rim-capture/1`, exactly the keys `schema, hidrelay_version, os, base{model, usb_revision, firmware_number}, rim{model, code, detection_rule}, report_90, idle_input_01, decoded, note`; `report_90` is 482 lowercase hex characters of report 0x90; `rim.model` is one of GTS, FX, FX Pro, GTC, GT Neo, Neo X, GT1, GT4, unknown; note at most 500 characters; anything that looks like a serial, path, email, hostname or IP is rejected (400). The validated JSON is committed to `reports/hidrelay/rim-captures/<date>/<id>.json` and an issue `[hidrelay] rim capture: <model>` is filed with labels `app:hidrelay` and `rim-capture`, body starting `App: hidrelay`. The note is rendered in a fenced code block with control, bidi and zero-width characters stripped and @-mentions and #-references neutralised (a zero-width joiner is inserted). The same rate limits apply. Tests: `node --test tools/report-relay/worker.test.mjs` (mocked KV and GitHub, no network).

To add an app (e.g. Quill): add its name to `APPS`, `npx wrangler deploy`, and have the app POST the same multipart form (doing, happened, version, os, app, optional crash=1, optional logs.zip) to the relay URL.

Limits and hardening:
- 3 reports per IP per hour (IPv6 keyed per /64; IPs are stored only as salted hashes, for 2 hours). Daily budgets per app: pzlauncher 50, hidrelay 30 (`DAILY` in worker.js). The daily budget is charged only after a report passed validation; invalid requests cost only the per-IP hourly count.
- hidrelay must send the header `X-Report-Client: hidrelay` (forces a CORS preflight, so browser pages cannot submit for visitors). pzlauncher needs no header; if one is sent it must equal `app`.
- Text fields capped at 4000 characters. Control, bidi and zero-width characters are stripped, `@` and `#<word>` get a zero-width joiner after them. `version` and `os` are placed in inline code with backticks and newlines removed.
- Logs: zip at most 5 MiB, checked for the local header, an end-of-central-directory record, a consistent central directory and a sane entry count. hidrelay may not upload logs (400). Logs are committed to `reports/<app>/<date>/<id>.zip` and linked from the issue.
- Fails closed with 500 `relay not configured` if `SALT` or `GITHUB_TOKEN` is unset. GitHub errors give a static 502; if the issue fails after the file was stored, the file is deleted again (best effort).

## Setup (once)

1. Create a private repo for reports (done 2026-11-20: katachinosekai/bug-reports, first named pzlauncher-reports).
2. Create a fine-grained GitHub token limited to that repo with Contents: read/write and Issues: read/write.
3. `npx wrangler kv namespace create RL` and put the id into `wrangler.toml`; set `REPO` there.
4. `npx wrangler secret put GITHUB_TOKEN` and `npx wrangler secret put SALT` (any long random string).
5. `npx wrangler deploy`, note the `https://...workers.dev` URL.
6. The relay URL is the default of `report.RelayURL` in internal/report/report.go (workers.dev subdomain `katachinosekai` registered 2026-11-21); `scripts/release.sh` refuses binaries without it.

Done 2026-11-21: Cloudflare account of the user, KV `RL` (id in wrangler.toml), secrets GITHUB_TOKEN (fine-grained, only bug-reports, Contents + Issues read/write; not stored anywhere else) and SALT. Dev builds send to the same relay.
