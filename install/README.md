# DSH Fleet: installing the agent on a machine

The **agent** (`dsh-fleet-agent`) is a Cordis plugin that runs inside a DSH host (DSH Desktop or
`dsh web`) and dials **out** to the hub over the tailnet (`wss://fleet.tailnet.ts.net:8460/agent`).
Nothing listens on the enrolled machine. It needs two things on disk:

| Path | What |
|---|---|
| `$DSH_HOME/fleet-agent.json` | `{"hubUrl","token","label","machineId"}`, the machine credential (mode 600 / current-user ACL) |
| the profile's dependencies | the `dsh-fleet-agent` package, installed with `dsh plugin --profile <desktop|web> add …` |

`DSH_HOME` is `~/.dsh` (Windows `%USERPROFILE%\.dsh`) unless the `DSH_HOME` environment variable is set.
The agent logs to `$DSH_HOME/fleet-agent.log`.

## 1. Enroll the machine on the hub

Fleet UI → **Machines → Add machine** (or `POST /api/v1/machines`). The hub shows a short-lived
**enroll code** and two one-liners. The code is a capability: anyone holding it can fetch this machine's
token until it expires, so paste it only into the target machine.

## 2. Run the installer

### macOS (DSH Desktop)

1. Install DSH Desktop, **open it once** (that initializes `~/.dsh/profiles/desktop`).
2. Make sure the `dsh` command exists: DSH Desktop → application menu → **Manage dsh Command…** → Install
   (installs `/usr/local/bin/dsh`, the Desktop-bundled CLI; an npm-installed `dsh` cannot manage the
   desktop profile).
3. Run the one-liner from the hub in Terminal:

   ```sh
   curl -fsSL https://fleet.tailnet.ts.net:8460/install/<code>/install.sh | bash
   ```

   The script asks you to **fully quit** DSH Desktop (⌘Q, not just closing the window) if it is running,
   installs the plugin, then asks you to reopen Desktop and waits up to 120 s for the hub to see it.

### Windows (DSH Desktop)

1. Install DSH Desktop, open it once, then use **Manage dsh Command…** → Install (adds `dsh` to your
   user PATH). Open a **new** PowerShell window afterwards so the PATH change is visible.
2. Fully quit DSH Desktop (tray icon → Quit). The script checks and waits if it is still running.
3. Run in PowerShell (5.1 or 7; no admin needed):

   ```powershell
   irm https://fleet.tailnet.ts.net:8460/install/<code>/install.ps1 | iex
   ```

   If script execution is blocked by policy, `irm … | iex` still works because nothing is saved as a
   `.ps1` first. To pass options, use the scriptblock form:
   `& ([scriptblock]::Create((irm <url>))) -Profile web -NoVerify`.

### Linux (or any machine running `dsh web`)

```sh
curl -fsSL https://fleet.tailnet.ts.net:8460/install/<code>/install.sh | FLEET_PROFILE=web bash
```

Then restart `dsh web` (for a systemd user unit: `systemctl --user restart dsh-web`, started from a
terminal, **not** from inside a DSH session, because restarting the host from its own process tree kills
that session). `dsh plugin` needs `pnpm` on PATH (`npm install -g pnpm`).

**The hub machine:** its `dsh web` is live and hosts the hub operator's own sessions. The
script detects that it is running on the hub's host (hostname matches the hub URL) and only stages the
config and tarball; it does **not** run `dsh plugin` there. The operator installs it by hand (see §4),
and the hub dials `ws://127.0.0.1:8460` for that agent. `FLEET_ALLOW_HUB_HOST=1` overrides the guard.

### Options (both scripts)

| sh | ps1 | meaning |
|---|---|---|
| `--profile desktop|web` / `FLEET_PROFILE` | `-Profile` / `$env:FLEET_PROFILE` | which DSH profile; default is `desktop` when `profiles/desktop/package.json` exists, else `web` |
| `--uninstall` | `-Uninstall` | remove the plugin and delete `fleet-agent.json` |
| `--no-verify` | `-NoVerify` | skip the 120 s connection check |
| `--yes` / `FLEET_YES=1` | `-Yes` / `$env:FLEET_YES=1` | don't ask before installing into a running `dsh web` |

Exit codes: 0 ok, 1 error, 2 usage, 3 needs a user action (quit Desktop, install `dsh`, …),
4 installed but the hub did not see the machine within 120 s. Under `irm | iex` the PowerShell
script never calls `exit` (that would close your window); check `$LASTEXITCODE`.

**Re-running is safe and is how you upgrade or rotate.** Each run downloads a fresh `fleet-agent.json`
and the current agent tarball to the stable path `$DSH_HOME/fleet/dsh-fleet-agent.tgz`, and re-adds it
(pnpm replaces the installed copy).

**Automatic updates (agent 0.3.0+).** The installed package is a small loader plus a hot-swappable
runtime. From 0.3.0 on, the hub pushes new runtimes over the existing agent socket and the loader swaps
them in with no reinstall and no DSH restart; **Settings → Machines → <machine> → Update now** forces
one. Machines still on an older agent need this installer **once**; after that they update themselves. To rotate a token, issue a new enroll code on the machine page
(`POST /api/v1/machines/{m}/enroll`) and re-run with the new one-liner. A copy of the script is saved at
`$DSH_HOME/fleet/install.sh` (`install.ps1`) for uninstalling after the code has expired.

The scripts never print the token.

## 3. What the scripts do (for review)

1. Resolve `DSH_HOME`, pick the profile.
2. Desktop only: require `profiles/desktop/package.json` (Desktop opened once) and a Desktop-bundled
   `dsh` (`/usr/local/bin/dsh`, the app bundle's `Contents/Resources/runtime/cli/bin/dsh`, or on Windows
   `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd` / PATH).
3. `GET /install/<code>/config.json` → `$DSH_HOME/fleet-agent.json` (written to a temp file, permissions
   restricted **before** the secret is written, then renamed; Windows: `icacls /inheritance:r /grant:r <your SID>:(F)`).
4. `GET /install/<code>/agent.tgz` → `$DSH_HOME/fleet/dsh-fleet-agent.tgz` (gzip checked).
5. Desktop: wait until no `DeepSeek Harness` process is left.
6. `dsh plugin --profile <p> add file:$DSH_HOME/fleet/dsh-fleet-agent.tgz`. DSH adds the package to
   `dsh.profile.bundles` because it declares `dsh.bundle.patch`; its `cordis.patch.yml` inserts the
   `dsh-fleet-agent` row.
7. Report whether the optional Cursor CLI is present and logged in (yes/no only).
8. Ask you to reopen Desktop / restart `dsh web`, then poll `GET /install/<code>/status` for 120 s.

## 4. Manual install (when the scripts can't be used)

1. **Config.** Download the config with the enroll code and save it as `$DSH_HOME/fleet-agent.json`:

   ```sh
   umask 077; curl -fsSL https://fleet.tailnet.ts.net:8460/install/<code>/config.json -o ~/.dsh/fleet-agent.json
   chmod 600 ~/.dsh/fleet-agent.json
   ```
   ```powershell
   $f = "$env:USERPROFILE\.dsh\fleet-agent.json"
   New-Item -ItemType File -Force $f | Out-Null; icacls $f /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
   (Invoke-WebRequest -UseBasicParsing https://fleet.tailnet.ts.net:8460/install/<code>/config.json).Content | Set-Content -NoNewline -Encoding ascii $f
   ```
   Or copy the JSON from the hub's machine page (**Manual install**) into that file. It must contain
   at least `hubUrl` (`wss://fleet.tailnet.ts.net:8460`, or `ws://127.0.0.1:8460` on the hub machine itself) and `token`.

2. **Package.** Download `https://fleet.tailnet.ts.net:8460/install/<code>/agent.tgz` (or run
   `npm pack` in the repo's `agent/` directory), keep it at a stable path, and pick one:

   - **CLI:** fully quit DSH Desktop, then
     `dsh plugin --profile desktop add "file:$HOME/.dsh/fleet/dsh-fleet-agent.tgz"`
     (Windows: `dsh plugin --profile desktop add "file:C:/Users/<you>/.dsh/fleet/dsh-fleet-agent.tgz"`);
     for `dsh web`: `dsh plugin --profile web add "file:…"`. A directory path (`file:/path/to/agent`) works too.
   - **Desktop UI:** Settings → **Plugins** → install a package; give it the tarball path / package spec.
   - **`dsh web` without pnpm (e.g. on the hub host):** add a row to `$DSH_HOME/profiles/web/cordis.patch.yml`
     pointing at the module on disk:

     ```yaml
     - insert:
         - id: dsh-fleet-agent
           name: /path/to/dsh-fleet/agent/index.mjs
     ```

     If your web profile has `patchReload: live`, so this edit loads the row into the running host
     without a restart (reloads are silent: confirm by watching `~/.dsh/fleet-agent.log` and the hub's
     machine list, not the journal). Check the patch with `dsh --profile web --dump-config` first; plain
     YAML validators reject these files' `!!js` tags.

3. Reopen DSH Desktop / restart `dsh web` (not needed for the live-reload route). The machine turns
   online on the hub within a few seconds.

## 5. Troubleshooting

| Symptom | Check |
|---|---|
| Hub machine page says **offline** | `$DSH_HOME/fleet-agent.log`. `starting; hub …` means the plugin loaded; `connected to hub as m_…` means it worked; `hub link closed 1006` repeating means it cannot reach the hub; `hub rejected this agent: …` means the token is wrong or rotated (it then waits 5 min; re-enroll and re-run the installer). |
| No `fleet-agent.log` at all | The plugin never loaded: the host was not restarted, or the package is not in the profile. Look for `dsh-fleet-agent` in `$DSH_HOME/profiles/<p>/package.json` (both `dependencies` and `dsh.profile.bundles`). |
| `not configured: need hubUrl and token` in the log | `fleet-agent.json` is missing or invalid, or `DSH_HOME` differs between your shell and the app. |
| `this runtime has no global WebSocket` | The host's Node is too old (needs Node 22+; DSH ships 24). |
| Can't reach the hub | `tailscale status` (this machine is logged in to the tailnet?), `tailscale ping <hub-host>`, `curl -I https://fleet.tailnet.ts.net:8460/`. A TLS error usually means a stale MagicDNS name; it should be a valid Let's Encrypt cert. |
| `profile "desktop" is managed exclusively by the Electron application` | You ran the npm-installed `dsh`. Use the Desktop-bundled one (**Manage dsh Command…** → Install; on macOS `/usr/local/bin/dsh`). |
| `Open DeepSeek Harness Desktop once …` | Desktop hasn't initialized its profile yet: open it once, quit it fully, re-run. |
| `pnpm was not found` | `npm install -g pnpm` (or `corepack enable pnpm`). |
| `… is incompatible with dsh …` | The DSH version's plugin compatibility gate refused the package; follow the printed `dsh plugin … allow-version … --accept-risk` line only if you accept the risk, or update the hub's agent package. |
| Windows **Manage dsh Command…** fails with "Command-manager process failed" | A `%USERPROFILE%\package.json` with `"type": "commonjs"` breaks the worker (upstream discussion #10452); remove that line and retry. |
| Desktop "still running" after you quit | A stale background host process can linger: end every `DeepSeek Harness` process (Activity Monitor / Task Manager) and press Enter again. |
| Enroll code rejected (404) | Codes are short-lived; issue a new one on the machine page. |

## 6. Uninstall

```sh
bash ~/.dsh/fleet/install.sh --uninstall           # saved copy, no hub needed
# or: curl -fsSL https://…/install/<code>/install.sh | bash -s -- --uninstall
```
```powershell
& "$env:USERPROFILE\.dsh\fleet\install.ps1" -Uninstall
# if the execution policy blocks saved scripts:
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.dsh\fleet\install.ps1" -Uninstall
```

This runs `dsh plugin --profile <p> remove dsh-fleet-agent` (after waiting for Desktop to quit),
deletes `fleet-agent.json` and `$DSH_HOME/fleet/`, and keeps the log. Manual equivalent: quit Desktop,
`dsh plugin --profile desktop remove dsh-fleet-agent`, delete `$DSH_HOME/fleet-agent.json`. For a
cordis.patch.yml install, delete the `dsh-fleet-agent` row instead. Then **delete the machine on the hub**
so its token is revoked.

## 7. Cursor

The fleet controls two different kinds of Cursor agents:

- **Local Cursor CLI chats (per machine, through the fleet agent).** If `cursor-agent` is installed and
  logged in on a machine, the agent lists that machine's CLI chats (`~/.cursor/chats`), shows their
  transcripts, and starts or continues runs (`cursor-agent -p … --output-format stream-json`) from the
  fleet UI. It is optional; the installers only report whether it is present and logged in (yes/no).
  Install it with `curl https://cursor.com/install -fsS | bash` (macOS/Linux) or
  `irm 'https://cursor.com/install?win32=true' | iex` (Windows), then `cursor-agent login`. The agent
  looks for it on the DSH host's PATH and in `~/.local/bin` (Windows: PATH and `%LOCALAPPDATA%\cursor-agent`);
  a DSH host started by systemd or the Desktop app may have a smaller PATH than your shell.
- **Cursor Cloud Agents (account-wide, through the hub).** These run in Cursor's cloud, so no machine
  install is involved. Create an API key at <https://cursor.com/dashboard/api> and enter it in the fleet
  UI's **Settings** (stored write-only on the hub; only a hint is shown back). The hub then lists, follows,
  creates and steers your cloud agents, **including the ones Grok Bot spawns**, because those run in
  the same Cursor account.

## Files here

| File | Purpose |
|---|---|
| `install.sh.tmpl` | macOS/Linux installer; the hub substitutes `__HUB_HTTP__`, `__HUB_WS__`, `__CODE__`, `__LABEL__` |
| `install.ps1.tmpl` | Windows installer, same placeholders |
| `grok-bot/` | wiring an xAI Grok Bot routine as a fleet worker |
