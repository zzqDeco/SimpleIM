#!/usr/bin/env bun
import {
  CliSecurityError,
  CliUsageError,
  extractCliErrorCode,
  formatHelpText,
  hasJsonFlag,
  parseCliArgs,
} from "./args.ts";
import {
  runLoginCommand,
  runLogoutCommand,
  runRegisterCommand,
  runWhoamiCommand,
  type CommandIo,
} from "./commands/auth.ts";
import { runJoinCommand } from "./commands/join.ts";
import { runSeedCommand } from "./commands/seed.ts";

export * from "./index.ts";

export const CLI_VERSION = "0.1.0";

export async function runCli(
  argv: readonly string[],
  io: CommandIo & { abortSignal?: AbortSignal } = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const jsonMode = hasJsonFlag(argv);

  try {
    const cmd = parseCliArgs(argv);

    switch (cmd.command) {
      case "help":
        if (cmd.json) {
          stdout.write(
            `${JSON.stringify({
              ok: true,
              topic: cmd.topic ?? null,
              text: formatHelpText(cmd.topic),
            })}\n`,
          );
        } else {
          stdout.write(`${formatHelpText(cmd.topic)}\n`);
        }
        return 0;
      case "version":
        if (cmd.json) {
          stdout.write(
            `${JSON.stringify({ ok: true, version: CLI_VERSION })}\n`,
          );
        } else {
          stdout.write(`simpleim ${CLI_VERSION}\n`);
        }
        return 0;
      case "register":
        await runRegisterCommand(cmd, io);
        return 0;
      case "login":
        await runLoginCommand(cmd, io);
        return 0;
      case "logout":
        await runLogoutCommand(cmd, io);
        return 0;
      case "whoami":
        await runWhoamiCommand(cmd, io);
        return 0;
      case "join":
        await runJoinCommand(cmd, io);
        return 0;
      case "seed":
        await runSeedCommand(cmd, io);
        return 0;
    }
  } catch (err) {
    const exitCode =
      err instanceof CliSecurityError || err instanceof CliUsageError ? 2 : 1;
    const message = err instanceof Error ? err.message : String(err);

    if (jsonMode) {
      const code = extractCliErrorCode(err, "cli_error");
      stdout.write(
        `${JSON.stringify({ ok: false, error: { code, message } })}\n`,
      );
      return exitCode;
    }

    if (err instanceof CliSecurityError) {
      stderr.write(`Security Error: ${message}\n`);
      return 2;
    }
    if (err instanceof CliUsageError) {
      stderr.write(`Usage Error: ${message}\n`);
      return 2;
    }
    stderr.write(`Error: ${message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exit(exitCode);
}
