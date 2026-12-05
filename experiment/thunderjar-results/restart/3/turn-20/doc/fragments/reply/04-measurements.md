## Measurements: declared, executed, scored

A measurement scores one container run. It is declared once per task, taken right after the run is committed, stored raw on the run's record, and turned into numbers only when results are read.

### How they're declared

Each file in `.thunderjar/parameters/tasks/<task>/measurements/` is one measurement, named by the file (`isPrimeTsExists.ts` is `isPrimeTsExists`). `checkMeasurements` (`src/config/measurements.ts`) loads them, sorted by name.

- A file name with a further dot, such as `isPrime.test.ts`, is a file that comes with a measurement. It is not loaded as one.
- A declaration has an **instrument**, its **config**, and its **metrics**, by name.
- The built-in instruments are `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged` and `jsAst`.
- Each instrument checks its own config. Config fields that name bundled files, such as a `bunTestFile` test, must exist beside the measurement. They are turned into absolute host paths.
- A metric is `{ stat, score?, better? }`:
  - `stat` is one of `rate`, `count`, `mean`, `median`, `min`, `max`, `sum`. `rate` and `count` combine booleans. The rest combine numbers.
  - `score` turns the instrument's value into a number or boolean. It may be left out only if the instrument has a **default score** of the kind `stat` combines.
  - `better` is `higher` or `lower`.
- Every problem is collected and reported together. A measurement with a problem is left out, and the load throws a config error.
- Each measurement gets a **content hash**: the instrument, its version, its config, and the hash of its bundled files. The name and the metrics are left out of it.

| Instrument | Default score |
| --- | --- |
| `fileCreated`, `replyMatches` | the value (boolean) |
| `grep` | the value (number) |
| `shell` | exit code is 0 (boolean) |
| `bunTestFile` | passed ÷ total, or not applicable if there are no tests |
| `commits` | number of commits |
| `skillInvoked`, `toolCalled`, `fileRead`, `filesChanged`, `jsAst` | none, so every metric needs its own `score` |

### Where they execute

The instrument's logic always runs **on the host**, inside Thunderjar. Only what it asks of its `MeasurementContext` (`exec`, `readFile`, `writeFile`, `glob`) happens in a container.

1. `runPermutation` measures only `completed` runs, and only if the task has measurements. Crashed and timed-out runs are committed and recorded but not measured. It starts measuring at the same moment as the upload, because both only read the postrun image.
2. `measureContainerRun` (`src/execution/measure.ts`) splits the measurements into two groups:
   - **In-container** (the default): they share **one** measurement container, started from the postrun image. It is opened for the first and closed after the last. They run one after another, in declared order, so what one writes the next sees. A container costs far more than a command, especially on a remote runtime.
   - **Record-only** (`usesContainer: false`, today just `replyMatches`): each gets a context over what was recorded (the harness result and the replies). It starts no container, and asking it for a file is an error. These run alongside the container group.
3. The measurement container is a throwaway:
   - Each call is one command in a shell session, so a remote runtime pays one round trip.
   - Paths and commands start in the postrun image's working directory, where the agent worked.
   - It is named `<container>-measure-<n>`, removed when done, and never committed. Nothing it writes reaches the postrun image.
   - The postrun image has the run's secret variables blank, so they are passed in again by name. This is safe because the container is never committed.
4. The harness's `collectSkillsInvoked` and `collectToolCalls` feed `ctx.skillsInvoked()` and `ctx.toolCalls()`. They run in the same container. If the harness has none, or one throws or returns the wrong shape, the result is `unavailable` with a reason. It is not an error.

### What is stored: a measure, not a number

Each instrument returns one of three outcomes. It is stored as the **measure**, with the instrument, the content hash and the time taken.

| Outcome | Meaning |
| --- | --- |
| `measured` | `data` holds the instrument's raw value, for example `{passed: 4, failed: 1}` or an exit code and stdout |
| `skipped` | nothing to measure, with an optional reason |
| `erroredWhileMeasuring` | the instrument threw. Only its message is kept, and the other measurements still run |

The measures go onto the same container-run record, under `result`, keyed by measurement name. This is the second write of that record. `run` prints them under the run as `<name>: <value>`. If a container can't be opened, the whole run's measuring fails and no measures are saved. If the run is force-quit while measuring, they are discarded.

No score is stored, so a metric can change later without touching the data.

### How measures become numbers

Scoring happens when results are read, not when they are taken. `summariseExecution` (`src/execution/executionSummary.ts`) calls `aggregatePermutation` (`aggregate.ts`) for each permutation. `show` and `view` both read that one summary, so they agree.

For each measurement and each metric, taking the permutation's iterations:

1. **Drop iterations with no value.** The reason is recorded, not zero-filled:
   - `notMeasured`: the run has no measure of that name.
   - `skipped` or `erroredWhileMeasuring`: as stored.
   - `stale`: the stored content hash differs from the measurement as it is declared today.
2. **Score each remaining value** with `scoreOf` (`scoreOf.ts`): the metric's own `score`, or else the instrument's default.
   - `undefined` means not applicable. The iteration is left out of that metric only.
   - A throw, a non-finite number, or a type that doesn't match what `stat` combines is `scoreFailed`. The iteration is left out of that metric, with the reason.
3. **Combine** the scores with the `stat`. Booleans count as 1 and 0, so `rate` is the mean and `count` is the sum. With no scores the value is undefined.

Each metric keeps `applicable`, `notApplicable` and the list of failures, and each permutation keeps a `leftOut` list. So a rate of 0.5 can be told apart from 1 pass in 2 runs while 3 were left out.

Because scoring uses the declarations **as they are today**, you can edit a metric's `score`, `stat` or `better` and re-read old runs, with no re-measuring. A recorded measure whose measurement was deleted is ignored. Changing the instrument, its config or its bundled files changes the content hash, so old measures show as `stale`.

### Taking them again

`thunderjar remeasure` (`src/execution/remeasure.ts`) retakes a past run's measurements with the same `measureContainerRun`. It starts a new container from the stored postrun image, pulling it from the image store if it isn't local, and feeds it the recorded reply and result. The agent is not run again. The old measures move to `earlierResults` on the record. A run can't be remeasured if it never started, was abandoned, or its postrun image was purged.

**Source files:** `src/config/measurements.ts`, `src/instruments/instruments.ts`, `src/instruments/instrument.ts` (and one folder per instrument under `src/instruments/`), `src/execution/measure.ts`, `src/execution/measurementContext.ts`, `src/execution/aggregate.ts`, `src/execution/scoreOf.ts`, `src/execution/executionSummary.ts`, `src/execution/remeasure.ts`, `src/cli/commands/remeasure/remeasure.ts`, `src/api/declarations.ts`.
