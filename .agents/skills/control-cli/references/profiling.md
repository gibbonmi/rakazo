# Profiling a CLI

Run baseline and treatment with the same command, input, environment and machine. Repeat each enough times to see the spread, and report the spread with the result.

- Startup regression: time the command from launch to its first ready prompt or exit, for baseline and treatment alike.
- Slow operation: record a CPU profile while doing only that operation, then compare the top self-time functions. For Node or Bun use the runtime's inspector or `--cpu-prof`, bound to `127.0.0.1` only.
- Memory growth: force garbage collection if the runtime allows it, take a heap snapshot, repeat the operation several times, collect again and take another snapshot. Compare retained size, not totals.
- Hang: record the last screen, elapsed time, open handles and a stack or CPU sample before interrupting.

Use the project's own profiling scripts first. Keep profiles and snapshots in the private temporary directory, since they can contain user data, and delete them unless the user asked to keep them.
