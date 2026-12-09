# npm

Self-hosted npm registry for the `tolokoban.*` packages, served by a small PHP script
at <https://npm.tolokoban.org/>.

- `pnpm add` / `npm install` work as usual, with version ranges (`^1.2.0`) and dist-tags.
- `pnpm publish` / `npm publish` need a token.
- Only the packages whose name starts with `tolokoban.` (for instance `tolokoban.ui`) are hosted
  here. If one of them doesn't exist, the registry answers 404 and never looks it up on
  npmjs.org: nobody can slip in a package of the same name published there.
- Every other package is redirected to <https://registry.npmjs.org>. Publishing a package with
  another name is refused.
- Published versions cannot be overwritten. The server does not support unpublishing.

## Why `tolokoban.*` and not `@tolokoban/*`?

npm and pnpm ask for a scoped package as `@scope%2fname`, with an encoded slash. Apache refuses
encoded slashes (404 before PHP is even called) unless `AllowEncodedSlashes NoDecode` is set in
the virtual host. That setting has no effect in `.htaccess`, and the shared hosting of
npm.tolokoban.org (IONOS) doesn't allow it. So:

- the packages hosted here can't be scoped;
- scoped dependencies (`@types/node`, `@babel/core`…) can't go through this registry either:
  each project's `.npmrc` sends their scopes straight to npmjs.org (see below).

## Using the registry in a project

### `.npmrc` of the project

Next to `package.json`:

```ini
registry=https://npm.tolokoban.org/
@types:registry=https://registry.npmjs.org/
@babel:registry=https://registry.npmjs.org/
# …one line per scope used by the project, including indirect dependencies
```

The first line sends every request to this registry: it serves the `tolokoban.*` packages and
redirects the other unscoped ones to npmjs.org. The other lines send each scope straight to
npmjs.org. **If you add a dependency from a new scope, add its line**, or npm answers 404 for
`@scope%2fname`.

`npx tolokoban.npm` writes this file for one project, `npm run migrate` for all of them (see
"Migrating the projects" below).

### Installing packages

```sh
npm install tolokoban.ui
```

To keep the old import paths, install it under an alias:

```sh
npm install @tolokoban/ui@npm:tolokoban.ui
```

`package.json` then contains `"@tolokoban/ui": "npm:tolokoban.ui@^0.26.0"` and the code still
imports `@tolokoban/ui`. Reading is public, so you don't need a token to install packages.

### Publishing packages

1. The package name must start with `tolokoban.`: `"name": "tolokoban.my-lib"` in `package.json`.
2. Your **user** `~/.npmrc` must contain the token. `npm run token` writes it there (see
   "Server setup"). Never commit it:

   ```ini
   //npm.tolokoban.org/:_authToken=YOUR_TOKEN
   ```

3. The project's `.npmrc` must contain `registry=https://npm.tolokoban.org/` (see above).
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
npm view tolokoban.my-lib versions                      # list published versions
npm dist-tag add tolokoban.my-lib@2.0.0-beta.1 beta     # manage dist-tags
```

## Migrating the projects

### One project: `npx tolokoban.npm`

In a folder with a `package.json`:

```sh
npx --registry=https://npm.tolokoban.org/ tolokoban.npm             # do it
npx --registry=https://npm.tolokoban.org/ tolokoban.npm --dry-run   # only show the changes
```

(`--registry` is needed as long as the folder has no `.npmrc` routing to npm.tolokoban.org:
`tolokoban.npm` is not on npmjs.org.)

It renames the package `@tolokoban/x` to `tolokoban.x`, rewrites the dependencies on `@tolokoban/x`
as aliases (as `npm run migrate` does, see below), sets `publishConfig.registry` to npm.tolokoban.org
in every `tolokoban.*` package (even `"private": true`: `npm publish` then never sends it to
npmjs.org, whatever the `.npmrc` says), and writes the npm.tolokoban.org block of the `.npmrc`. The other lines of the `.npmrc` (tokens…) are
kept, and so are the scopes it sends to another registry. It warns about the `tolokoban.*`
dependencies that aren't published yet. It commits nothing: run `npm install` afterwards.

Its source is in `src/` (TypeScript). `npm run deploy` compiles it into `dist/` and publishes it as
`tolokoban.npm`, with the next patch version (`npm run deploy -- 2.0.0` to choose the version).
It needs the token of this machine (`npm run token`).

### All the projects: `npm run migrate`

`npm run migrate` moves the projects of `~/Code/github` from `@tolokoban/*` to `tolokoban.*`:

```sh
npm run migrate                       # show what would change (nothing is written)
npm run migrate -- --apply            # do it, after confirmation
npm run migrate -- --root <folder>    # crawl another folder
```

It looks at every `package.json` that git doesn't ignore (`node_modules` is skipped) and:

1. renames the packages `@tolokoban/x` to `tolokoban.x`;
2. rewrites the dependencies on them as aliases: `"@tolokoban/ui": "^0.9.0"` becomes
   `"@tolokoban/ui": "npm:tolokoban.ui@^0.9.0"`, so the source code doesn't change.
   `file:`, `link:`, `workspace:`, git and URL dependencies are kept as they are;
3. writes the `.npmrc` described above next to each `package.json` that publishes a renamed
   package or depends on one. The scopes are read from `package.json`, the lockfiles and
   `node_modules`. The other lines of an existing `.npmrc` are kept.

In each git repository, everything uncommitted is first committed as "Before npm.tolokoban.org"
(`node_modules` excepted), then the changes are committed as "After npm.tolokoban.org". Git hooks
are skipped. Folders that are not in a git repository are reported, never changed. Running it
again is safe: what is already migrated is left alone.

Afterwards, publish the renamed packages (the script lists them, publish the lowest-level
libraries first), then run `npm install` in the projects that depend on them: the lockfiles are
not updated by the script.

## Server setup (first time)

### 1. Apache

The server needs `mod_rewrite` and PHP ≥ 8.1. [`www/.htaccess`](www/.htaccess) sends every request
to `index.php`; it sets `RewriteBase /`, without which shared hosts like IONOS loop on the rewrite
until they answer 500.

### 2. Deployment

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
npm run deploy:www
```

On the first connection, the script shows the server's fingerprint (`SHA256:…`) and asks
whether to trust it. Once you accept, it saves the fingerprint in `deploy.json`. If the server
later presents a different key, the script refuses to connect.

The deploy script:

1. uploads `www/maintenance.php` as `index.php`, so the registry answers `503` (npm and pnpm retry
   automatically);
2. uploads all the other files of `www/`;
3. uploads `www/index.php` last, which brings the registry back;
4. checks that the registry answers: `/tolokoban.deploy-check` must get a 404 in JSON from PHP,
   and `/left-pad` a redirect to npmjs.org. Otherwise it prints a warning.

If the deployment fails halfway, the site stays in maintenance. Run `npm run deploy:www` again.

It never touches the remote `tokens.json` (managed by `npm run token`) or the `storage/` folder.
The PHP script stores the packages in `storage/`, next to `index.php`. It creates the folder
itself, so the web server needs write access there. **Back it up**: it holds every published
version.

PHP errors are written to `php-errors.log`, next to `index.php` on the server (shared hosts rarely
give access to their error log). It can't be downloaded from the web: read it over SFTP.

### 3. Tokens

Each machine that publishes has its own token, so you can revoke one without disturbing the others.
The server stores only the SHA-256 hashes of the tokens, in `tokens.json` next to `index.php`.
The tokens themselves live only in each machine's `~/.npmrc`.

```sh
npm run token                     # create (or replace) the token of this machine
npm run token -- --name laptop    # same, with another name than the hostname
npm run token -- list             # list the tokens (the one in ~/.npmrc is marked)
npm run token -- revoke laptop    # revoke a token, for instance of a lost machine
```

Every command connects with the same SFTP settings as `npm run deploy:www`. Before changing anything,
it says what it is about to do and asks for confirmation.

Creating a token:

1. generates a random token named after the machine (its hostname, or `--name`);
2. adds its hash to `tokens.json` on the server, or replaces the previous token with the same
   name (the old one stops working). The other machines' tokens are not changed;
3. adds or replaces the `//npm.tolokoban.org/:_authToken=…` line in your `~/.npmrc`, keeping the
   other lines (if `~/.npmrc` is a symlink, its target is updated);
4. checks that the server accepts the new token. `npm whoami` then answers the token's name.

To set up a new machine, clone this repository there and run `npm install` and `npm run token`.
If you revoke the token of the machine you're working on, its line is also removed from `~/.npmrc`.

The other settings (`baseUrl`, `upstream`) are in `www/config.php`, which holds no secret.
It is committed and uploaded by `npm run deploy:www`.

### 4. Check

```sh
curl https://npm.tolokoban.org/-/ping                     # → {}
npm whoami --registry https://npm.tolokoban.org/          # → the name of this machine's token
```

Open <https://npm.tolokoban.org/> in a browser to see the hosted packages. Each name links to the
page of the package (`/-/web/<name>`, or `/-/web/<name>/<version>`): its versions, the link to its
sources, its dependencies of each kind and its README. The README is rendered in the browser with
[marked](https://marked.js.org/) and [DOMPurify](https://github.com/cure53/DOMPurify), loaded from
jsDelivr; without them, the raw Markdown is shown.

## Files

| Path                  | Role                                                         |
| --------------------- | ------------------------------------------------------------ |
| `www/index.php`       | The registry.                                                |
| `www/maintenance.php` | Uploaded as `index.php` during deployments (HTTP 503).       |
| `www/.htaccess`       | Sends every request to `index.php`.                          |
| `www/config.php`      | Settings: public URL, upstream registry.                     |
| `scripts/deploy.mjs`  | `npm run deploy:www`: uploads `www/` to the server.          |
| `src/`                | The `npx tolokoban.npm` CLI (TypeScript).                    |
| `scripts/deploy-npx.mjs` | `npm run deploy`: builds `src/` and publishes `tolokoban.npm`. |
| `deploy.json`         | Deployment settings (SFTP).                                  |
| `scripts/token.mjs`   | `npm run token`.                                             |
| `scripts/migrate.mjs` | `npm run migrate`: moves the projects to `tolokoban.*`.      |
| `scripts/sftp.mjs`    | SFTP connection and prompts shared by the scripts.           |
