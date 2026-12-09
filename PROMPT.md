I want you to add `npm run deploy` to this project.
It will compile the Typescript in `src/` into `dist/`. Then it will deploy the content of `dist/` to `npm.tolokoban.org` under the name `tolokoban.npm`.
Users will use this in a folder with a `package.json` file in it. Example: `npx tolokoban.npm`.

The script must use colors in the terminal.
It will check the `package.json` for the package name. If it is something like `@tolokoban/*`, rename it into `tolokoban.*`.
Then check all the dependencies for `@tolokoban/*` and replace them with `tolokoban.*`.
Finally, adapt the `.npmrc` as in the following example :

<example>
//registry.npmjs.org/:_authToken=${NPM_TOKEN}

# --- npm.tolokoban.org (written by `npx tolokoban.npm`) ---

# npm.tolokoban.org serves the tolokoban.* packages and redirects the other

# unscoped ones to npmjs.org. Its web server refuses the scoped names

# ("@scope%2fname"), so each scope used here comes straight from npmjs.org

# Installing a package of a new scope? Add its line here, or you get a 404

registry=<https://npm.tolokoban.org/>
@biomejs:registry=<https://registry.npmjs.org/>
@exodus:registry=<https://registry.npmjs.org/>
@hapi:registry=<https://registry.npmjs.org/>
@loaders.gl:registry=<https://registry.npmjs.org/>
@math.gl:registry=<https://registry.npmjs.org/>
@oxfmt:registry=<https://registry.npmjs.org/>
@oxlint:registry=<https://registry.npmjs.org/>
@probe.gl:registry=<https://registry.npmjs.org/>
@standard-schema:registry=<https://registry.npmjs.org/>
@types:registry=<https://registry.npmjs.org/>

# --- end of npm.tolokoban.org ---

</example>

I will also need a `npm run deploy` to deploy this script to be used as `npx tolokoban.npm`.
