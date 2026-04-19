# Cinema Year

A single-page app displaying a 365-day curated film watchlist with checkboxes that sync across devices via a private GitHub Gist you own. No backend, no third-party servers — just your browser and GitHub.

---

## One-time setup

### Step 1 — Create a private Gist

1. Go to [gist.github.com](https://gist.github.com)
2. Create a **secret** gist with one file named `state.json`
3. Set the initial contents to `{}`
4. Copy the Gist ID from the URL (the long hash after your username)

### Step 2 — Create a Personal Access Token

1. Go to [github.com/settings/personal-access-tokens](https://github.com/settings/personal-access-tokens)
2. Click **Generate new token → Fine-grained token**
3. Permissions: only **Gists → Read and Write** (nothing else needed)
4. Copy the token — it starts with `github_pat_`

### Step 3 — Connect

Open the app, paste both into the setup card, and click **Connect**. Repeat on each new device — the Gist keeps everything in sync.

---

## Deploy to GitHub Pages

1. Create a new GitHub repo (public or private — Pages works on both with a paid plan)
2. Push all five files (`index.html`, `app.js`, `styles.css`, `movies.json`, `README.md`) to the `main` branch
3. Repo **Settings → Pages → Build and deployment**:
   - Source: **Deploy from a branch**
   - Branch: `main`, folder: `/ (root)`
   - Click **Save**
4. Wait ~1 minute, then visit `https://<username>.github.io/<repo-name>/`
5. Follow the setup card on first load

---

## How data is stored

Your watch state is saved in a `state.json` file inside a private GitHub Gist that belongs to your account. The app reads and writes only that single file via the GitHub API. Nothing is sent to any third-party server.

The token and Gist ID are stored in your browser's `localStorage` — they never leave your device except as an `Authorization` header sent directly to `api.github.com`.

---

## Security note

The Personal Access Token only has **Gist** scope. Even if it were somehow exposed, an attacker could only read/write your gists — nothing else in your GitHub account.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Sync failed" in the header | Check your internet connection. The app will retry automatically when you come back online. |
| "Token invalid" banner | Your PAT may have expired. Generate a new one and use **Settings → Change credentials**. |
| "Gist not found" banner | The Gist ID is wrong or the gist was deleted. Create a new one and reconnect. |
| Checked films not appearing after reload | The Gist may have bad JSON. Open it on gist.github.com and check `state.json` is valid. |
| State lost after import | Use **Settings → Export** first to make a backup before importing. |
