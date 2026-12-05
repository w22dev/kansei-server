# Kansei

A local app that puts your AI agents in one place. Each agent has its own chat, one agent is the lead, and they all share one **Workspace**: a live web app the agents build and reshape as you talk to them. The Workspace is version controlled inside the app.

The app is in [`app/`](app/README.md).

```sh
cd app && bun install     # once
bun run app               # from the repo root; opens http://127.0.0.1:8800
```

Kansei also has native apps for Mac, iPhone and iPad: see [usekansei.com](https://usekansei.com). The Mac app carries the server above inside it and can run it by itself; every device can also connect to a Mac that runs Kansei, and switch between several. The native apps are closed source; this repository is the server, the web UI it serves, the dev update feed's Worker and their tests.

`design/` has the app icon.

## Contributing

Outside pull requests are not accepted yet.

## Versions

Kansei uses [semantic versions](https://semver.org), starting at 0.1.0. The version is in `app/package.json` (the server and web UI read it from there; Settings shows it) and in the native apps, which carry the same number. For a release, bump both, add an entry to [`CHANGELOG.md`](CHANGELOG.md), commit, and tag it `vX.Y.Z`.

## History

Kansei was restarted from scratch in November 2026 as a local app that runs on your own Mac.

## License

Kansei is fair source under the [Functional Source License 1.1, ALv2 Future License](LICENSE.md) (FSL-1.1-ALv2). You can read, run, change and share the code for any purpose except a competing product or service. Each version becomes Apache 2.0 two years after its release.
