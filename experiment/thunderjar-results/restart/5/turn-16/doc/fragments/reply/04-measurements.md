## Measurements: declared, executed, turned into numbers

A measurement is a check that scores each run. It is stored per run as a raw **measure**. The numbers in `show` are computed from those measures when you read them.

### How they're declared

A task's measurements are files in `tasks/<task>/measurements/*.ts`. Each default-exports `declareMeasurement`, and the file name is the measurement's name. A file with a further dot in its name (`isPrime.test.ts`) is a helper file, not a measurement.

```ts
export default declareMeasurement({
  instrument: "grep",
  config: { glob: "**/*.ts", pattern: "@ts-ignore" },
  metrics: { count: { stat: "mean", better: "lower" } },
});
```

- **Instrument:** one of the built-ins: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`. `shell` is the escape hatch for any command.
- **Config:** what the instrument is told. Each instrument checks its own config. A config field that names a bundled file, like the `bunTestFile` test, must exist next to the measurement.
- **Metrics:** one or more, by name. Each has a `stat`, an optional `score` function and an optional `better` (`higher` or `lower`). They are used only when reading results, so changing them never needs a re-run.

`checkMeasurements` (`src/config/measurements.ts`) loads them while the test case is resolved, before anything runs. A metric without a `score` needs an instrument with a default score, and its `stat` must combine that score's type (boolean or number). Problems are collected and reported together as a `ConfigError`.

Each measurement gets a **content hash**: the instrument, its version, the config and the bundled files' content. It does not include the name or the metrics.

### Where they execute

Measuring happens in `runPermutation`, after the commit. Only a run whose agent `completed` is measured.

- **The container.** `openMeasurementContext` starts a throwaway container from the **postrun image**, named `<container>-measure-<n>`, with a shell session in it. It uses the image's working directory, where the agent worked. The secret variables are passed in by name, because the image has them blank. The container is removed afterwards and never committed, so the postrun image stays exactly as the agent left it.
- **The instrument's code runs on the host.** It talks to the container only through a `MeasurementContext`: `exec`, `readFile`, `writeFile`, `glob`, plus `skillsInvoked` and `toolCalls`, which use the harness's collectors. Each call is one command in the shared shell session, to save round trips on a remote runtime.
- **One container, many measurements.** All measurements that need the container share one. They run one after another in name order, so what one writes, the next sees.
- **No container.** `replyMatches` reads only what was recorded (the reply, the harness result). It has `usesContainer: false` and gets a context that throws if it asks for files. These run at the same time as the container ones.
- **Failures.** An instrument that throws is recorded as `erroredWhileMeasuring`, and the others still run. If a container can't be opened or closed, measuring fails as a whole. The run stays `completed`, with the reason in `error`.

The record is then saved again with `result` filled in: per measurement, the instrument, its content hash, a `measuredAt` time and the outcome. An outcome is one of:

| Outcome | Meaning |
| --- | --- |
| `measured` | Has `data`, the instrument's raw value. For `shell`, that is `{exitCode, stdout, stdoutTruncated}`, with stdout cut at 64 KiB |
| `skipped` | Nothing to measure, e.g. no file matched. Has an optional reason |
| `erroredWhileMeasuring` | The instrument failed. Has the error message |

`thunderjar remeasure` goes through the same path (`remeasureContainerRun`). It takes today's measurements of an existing run, in a fresh container from its postrun image, without running the agent again. The postrun image must still exist.

### How measures become numbers

The stored measure is the raw value, not a number. `show` and `view` score it when you read it, with the task's measurements as declared now (`aggregatePermutation`, `src/execution/aggregate.ts`). This is done per permutation, over its iterations, one metric at a time:

1. **Pick the iterations that have a value.** An iteration is left out of every metric of a measurement if its measure is `skipped`, `erroredWhileMeasuring`, missing (`notMeasured`) or `stale`. Stale means its stored content hash differs from today's, so it was taken before the measurement or its instrument changed. A measure the task no longer declares is ignored.
2. **Score each value** with the metric's `score` function, or else the instrument's default score. For example, the default for `shell` is whether it exited 0. The score must be a number or a boolean, of the kind the `stat` combines. `undefined` means not applicable to that iteration. A score that throws, is not finite or has the wrong type is `scoreFailed`. Either way, that iteration is left out of that metric only.
3. **Combine** the scores with the metric's `stat`, with booleans counted as 1 and 0.

| Stat | Scores | Result |
| --- | --- | --- |
| `rate` | boolean | Mean of the 1s and 0s, so the fraction that were true |
| `count` | boolean | Number that were true |
| `mean`, `median`, `min`, `max`, `sum` | number | As named |

Nothing is zero-filled. If no iteration has a score, the value is `undefined` and `show` prints it dimmed.

What you see in `show`:

- One column per metric for each permutation: the stat applied to the applicable iterations.
- A yellow `*` after a number when some iterations were left out, i.e. when `applicable` is less than the iteration count. A `* Left out:` list below the table gives each run, the metric, and why (`skipped`, `stale`, `notApplicable`, `scoreFailed` and so on).
- For a single run (`show <run>`): each measure's stored value, and each metric's score for it.
- In `run`'s live output: each run's measures as `<name>: <value>`, with `true` green and `false` red. These are raw values, not scored.

Not read in depth: the individual instruments' logic, and the `measure()` test helper in `src/measureTesting/`.
