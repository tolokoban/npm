# npm

Self-hosted npm registry for the `@tolokoban/*` packages, served by a small PHP script
at <https://npm.tolokoban.org/>.

- `pnpm add` / `npm install` work as usual, with version ranges (`^1.2.0`) and dist-tags.
- `pnpm publish` / `npm publish` need a token.
- Packages that are not hosted here (for instance the `@tolokoban/*` packages already on
  npmjs.org) are redirected to <https://registry.npmjs.org>, so one scope can live in both places.
  If a package exists in both, the one hosted here wins.
- Published versions cannot be overwritten. The server does not support unpublishing.

## Using the registry in a project

### Installing packages

Add this line to the `.npmrc` file of the project (create the file next to `package.json` if needed):

```ini
@tolokoban:registry=https://npm.tolokoban.org/
```

Then:

```sh
pnpm add @tolokoban/my-lib
```

Only the `@tolokoban/*` packages are requested from this registry. Every other dependency still
comes from npmjs.org. Reading is public, so you don't need a token to install packages.

### Publishing packages

1. The package name must use the scope: `"name": "@tolokoban/my-lib"` in `package.json`.
2. Put the token in your **user** `~/.npmrc` (never commit it):

   ```ini
   //npm.tolokoban.org/:_authToken=YOUR_TOKEN
   ```

3. Make sure the project's `.npmrc` contains the `@tolokoban:registry=…` line (see above).
   You can also add this to `package.json`, so the package can never be published to npmjs.org
   by mistake:

   ```json
   "publishConfig": {
       "registry": "https://npm.tolokoban.org/"
   }
   ```

4. Build, bump the version and publish:

   ```sh
   pnpm version patch   # or minor / major
   pnpm publish         # add --no-git-checks if you're not on a clean main branch
   ```

`files`, `main`, `exports`, `types` and the `prepublishOnly` script work as with npmjs.org.

Other useful commands:

```sh
npm whoami --registry https://npm.tolokoban.org/       # check your token
npm view @tolokoban/my-lib versions                     # list published versions
npm dist-tag add @tolokoban/my-lib@2.0.0-beta.1 beta    # manage dist-tags
```

> **Note:** if a project should keep publishing to npmjs.org, don't put the
> `@tolokoban:registry` line in your user `~/.npmrc`. Keep it in each project's own `.npmrc`.

## Server setup (first time)

### 1. Apache

Two settings are needed in the **virtual host** of `npm.tolokoban.org`.
`AllowEncodedSlashes` has no effect in `.htaccess`.

```apache
<VirtualHost *:443>
    ServerName npm.tolokoban.org
    DocumentRoot /path/to/npm.tolokoban.org

    # Scoped package names are requested as "@tolokoban%2fmy-lib".
    # Without this, Apache answers 404 before PHP is even called.
    AllowEncodedSlashes NoDecode

    <Directory /path/to/npm.tolokoban.org>
        AllowOverride All
    </Directory>
</VirtualHost>
```

The server needs `mod_rewrite` and PHP ≥ 8.1.

On shared hosting (like IONOS / 1&1) you usually can't edit the vhost.
`npm run deploy` checks whether encoded slashes reach PHP and prints a warning if they don't.
In that case, ask your host to set `AllowEncodedSlashes NoDecode` for the domain.
Nothing in `.htaccess` can work around it.

### 2. Token and configuration

```sh
npm run token
```

This prints a random token and its SHA-256 hash.

- Put the **token** in your `~/.npmrc` (see "Publishing packages").
- Copy `www/config.example.php` to `www/config.php` (ignored by git) and put the **hash** in it.
  The server stores only the hash.

You can list more than one user/token in `config.php`. To revoke a token, remove its line and deploy.

### 3. Deployment

The connection settings are in [`deploy.json`](deploy.json):

| Key         | Meaning                                                                 |
| ----------- | ----------------------------------------------------------------------- |
| `url`       | Public URL of the registry, used for the check after deployment.        |
| `host`      | SFTP server.                                                            |
| `port`      | SFTP port (22).                                                         |
| `username`  | SFTP user.                                                              |
| `remoteDir` | Remote folder served at `url`, for instance `/npm`.                     |
| `hostKey`   | Fingerprint of the server, saved automatically on the first connection. |

The password is never stored: the script asks for it at each run.

```sh
npm install
npm run deploy
```

On the first connection, the script shows the server's fingerprint (`SHA256:…`) and asks
whether to trust it. Once you accept, it saves the fingerprint in `deploy.json`. If the server
later presents a different key, the script refuses to connect.

The deploy script:

1. uploads `www/maintenance.php` as `index.php`, so the registry answers `503` (npm and pnpm retry
   automatically);
2. uploads all the other files of `www/` (including `config.php`);
3. uploads `www/index.php` last, which brings the registry back;
4. checks that scoped package names reach PHP (see "Apache" above).

If the deployment fails halfway, the site stays in maintenance. Run `npm run deploy` again.

The PHP script stores the packages in the `storage/` folder next to `index.php`. It creates the
folder itself, so the web server needs write access there. The deploy script never touches it,
so **back it up**: it holds every published version.

### 4. Check

```sh
curl https://npm.tolokoban.org/-/ping                     # → {}
npm whoami --registry https://npm.tolokoban.org/          # → tolokoban
```

Open <https://npm.tolokoban.org/> in a browser to see the hosted packages.

## Files

| Path                     | Role                                                   |
| ------------------------ | ------------------------------------------------------ |
| `www/index.php`          | The registry.                                          |
| `www/maintenance.php`    | Uploaded as `index.php` during deployments (HTTP 503). |
| `www/.htaccess`          | Sends every request to `index.php`.                    |
| `www/config.example.php` | Template for `www/config.php`.                         |
| `scripts/deploy.mjs`     | `npm run deploy`.                                      |
| `deploy.json`            | Deployment settings (SFTP).                            |
| `scripts/token.mjs`      | `npm run token`.                                       |
