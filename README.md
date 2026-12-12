<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lh_banner_dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/lh_banner_light.png">
    <img src="docs/assets/lh_banner_light.png" alt="LearnHarness" width="640">
  </picture>
</p>

<p align="center"><strong>An agent harness for learning — a self-hosted fork.</strong></p>

<p align="center">
  <a href="https://github.com/amosblomqvist/learnharness">Upstream</a> ·
  <a href="#what-this-fork-adds">What this fork adds</a> ·
  <a href="#running-this-fork">Running it</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="https://github.com/JakoLex/learnharness/issues">Issues</a>
</p>

This is a fork of [LearnHarness](https://github.com/amosblomqvist/learnharness). It runs as one server for a few trusted people on a home network. It uses local models, keeps a library of books per project, and teaches in German when the learner writes German.

The fork has diverged a long way from upstream and is no longer merged as a whole. The last full merge was upstream v0.7.0. Since then, selected upstream fixes are ported one commit at a time; each port keeps a reference to its upstream commit.

**Looking for the LearnHarness app?** Use upstream: the desktop downloads at [learnharness.ai](https://learnharness.ai), its [Discord](https://discord.gg/5tCHHQEB2e) and its [issues](https://github.com/amosblomqvist/learnharness/issues). This fork publishes no releases and its desktop builds are not maintained.

![LearnHarness teaching session](docs/assets/teaching-session.png)

## How it works

The teaching loop is upstream's:

1. **Measure.** Before teaching, the agent finds where your understanding ends on each part the lesson depends on. Your answers, confidence, and thinking show it where to start.
2. **Plan.** It works out a dependency map from that starting point to your goal. You can see the plan, and the lesson adapts when your understanding turns out different.
3. **Teach.** Each step builds on something you already understand. You predict, get an explanation, and check your understanding. Confusions are repaired before anything is built on them.
4. **Practice.** Separate sessions pose varied problems that require the right knowledge to come to mind without being named first.

**Think out loud.** The thinking fields let you explain your reasoning, uncertainties, and reactions in your own words, so the agent gets a detailed picture rather than a record of right and wrong answers.

**Knowledge that carries forward.** What you are taught accumulates in a knowledge graph of propositions and the reasoning chains that lead to them, with links back to the source sessions. Later sessions read the graph instead of starting from scratch. In this fork every project has its own graph.

![LearnHarness knowledge graph](docs/assets/knowledge-graph.png)

## What this fork adds

**Several people, several projects**
- Accounts with sign-in. The admin creates accounts and manages API keys and provider logins; settings, prompt overrides and projects are per person.
- Projects: separate workspaces, each with its own sessions, sources and knowledge graph.
- Only the admin's agents can read the server's filesystem; everyone else brings material in through imports and attachments.

**Local models**
- Two local OpenAI-compatible model servers as providers, next to the usual API providers.
- A fallback model per slot. It answers when the primary fails before its first token, and when the local GPU server stays busy, instead of queueing behind other requests.
- Every conversation step has a fixed output cap, and a watchdog ends a stream that stalls. A stalled turn is retried once by itself.
- A self-hosted SearXNG instance can serve web research.

**Books and sources**
- Documents can be imported through a separate document-conversion service, with progress bars for long imports.
- A bookshelf per project: PDF books the tutor searches (keyword plus embedding search), reads page by page and cites with verified page references.
- Sources and books can be switched on and off for the tutor, NotebookLM-style.
- A context panel shows what fills the model's context window (adapted from [OpenScience](https://github.com/synthetic-sciences/openscience)).

**Teaching**
- The tutor agrees on the scope with you before it plans. Every node on the map gets at least two checks: a basic one, then a deeper one.
- A reviewer checks the first plan, and any rewrite that drops nodes, against the agreed scope. It looks up the book's table of contents and sends the plan back when a part is missing. When the map is done, the tutor offers an end check of what was taught and checked.
- A reviewer checks every graded question before you see it.
- The tutor always answers visibly after you answer a check.
- A learner profile per account keeps learning preferences and recurring stumbling blocks. Quiz and free-text answers can each be switched on or off.
- German learners get a German prompt set, German tool descriptions and German harness messages.
- Sessions name themselves: a short title after the first reply, sharpened once the plan stands. Titles you set stay; *Regenerate title* in the session menu writes a new one ([session titles](docs/session-titles.md)).

**Answering**
- Paste or drop images into any answer field.
- A drawing pad: answer by hand on a blank sheet, from any answer card. It works on iPad Safari.
- On wide screens, check cards use two columns.
- Phone and tablet layouts, a UI scale slider, and a smaller default scale on touch screens.

## Running this fork

```bash
npm ci
npm run plugins:setup
npm run build
node scripts/build-server.mjs        # checks the standalone bundle; run before every start
NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000 node .next/standalone/server.js
```

The production build needs more memory than a small server has (well over 3 GB). Build on a bigger machine with the same CPU architecture and Node major version, then copy `.next/` and `core-plugins/` to the server.

| Variable | Purpose |
|---|---|
| `LH_ACCOUNTS=1` | Accounts mode: sign-in, admin, per-person data. The first visit to `/setup` creates the admin. |
| `LH_DATA_DIR`, `LH_AUTH_FILE` | Where chats, graphs and settings live, and where keys are stored (keep both outside the build). |
| `LH_ALLOWED_HOSTS` | Host names the API accepts besides `localhost` and IP addresses, e.g. the server's LAN name. |
| `LH_LLAMA_SWAP_URL`, `LLAMA_SWAP_KEY`, `LH_SLOPGATE_URL` | The two local model servers. Their model catalog is in [`src/agent/local-providers.ts`](src/agent/local-providers.ts); adjust it to your models. |
| `LH_LLAMA_SWAP_CPU_MODELS`, `LH_LLAMA_SWAP_PARALLEL_MODELS` | Which local models don't occupy the GPU, and which may run beside each other, for the busy check. |
| `DOC_LOADER_URL`, `DOC_LOADER_KEY` | The document-conversion service used for imports ([`src/agent/doc-loader.ts`](src/agent/doc-loader.ts)). |
| `LH_BOOKS_EMBED_MODEL` | The embedding model for book search. |
| `SEARXNG_URL` | A SearXNG instance for web research. |

The trust model is trusted people on a LAN. Accounts separate data and keep keys and the host filesystem away from non-admins. This is not internet-facing hosting: there is no HTTPS, rate limiting or audit log.

More: [projects and accounts](docs/projects-and-accounts.md), [fallback model and busy overflow](docs/model-fallback.md), [context panel](docs/context-panel.md), [development](docs/development.md) and the [documentation index](docs/README.md).

## Your data

- **On your server.** Chats, graphs, books, settings and keys live in the data directory of the server that runs LearnHarness. Learning records are plain files you can inspect.
- **External services.** Models run through the providers you configure, local or remote. Model requests send the context needed for the task; web research contacts the search service.
- **Inspectable behavior.** System prompts are visible and editable, in English and German.

## Development

```bash
npm ci
npm run plugins:setup
npm run dev        # http://localhost:3000
npm test           # fixtures and fake providers
```

See [development](docs/development.md) for setup and checks, [architecture](docs/architecture.md) for the runtime, and the [plugin authoring guide](docs/plugin-authoring.md) for plugins.

## Issues

Questions, bug reports and ideas about this fork are welcome in [this repository's issues](https://github.com/JakoLex/learnharness/issues). A problem that also happens on upstream LearnHarness belongs [upstream](https://github.com/amosblomqvist/learnharness/issues).

Security problems: please don't open a public issue. Report problems in this fork's own code through [private vulnerability reporting](https://github.com/JakoLex/learnharness/security/advisories/new), and problems in upstream code as described in [SECURITY.md](SECURITY.md).

## License

[AGPL-3.0](LICENSE), like upstream. The context panel is adapted from OpenScience under the Apache License 2.0 ([license text](docs/third-party/openscience-LICENSE.txt)).
