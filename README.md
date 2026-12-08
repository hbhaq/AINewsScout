# AINews Scout

Web app that pulls **AI News newsletters from a dedicated inbox**, extracts **Genie probe candidates** with OpenAI, and lets people review, categorise, mark, and search them.

Firebase Hosting serves the React frontend. Firebase Authentication handles Google sign-in, and Cloud Firestore stores newsletters, review edits, research context and search results. The Spark deployment can be set up with an empty database. Once an external Python runner has Gmail and OpenAI credentials, it can process requests from Firestore. This deployment has no Railway service or database dependency.

## Roles

| Role | Can do |
| --- | --- |
| Viewer | Browse candidates, marked items and past searches. Request AI searches when processing is available. |
| Analyst | Mark, comment, categorise, sync, extract and keep search hits. |
| Admin | Manage categories and research context. Read model logs. |

Users sign in with Google, then enter a Viewer, Analyst, or Admin token. Firestore validates the token against a private verifier and binds the role to that Google sign-in session.

In **Admin → User access**, an admin can assign Viewer, Analyst, or Admin to a verified Google email or revoke the account's app access. An assigned account can use only the token for its assigned role. Users without an email assignment can still enter any valid role token they have been given. Revoking an assignment blocks that email from using shared tokens until an admin reassigns a role. Admins should share the matching token privately.

## Deploy on Firebase Spark

The public frontend is at [ainewsscout.web.app](https://ainewsscout.web.app). Its default Firestore database is in the United States Central multi-region (`nam5`).

1. Create the target Firebase project on Spark. Register a Firebase Web app, enable Google sign-in, and create the default Firestore Standard database in production mode. Record the database region.
2. Install Node.js 24 LTS and the Firebase CLI. Copy `frontend/.env.firebase.example` to `frontend/.env.firebase.local` and enter the public Web app configuration. For production, set `VITE_FIREBASE_AUTH_DOMAIN` to `ainewsscout.web.app`. Firebase Authentication authorizes this domain and the Google OAuth client accepts `https://ainewsscout.web.app/__/auth/handler`.
3. Authenticate the CLI and deploy Hosting and Firestore from the repository root. The production Hosting target is already mapped to `ainewsscout` in `.firebaserc`. For a separate project, run `firebase target:apply hosting scout "$SCOUT_HOSTING_SITE" --project "$SCOUT_FIREBASE_PROJECT"` with that project's Hosting site ID before deploying.

   ```bash
   npm --prefix frontend ci
   firebase login
   firebase deploy --only firestore:rules,firestore:indexes,hosting --project "$SCOUT_FIREBASE_PROJECT"
   ```

4. With authorized Application Default Credentials, issue the role tokens into a private directory outside the repository. Share each token only with people authorized for its role.

   ```bash
   python -m migration.admin --project "$SCOUT_FIREBASE_PROJECT" --token-file /private/path/ainewsscout-role-tokens.json
   ```

   The command stores digests in Firestore and creates the credentials file with permissions `0600`. Reusing the file publishes the same tokens. To rotate a token, issue replacements to a new file, then remove the old token verifier from `roleTokens` once the replacement is ready.

   To keep the original Railway role tokens, use `--token-env /private/path/worker.env` in place of `--token-file`. The command reads `VIEWER_TOKEN`, `ANALYST_TOKEN`, and `ADMIN_TOKEN` and registers their digests. Users enter the same tokens after Google sign-in.

Keep fixture data in a demo or separate test project. The new project can display an empty queue until its first newsletter sync.

## Local verification

Use Java 21 or later for the Firestore emulator, and run these commands with the repository Python virtual environment active.

```bash
uv sync --locked
uv pip install -r migration/requirements.txt
npm --prefix frontend ci
npm --prefix frontend test
python -m pytest -q
npm --prefix frontend run build:emulator
firebase emulators:exec --project demo-ainewsscout --only auth,firestore,hosting \
  'python -m migration.seed_fixtures --project demo-ainewsscout && node migration/firestore_smoke.mjs && python -m migration.worker_smoke'
```

For an interactive test, run `firebase emulators:start --project demo-ainewsscout` and open [http://127.0.0.1:5000](http://127.0.0.1:5000). Use `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080` when seeding fixtures. The smoke tests sign in mock Google users and redeem emulator-only fixture tokens.

The workflow tests cover explicit filter submission, older results beyond the first page, marking and comments, category creation, and saved AI searches. The worker smoke test uses simulated IMAP and OpenAI responses against the Firebase emulators. Before a product release, verify live inbox sync, extraction, AI Search, and the recurring worker using the configured Firebase project and a controlled newsletter.

## Enable scheduled processing later

Give the selected Python runner a project-scoped service identity authorized to read Firebase Auth user records and read and write Firestore. Install the Python dependencies above. Put `OPENAI_API_KEY`, `IMAP_USER`, the Gmail app password as `IMAP_PASSWORD`, and the authorized forwarding addresses as `IMAP_ALLOWED_FROM` in the runner's secret store.

Run `python -m migration.worker --project "$SCOUT_FIREBASE_PROJECT" --schedule-sync` on a recurring schedule on that runner. Each invocation polls Firestore. The first invocation on or after the configured hour in Asia/Karachi queues one inbox sync for that day. The default is 6:00 a.m. Pakistan time (01:00 UTC). If processing is unavailable, users can still sign in, browse data and edit shared review fields according to their role.

Check runner logs, `workerState/inbox` and `workerUsage` after the first controlled run. The chosen runner interval determines how long a manual request can remain queued.

### GitHub Actions on Firebase Spark

The [Firebase worker workflow](.github/workflows/firebase-worker.yml) is scheduled every five minutes on standard GitHub-hosted Linux runners. An active worker polls the queue for up to three minutes of idle time, then exits. It takes successive search batches from the queue in the same run as time permits. Each completed batch is saved, so a later run can continue a search after an interruption or at the end of the worker's time window. GitHub may delay scheduled runs. Standard hosted runners are free for this public repository. OpenAI API usage is billed separately.

Add `FIREBASE_WORKER_CREDENTIALS`, `IMAP_USER`, `IMAP_PASSWORD`, `IMAP_ALLOWED_FROM`, and `OPENAI_API_KEY` as repository Actions secrets. Use a dedicated Firebase service account JSON with `roles/datastore.user` and `roles/firebaseauth.viewer`. The worker uses these roles to process Firestore jobs and validate the requesting Firebase Auth account. Optional repository variables `OPENAI_MODEL` and `OPENAI_REASONING_EFFORT` select the model configuration.

After the workflow is on the repository's default branch, run it manually and confirm it picks up a test request. To enable the daily pull, set `SCOUT_DAILY_SYNC_ENABLED` to `true` after pausing the old Railway schedule. The first available workflow run at or after `IMAP_SYNC_HOUR` queues one daily sync per UTC calendar date. The default is 6:00 a.m. UTC (11:00 a.m. Islamabad time). GitHub Actions also schedules follow-up runs at 6:11 and 6:26 a.m. UTC and at 12:17 and 12:37 a.m. Pacific time, after the usual Firestore Spark quota reset. The regular queue polls can also catch up if an earlier run was delayed or failed before it could queue the sync.

### Start AI Search and inbox sync on demand

The optional Cloudflare Worker in `dispatch/` asks GitHub to start the Firebase worker as soon as a user queues an AI Search or clicks **Sync inbox now**. It verifies the specific request with the user's Firebase session and Firestore Rules. It sends GitHub only a workflow dispatch and uses no Firestore service credential. Scheduled polling remains the fallback.

Cloudflare also requests the same fork workflow at 6:00 a.m. UTC, with catch-up attempts at 8:20 and 8:40 a.m. UTC. These runs show their scheduled time in GitHub Actions. The worker uses one daily inbox job per UTC date across both schedulers.

1. Register a private GitHub App with **Actions** read and write access and install it on only the worker repository. Configure `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY` as Cloudflare Worker secrets. The PEM key needs the PKCS#8 format. Convert a downloaded key privately with `openssl pkcs8 -topk8 -nocrypt` if needed.
2. Deploy `dispatch/wrangler.toml` on Cloudflare Workers Free. Set `VITE_SEARCH_DISPATCH_URL` to that Worker's HTTPS origin when building Firebase Hosting. Keep the GitHub App key on the dispatcher.
3. Set `SCOUT_WORKER_ENABLED` to `true` in the worker repository to enable scheduled runs. Set `SCOUT_DAILY_SYNC_ENABLED` to `true` in only one worker repository. Verify a normal search is picked up by the GitHub App dispatch before retiring the previous workflow.

## Back up and restore Firestore on Spark

The snapshot command uses regular Firestore reads at one server-provided timestamp. It preserves document IDs, typed values and nested collections. The snapshot covers Firestore documents. Keep the matching rules and indexes from Git and maintain Firebase Authentication accounts, OAuth configuration and worker secrets separately.

Use authorized Google Application Default Credentials and a private directory outside the repository. The snapshot contains production data and app access records. Store the file and its SHA-256 privately.

```bash
python -m migration.firestore_snapshot backup /private/path/scout.json.gz --project "$SCOUT_FIREBASE_PROJECT"
python -m migration.firestore_snapshot verify /private/path/scout.json.gz
python -m migration.firestore_snapshot restore /private/path/scout.json.gz --project "$SCOUT_FIREBASE_PROJECT"
```

The last command previews the restore. For recovery, verify the saved SHA-256, pause the worker, keep users out of the app during the restore and take a pre-restore snapshot if the database is available. Add `--apply` to write back to the source project. The restore replaces each document in the snapshot and leaves newer documents with other IDs in place. Review those separately if you need the database to match the snapshot exactly. Check the restored queue before resuming the worker. The commands use the project's daily read and write quotas. If a restore stops partway, use the last printed `--start` checkpoint once quota is available. Repeating a committed batch overwrites those documents with the same values.

The [Private Firestore backup workflow](.github/workflows/firestore-backup.yml) runs on Saturdays at 2 p.m. Islamabad time when `SCOUT_DRIVE_BACKUP_ENABLED` is `true`. It uses the existing `FIREBASE_WORKER_CREDENTIALS` for Firestore reads and uploads directly from a temporary directory on the GitHub runner. It checks that Drive returned the intended parent folder, file size and SHA-256 for both uploads.

Authorize the approved folder using a Google OAuth client with offline access and the [Drive file scope and folder picker](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker). Select only the backup folder. Use a production or internal OAuth client so its authorization is suitable for weekly runs. Store the folder ID as the Actions secret `SCOUT_BACKUP_DRIVE_FOLDER_ID` and the authorized-user JSON containing `client_id`, `client_secret` and `refresh_token` as `SCOUT_BACKUP_DRIVE_OAUTH`. Run the workflow manually and confirm both files in Drive before enabling the schedule.

## Release history

- **December 7, 2026** — Firebase Spark release with explicit search controls, category filters, database-wide totals, Google sign-in with role tokens, inbox sync status and automatic 6 a.m. Islamabad sync with quota-reset retries. The release has a verified private Firestore snapshot for recovery.

## Application

Signed-in admins see four tabs. Viewers and analysts see the first three.

### Important items extracted from emails

Filters for model ranking and marks, category toggles, and unprocessed items. Select **Search** to apply changes to those filters or the date range. Submit the separate keyword form to search the filtered results or, with database-wide search selected, every candidate. Analysts mark Important or Shortlist. The first time either is turned on, an in-app comment box opens. Excerpts keep newsletter links. The email title opens the full Markdown body.

### Review marked items

Important and shortlisted items, with comments and categories. The filter bar stays put while you scroll.

### AI search

Ask a question across newsletters **already in the database**. The default range is the last two weeks, clamped to stored issues. Dates in the future or outside the stored span are rejected. Findings can be added to marked items. Past searches can be reopened. Analysts can cancel running searches.

This search does not contact Gmail. New mail shows up here only after a sync has stored it.

### Admin

Priorities, past probes, related artifacts, the not-useful list, categories and LLM call logs.

A new probe is added from pasted text, a URL, or a PDF — one of those, then Submit. An LLM writes the title and short description. Each probe has an editable date. Probes are listed newest date first. Older probes with no date stay at the bottom until someone fills the date in.
