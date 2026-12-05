## Measurements: declared, executed, scored

Step 7.7 of the overview, in detail. The code is `src/config/measurements.ts` (loading), `src/execution/measure.ts` and `measurementContext.ts` (running), `src/instruments/` (the checks) and `src/execution/{scoreOf,aggregate}.ts` (turning measures into numbers).

```mermaid
flowchart LR
  D["declaration: tasks/&lt;task&gt;/measurements/*.ts"] --> M["measure: instrument.evaluate on the host"]
  M --> X["context: commands run in a measurement container"]
  M --> S["stored measure (raw value) on the container-run record"]
  S --> A["aggregate: score per run, one stat per permutation"]
```

### How a measurement is declared

A task's measurements are the `.ts` files in `tasks/<task>/measurements/`. The file name is the measurement's name. A file with a further dot (`isPrime.test.ts`) is a file that comes with a measurement, not a measurement. Each file calls `declareMeasurement` with three things:

- **`instrument`.** One of the built-ins: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`.
- **`config`.** The instrument's settings, such as `shell`'s `command`. A config field that names a bundled file (the test file of `bunTestFile`) is resolved to a host path.
- **`metrics`.** One or more named numbers to get from it: `{ stat, score?, better? }` each.

Loading happens in `runCommand`, before anything is built. Every problem is collected and reported together, and a bad file is left out. It checks:

- The instrument is known and its `checkConfig` passes.
- Bundled files exist.
- There is at least one metric, with an identifier for a name, a known `stat`, and `better` of `higher` or `lower`.
- A metric without a `score` needs an instrument with a default score, and its `stat` must combine that score's kind.

Each measurement gets a **content hash**: the instrument, its value-shape `version`, its config and the content of its bundled files. The name and the metrics are left out. They are read when results are read, so editing a metric re-scores old runs without re-measuring them. Changing the config or the instrument's version makes old measures *stale*.

### Where they execute

An instrument's logic runs on the **host**. It asks a `MeasurementContext` for what it needs: `exec`, `readFile`, `writeFile`, `glob`, `skillsInvoked`, `toolCalls`, and the recorded `reply` and `harnessResult`. Those calls run **inside a measurement container**.

- **When.** Only for a `completed` run, right after the commit, in parallel with the upload.
- **The container.** It is started from the *postrun* image, so it sees exactly what the agent left, in the image's working directory. It is named `<container>-measure-<n>` and is removed afterwards. It is never committed, so nothing a measurement writes reaches the image. A `shell` command that edits files can't change the run.
- **Secrets.** The postrun image has its secret variables blank, so the container is given them by name from Thunderjar's own environment.
- **Round trips.** Each context call is one command in a shell session in the container, not a `docker exec` each. On a remote runtime that is one round trip.
- **Sharing.** All measurements that need a container share one. They run one after another, in name order, so what one writes the next sees. Only `replyMatches` doesn't need a container. It reads the recorded reply, gets a context with no container (any file or command call throws) and runs at the same time as the others.
- **Failures.** An instrument that throws gets `erroredWhileMeasuring` and the others still run. If a container can't be opened, the whole step fails: the run stays `completed` with the reason in `error`, and no measures are saved. A force quit removes the measurement containers and the measures are dropped.

`thunderjar remeasure` uses the same code on a past run, with the current measurements, from its postrun image (pulled if needed). The agent doesn't run again.

### What gets stored

Each measurement writes one measure onto the container-run record's `result`, keyed by name: the instrument, the content hash, the time taken, and an outcome:

| Outcome | Meaning |
|---|---|
| `measured` | Carries the instrument's raw `data`, such as `{ exitCode, stdout, stdoutTruncated }` for `shell` (stdout capped at 64 KiB). |
| `skipped` | Nothing to measure, such as no file matched. Has an optional reason. |
| `erroredWhileMeasuring` | The instrument failed, with its message. |

The store keeps the raw value, not the score. So the numbers below are computed when results are read.

### From values to the numbers you see

`aggregatePermutation` combines a permutation's iterations, for each measurement and each of its metrics as declared now:

1. **Pick the runs with a value.** A run is left out of every metric of a measurement if its measure is missing (`notMeasured`, for example a crashed run), `skipped`, `erroredWhileMeasuring`, or `stale`.
2. **Score each value.** `scoreOf` uses the metric's own `score` function, or the instrument's default (for example `shell` is whether it exited 0). It returns a number or a boolean.
   - `undefined` means *not applicable*: the run is left out of that metric.
   - A throw, a non-finite number, or the wrong kind of score is *scoreFailed*: left out, with the reason.
3. **Combine.** One `stat` over the scores, with booleans as 1 and 0.

| Stat | Takes | Gives |
|---|---|---|
| `rate` | booleans | Mean: the fraction that were true |
| `count` | booleans | Sum: how many were true |
| `mean`, `median`, `min`, `max`, `sum` | numbers | As named |

Nothing is filled in with zero. Each metric reports its `value`, how many runs were `applicable`, how many were `notApplicable`, and the `failed` ones with reasons. `leftOut` lists every run left out and why. So a rate of 1.0 can come from one applicable run out of five. `value` is `undefined` if no run applied. `better` only tells the viewer which direction is good, and has no effect on the number.

`executionSummary.ts` calls the aggregation to build the execution summary.
