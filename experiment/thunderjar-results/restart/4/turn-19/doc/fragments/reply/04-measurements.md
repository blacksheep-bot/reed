## Measurements: declared, executed, turned into numbers

A measurement scores one container run. It is declared on the task, runs against the postrun image, and is stored on the run record. The numbers you see are computed later, from the stored values.

```mermaid
flowchart TD
  D["tasks/&lt;task&gt;/measurements/*.ts"] --> L["checkMeasurements: validate, contentHash"]
  L --> M["measureContainerRun after the commit"]
  M --> C["Instrument logic on the host"]
  C --> K["Commands in a throwaway container"]
  M --> S["Stored per run: RecordedMeasure"]
  S --> A["aggregatePermutation: metric scores combined by stat"]
  A --> V["show and view summary"]
```

### How they are declared

- Each file in `tasks/<task>/measurements/` is one measurement, named by its file name. A file name with another dot, such as `isPrime.test.ts`, is a file that comes with a measurement, not a measurement.
- A file calls `declareMeasurement({ instrument, config, metrics })`.
  - `instrument` is one of the built-ins: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`.
  - `config` is checked by the instrument's `checkConfig`. A config field the instrument lists as a bundled file, such as a `bunTestFile` test, must exist next to the measurement.
  - `metrics` is an object by metric name. Each metric has a `stat` (`rate`, `count`, `mean`, `median`, `min`, `max` or `sum`), an optional `better` (`higher` or `lower`), and an optional `score` function.
- `score` turns the instrument's value into a boolean or a number. If it is left out, the instrument's default score is used. `shell` scores whether the exit code is 0. An instrument with no default score needs a `score`. `rate` and `count` combine booleans. The other stats combine numbers. Both the types and the loader check this.
- `resolveTestCase` loads them with `loadMeasurements`. Every problem is collected and thrown together as one `ConfigError`.
- Each measurement gets a `contentHash`. It covers the instrument, the instrument's value version, the config, and the hash of each bundled file. It does not cover the name or the metrics.

### Where they run

- Measuring happens in `runPermutation`, after the commit, and only if the agent run `completed` and the task has measurements. It runs at the same time as the upload.
- The instrument's logic runs on the host, in the Thunderjar process. What it asks of its `MeasurementContext` is what runs in a container. The calls are `exec`, `readFile`, `writeFile` and `glob`. `skillsInvoked` and `toolCalls` also run in the container, using the harness's collectors.
- The container is a new one started from the postrun image, named `<container>-measure-<n>`.
  - It runs through `openShellSession`, which is one `docker run --interactive` with a shell inside. Each context call is one command in that shell, not a new `docker exec`. This matters on a remote runtime.
  - Its working directory is the one the agent worked in.
  - The run's variables are passed in by name, since the postrun image has them blank. Secrets are safe here, because the container is removed afterwards and never committed.
  - Nothing it writes reaches the postrun image.
- The measurements of one run share one container.
  - They run one after another in declared order, so what one writes, the next sees.
  - Instruments with `usesContainer: false` read only the recorded reply and result file. They get a context with no container, and asking it for files throws.
  - These run at the same time as the container ones.
- If an instrument throws, its measure is `erroredWhileMeasuring`, and the others are still taken. If a container can't be opened or closed, measuring the run fails and no measures are saved.
- A force quit removes the measurement containers, and the run's measures are not saved.

### What is stored

The result is `result: Record<name, RecordedMeasure>` on the container run record. Each measure has the instrument, the `contentHash`, `measuredAt`, and an `outcome`:

| Outcome | Meaning |
| --- | --- |
| `measured` | `data` holds the instrument's value, such as `{ exitCode, stdout, stdoutTruncated }` for `shell` (stdout is cut at 64 KiB). |
| `skipped` | There was nothing to measure, with an optional reason. |
| `erroredWhileMeasuring` | The instrument failed. Its error message is stored. |

The record is written again with `result` filled in. `run` prints each measure under its run as `name: value`. This is the raw value, not a score.

### How the stored values become numbers

`summariseExecution` calls `aggregatePermutation` for each permutation. It runs when `show` or `view` read the results, and `saveSummary` also stores a copy after each recorded run.

1. **Pick the values.** For each measurement the task declares today, each iteration's stored measure is checked. It is left out, with a reason, if it was never measured, `skipped`, `erroredWhileMeasuring`, or `stale`. A measure is stale when its `contentHash` differs from the one computed now. Measures the task no longer declares are ignored.
2. **Score.** `scoreOf` applies each metric's `score` or the default to the stored value.
   - `undefined` means not applicable, and that iteration is left out of that metric.
   - A throw, or a result that is not a finite number or not the kind its `stat` combines, is a failed score. It is left out and counted with its reason.
3. **Combine.** The remaining scores are combined by the metric's `stat`. Booleans count as 1 and 0, so `rate` is the mean and `count` is the sum. The value is `undefined` if no scores remain.
4. **Report.** Each metric has its `value`, how many iterations were applicable, not applicable and failed, and the `better` direction. Each measurement has how many iterations were measured. Every left-out iteration is listed with why, by run name.

Nothing is filled in with zero. A run that couldn't be measured is left out of the rate and not counted as a failure. The counts show how many iterations each number is based on.

Because scoring happens on read, you can change a `score` or a `stat` and see new numbers without re-running. Changing the instrument, its config or a bundled file changes `contentHash` and makes older measures stale. `remeasure` can take them again from the postrun image, if it hasn't been purged.

### Source files

- `src/api/declarations.ts`: `declareMeasurement`.
- `src/config/measurements.ts`: `checkMeasurements`, `loadMeasurements`, `contentHash`.
- `src/instruments/instrument.ts` and `src/instruments/instruments.ts`: the instrument contract and the built-in list.
- `src/instruments/shell/shell.ts`: the `shell` instrument. Other instruments are in their own folders under `src/instruments/`.
- `src/execution/measure.ts` and `src/execution/measurementContext.ts`: running a run's measurements.
- `src/docker/shellSession.ts`: `openShellSession`.
- `src/execution/scoreOf.ts` and `src/execution/aggregate.ts`: scoring and combining.
- `src/execution/executionSummary.ts`: `summariseExecution`.
- `src/execution/saveSummary.ts`: stores the summary.
- `src/execution/remeasure.ts` and `src/cli/commands/show/show.ts`: `remeasure` and `show`.

### Not checked

I read the code but did not run it. I read `shell` closely and skipped the other instruments' `evaluate` logic. I did not read `remeasure`, how `show` and `view` lay out the summary, or `shellSession`'s script beyond how it starts the container.
