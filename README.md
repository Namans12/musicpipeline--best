# Audio Pipeline — Best (Dupe of [musicpipeline](https://github.com/Namans12/musicpipeline))

Working copy of **[`musicpipeline`](https://github.com/Namans12/musicpipeline)**, taken 2026-02-21. All development after February happened here — five unmerged branches add two new metadata providers, a validation layer, album-coherence checking, and track verification.

> ### ⚠️ The default branch contains none of that work
>
> On `master` this repo is **effectively identical to the original** — 52 of 60 files byte-for-byte the same, 8 differing by a handful of lines, and it has no README at all.
>
> Everything worth having is on branches, ending at **`claude`** (2026-05-13, +5 commits):
>
> ```bash
> git checkout claude
> ```

## What this repo is

Same product as the original: an Electron desktop app that fingerprints your music with AcoustID, fetches correct metadata from the web, rewrites ID3 tags, embeds lyrics and art, and renames files in bulk. For install steps, API credentials, scripts, and project layout, see the **[canonical README in `musicpipeline`](https://github.com/Namans12/musicpipeline#readme)** — all of it applies here.

This README covers the divergence.

## `master` vs the original

Barely anything. 52 identical files, 8 with trivial deltas, and the original's `README.md` is absent here:

| File | original | here | Δ |
|---|---|---|---|
| `src/main/services/albumArtFetcher.ts` | 470 | 522 | +52 |
| `src/main/services/batchProcessor.ts` | 1033 | 1085 | +52 |
| `src/renderer/app.ts` | 1031 | 1047 | +16 |
| `src/renderer/fileListManager.ts` | 336 | 341 | +5 |
| `tests/main/services/batchProcessor.test.ts` | 1467 | 1470 | +3 |
| `src/shared/types.ts` | 189 | 191 | +2 |
| `src/renderer/appController.ts` | 459 | 460 | +1 |

If you only ever look at `master`, this repo has no reason to exist. The branches are the reason.

## Branches

Linear chain; each contains everything before it.

| Branch | Date | Ahead | What it adds |
|---|---|---|---|
| `master` *(default)* | 2026-02-21 | — | Snapshot of the original |
| `experimental` | 2026-04-08 | +1 | **Two new providers and a validation layer.** `deezerFetcher.ts` and `youtubeMusicFetcher.ts` join Spotify/iTunes/Genius. Adds `artworkValidator.ts`, `lyricsValidator.ts`, and `metadataValidator.ts` — results are now checked before being written, not trusted on arrival. Adds `scripts/testPipeline.ts`. 27 files, +4612 |
| `experimental2` | 2026-04-26 | +2 | Refines artwork validation, the iTunes fetcher, and tag writing. 10 files |
| `experimental3` | 2026-04-27 | +3 | **Major fixes.** Adds `scripts/process-folder.cjs` for headless folder processing; broad pass across services, renderer, and tests. 42 files, +11615 |
| `experimental4` | 2026-05-12 | +4 | Further validator and fetcher work; removes a stray test MP3 committed at the root. 46 files |
| `claude` | 2026-05-13 | +5 | **Album coherence and track verification.** `albumCoherence.ts` checks that tracks claimed to be from one album actually agree with each other; `trackVerifier.ts` confirms a fingerprint match is genuinely the right track before writing tags. Both land with test suites. Plus an npm dependency fix |

### What the last branch actually solves

`albumCoherence.ts` and `trackVerifier.ts` address the failure mode that matters most in this kind of tool: a confident wrong answer. Fingerprint matches can resolve to the wrong release — a single instead of an album cut, a remaster instead of the original. Before `claude`, a wrong match was written to your files as authoritatively as a right one. After it, matches are cross-checked against their album context and verified before the tag writer touches anything.

If you are choosing a branch, this is the argument for `claude`.

## Getting started

```bash
git clone https://github.com/Namans12/musicpipeline--best.git
cd musicpipeline--best
git checkout claude
npm install
npm run rebuild      # better-sqlite3 against Electron's ABI
npm run build
npm start
```

Headless folder processing, added on `experimental3`:

```bash
node scripts/process-folder.cjs "D:\Music\Unsorted"
```

You will need AcoustID, Spotify, and Genius credentials — see the [original README](https://github.com/Namans12/musicpipeline#api-credentials). Deezer and YouTube Music providers, added on `experimental`, need no key.

## Which repo should you use?

| You want | Use |
|---|---|
| Documentation and a coherent `master` | [`musicpipeline`](https://github.com/Namans12/musicpipeline) |
| Five providers, validation, album coherence, track verification | **this repo**, on `claude` |
| A Python rewrite of the same idea | [`tunerpipeline`](https://github.com/Namans12/tunerpipeline) |

Worth consolidating: merge `claude` into `musicpipeline@master`, keep the original's `SPEC.md` and `README.md`, retire this repo.

## Related Repositories

| Repo | Relationship |
|---|---|
| [`musicpipeline`](https://github.com/Namans12/musicpipeline) | Original, created 2026-02-20. Holds `SPEC.md`, `DEVELOPMENT-LOG.md`, `Spotify.md` |
| [`tunerpipeline`](https://github.com/Namans12/tunerpipeline) | Independent Python rewrite (`tagpipe`) — no shared code |

## License

MIT — same as upstream.
