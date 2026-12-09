# tolokoban.npm

Moves a project from the `@tolokoban/*` packages to the `tolokoban.*` packages hosted on
<https://npm.tolokoban.org/>.

## Usage

In the folder of the project (the one with its `package.json`):

```sh
npx --registry=https://npm.tolokoban.org/ tolokoban.npm --dry-run   # only show the changes
npx --registry=https://npm.tolokoban.org/ tolokoban.npm             # do it
```

`--registry` is needed as long as the project's `.npmrc` doesn't route to npm.tolokoban.org:
`tolokoban.npm` is not on npmjs.org.

| Option            | Effect                             |
| ----------------- | ---------------------------------- |
| `--dry-run`, `-n` | Show the changes, write nothing.   |
| `--help`, `-h`    | Show the help.                     |

## What it does

It only touches the `package.json` and the `.npmrc` of the current folder. It commits nothing and
doesn't install anything.

### `package.json`

1. **Renames the package** `@tolokoban/x` to `tolokoban.x`.
2. **Rewrites the dependencies** on `@tolokoban/x` (in `dependencies`, `devDependencies`,
   `peerDependencies` and `optionalDependencies`) as npm aliases:

   ```json
   "@tolokoban/ui": "^0.9.0"   →   "@tolokoban/ui": "npm:tolokoban.ui@^0.9.0"
   ```

   The package keeps its name in `node_modules`, so `import … from "@tolokoban/ui"` doesn't
   change. An alias to the old name (`"npm:@tolokoban/ui@^0.9.0"`) is rewritten too.
   `file:`, `link:`, `workspace:`, git and URL dependencies are kept as they are.
3. **Sets `publishConfig.registry`** to `https://npm.tolokoban.org/` if the package is named
   `tolokoban.*`, even when it is `"private": true`. `npm publish` can then never send it to
   npmjs.org by mistake, whatever the `.npmrc` says.

The indentation and the line endings of the file are kept.

### `.npmrc`

It writes (or replaces) this block:

```ini
# --- npm.tolokoban.org (written by `npx tolokoban.npm`) ---
registry=https://npm.tolokoban.org/
@types:registry=https://registry.npmjs.org/
@babel:registry=https://registry.npmjs.org/
# …one line per scope used by the project
# --- end of npm.tolokoban.org ---
```

npm.tolokoban.org serves the `tolokoban.*` packages and redirects the other unscoped ones to
npmjs.org. Its web server refuses the scoped names (`@scope%2fname`), so each scope must come
straight from npmjs.org. The scopes are read from the `package.json`, the lockfiles
(`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`…), `node_modules` and the **whole dependency
tree**: an unscoped dependency often depends on scoped packages (`jest` → `@babel/core`…), which
npm would ask npm.tolokoban.org for. `@types` is always there.

The tree is read from the registries (npmjs.org, and npm.tolokoban.org for `tolokoban.*`), and
cached in `~/.cache/tolokoban.npm/dependencies.json` (`$XDG_CACHE_HOME` if set): the dependencies
of a given version of a package are only downloaded once, and the version picked for a range is
kept for a day. Delete the file to start again. The scopes that the `.npmrc` sends to another
registry are not walked.

The other lines of the `.npmrc` (tokens…) are kept, and so are the scopes it already sends to
another registry than npmjs.org.

**If you later add a dependency from a new scope, add its line to the block**, or npm answers 404.
Running `npx tolokoban.npm` again also does it.

### Checks

It warns about the `tolokoban.*` dependencies that are not published on npm.tolokoban.org yet:
publish them before running `npm install`.

Running it again is safe: what is already migrated is left alone.

## Afterwards

```sh
npm install    # or pnpm install: updates the lockfile
```
