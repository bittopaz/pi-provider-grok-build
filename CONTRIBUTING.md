# Contributing to pi-provider-grok-build

Read `AGENTS.md` before changing code. It is the contract for this package.

## Set up

On Node 24, use 24.22.3 or newer. Node 26 and later need 26.13.1 or newer. Node 25 is outside the supported range. With [mise](https://mise.jdx.dev), `mise install` installs the pinned Node.

## Run the checks

The GitHub workflows run all three commands, so run them before you push.

```sh
npm test
npm run typecheck
npm run check:biome
npm run build
```

Formatting and linting are [Biome](https://biomejs.dev) at 100 columns with tab indentation; `biome.json` holds the settings. Run `npm run format` to fix formatting and `npx biome check --write .` to apply lint fixes. Locally `mise use -g biome` installs the same tool.

## Ship a release

Commit a non-empty `## [Unreleased]` section in `CHANGELOG.md` first. Match the sections already in that file. Then run the release task with the version you are shipping.

```sh
mise run release 0.0.5
```

The task dates that entry, bumps the version, runs the checks, tags, and pushes `main` and the tag. The tag push creates the GitHub Release.
