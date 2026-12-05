## Measurements: declared, executed, turned into numbers

### How they're declared

A task's measurements are the files `.thunderjar/parameters/tasks/<task>/measurements/*.ts`. Each default-exports `declareMeasurement({ instrument, config, metrics })`. The file name is the measurement's name. A file with a further dot in its name, like `isPrime.test.ts`, is a helper that comes with a measurement and is not loaded as one.

```ts
export default declareMeasurement({
  instrument: "bunTestFile",
  config: { subject: "**/isPrime.ts", test: "./isPrime.test.ts" },
  metrics: { passRate: { stat: "mean" } },
});
```

- The `instrument` is one of the built-in ones: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`. There is no plug-in route.
- `config` is checked by the instrument's `checkConfig`. Config fields that name a file shipped with the measurement (`bunTestFile`'s `test`) are resolved relative to the measurement file and must exist.
- `metrics` are one or more named numbers, each with a `stat`, an optional `score` function and an optional `better` (`higher` or `lower`).
- Loading (`config/measurements.ts`) happens in `resolveTestCase`. Any problem fails the run before anything is built. A leftover `aggregate` field is rejected.
- Each measurement gets a **content hash**. It covers the instrument, the instrument's `version`, the config and the content of its bundled files. It doesn't cover the name or the metrics.

### Where they execute

Measuring happens after the agent's container has been committed, and only for `completed` runs. See "One run".

- **The logic runs on the host.** Each instrument is a TypeScript function, `evaluate(config, ctx)`, in Thunderjar's own process.
- **The work runs in a measurement container.** It is a throwaway container started from the run's **postrun image**, so it sees exactly what the agent left. `ctx` is a thin wrapper over a shell session in it: `exec`, `readFile`, `writeFile` and `glob`. Each call is one command in the session, not a new `docker exec`, which matters on a remote runtime.
  - Nothing written there reaches the postrun image. The container is removed afterwards and never committed.
  - The run's secret variables are passed in by name, because the postrun image has them blank. Secrets are safe here for that reason.
  - Paths and commands start in the image's working directory, `/workspace` unless a later `WORKDIR` changed it.
- **One container per run, not per measurement.** `measureContainerRun` opens one container for all the measurements that need it. It runs them one after another, in declared order, so what one writes the next sees. `bunTestFile` cleans up its own `.thunderjar-measure/` folder for that reason.
- **Some need no container.** `replyMatches` is marked `usesContainer: false`. It reads only what was recorded: the reply and the harness result. It gets a context where file and command calls throw, and runs alongside the container ones.
- `skillInvoked` and `toolCalled` do use the container. They call the harness's own `collectSkillsInvoked` or `collectToolCalls` against the files the agent left there. A harness without one gives `unavailable`.
- `bunTestFile` shows the pattern. It globs for the subject, writes the bundled test file into the container, and runs `bun test` with a JUnit report. It reads the report back and returns `{ passed, total }`.
- `remeasure` uses the same code on a past run. It starts a measurement container from that run's stored postrun image, pulling it if needed, and takes the task's measurements as declared now. The agent isn't run again.

### What is stored

Each instrument returns one of three outcomes per run:

| Outcome | Meaning |
|---|---|
| `measured` | A value (`data`), whose shape belongs to the instrument. For example `bunTestFile` gives `{ passed, total }` and `shell` gives `{ exitCode, stdout, … }`. |
| `skipped` | Nothing to measure, such as no file matching the glob. It has a reason. |
| `erroredWhileMeasuring` | The instrument failed. Its message is stored. |

A throw inside an instrument is caught and stored as `erroredWhileMeasuring`. The other measurements still run. The run stays `completed`. Per measurement the store keeps the instrument, the content hash, the time measured and the outcome. **Only the raw value is stored. The metric scores aren't.**

`run` shows these values on the run's line as `<name>: <value>`.

### From stored values to numbers

Metrics are computed when results are read, from the stored values and the metrics as declared **today**. That is why you can edit a metric and see new numbers without measuring again. It is also why the content hash leaves metrics out. The code is in `execution/aggregate.ts` and `scoreOf.ts`, used by `show`.

1. **Score.** `scoreOf` turns one run's value into a score for one metric. It uses the metric's own `score` function, or the instrument's default score if it has one. The score must be a number or a boolean, matching what the `stat` combines. `bunTestFile`'s default is the pass rate, `passed / total`. `shell`'s is whether the exit code was 0.
   - `undefined` means the metric doesn't apply to that run, for example a test file with zero tests.
   - A throw, a non-finite number or the wrong type means the score failed, with a reason.
2. **Combine.** The scores of one permutation's iterations are combined by the metric's `stat`, with booleans counted as 1 and 0:
   - Boolean scores: `rate` (mean) or `count` (sum).
   - Number scores: `mean`, `median`, `min`, `max` or `sum`.
   - A `stat` that doesn't fit the score's kind is rejected at load time when the default score is used.
3. **Leave out, never zero-fill.** An iteration is left out of a measurement's metrics if its measure was `skipped`, `erroredWhileMeasuring`, never taken, or **stale** (its content hash differs from today's). It is left out of a single metric if the score doesn't apply or failed. Each of these is counted, with the reason, and listed in `show`. A recorded measure for a measurement the task no longer declares is ignored.

### What you see in `show`

- **Per execution:** one row per permutation, with `runs` (`iterations done/planned`) and one column per metric, headed `<measurement>.<metric>`, with ↑ or ↓ from `better`.
  - `rate` shows as `passed/applicable`, such as `3/4`. `count` shows as an integer. The other stats show to one decimal place.
  - `–` means no applicable score.
  - A yellow `*` means fewer iterations contributed than ran. The left-out runs are listed below the table with why.
- **Per run:** each metric's score for that run, or `no measure`, `stale`, `not applicable` or `score failed`.
- Number colour and the `better` arrows are display only. They don't change the stored data.

**Source files:** `src/config/measurements.ts`, `src/execution/measure.ts`, `src/execution/aggregate.ts`, `src/execution/scoreOf.ts`, `src/execution/remeasure.ts`, `src/instruments/instrument.ts`, `src/instruments/instruments.ts`, `src/instruments/bunTestFile/`, `src/cli/commands/show/show.ts`.
