# AVID adjudication bot

JudgeBot shares a tournament across devices through the Netlify Function and Netlify Database. Open the deployed HTTPS site for shared judging. Open `public/index.html` directly for the standalone, device-only app.

## Start a shared tournament

1. On the administrator laptop, open the deployed site. Choose **Administrator**, then **Set up administrator on this laptop**. Enter the administrator setup code already configured for the site, then choose the laptop's administrator password. If this browser already has an administrator password from the previous release, choose **Connect this laptop**, then enter the setup code and your current administrator password.
2. In **Control Centre**, choose **Upload this laptop’s tournament** and confirm with the administrator password. Use the browser and site address that already hold your tournament, or restore an emergency backup in the app before uploading. An upload replaces the shared tournament after confirmation.
3. Have judges and patrons open the same site and enter the PIN assigned to them. Published official results and the published archive are available without a PIN.

Netlify applies the schema when deploying the app. The **Shared database** card and [connection status](https://avidjudgesystem.netlify.app/api/config) show whether the shared database is available. Deploy previews use a separate database from production. Preview data stays in the preview, so repeat the administrator setup and upload on the live site when you’re ready to use it.

The previous Supabase database is separate. The new connection does not copy Supabase records. If your tournament is only in that database, retrieve a copy before switching systems. Recordings and locally encrypted backups stay on the device that created them.

## Project layout

- `public/index.html` is the deployed app and the standalone HTML file.
- `netlify/functions/api.mjs` handles sign-in, permissions, and sync.
- `db/schema.ts` and `netlify/database/migrations/` define the shared database.
- `avid-judgebot-netlify.zip` is the original distribution archive.
