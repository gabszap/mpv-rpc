import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";

let input: PassThrough;

vi.mock("node:readline", async (importOriginal) => {
    const readline = await importOriginal<typeof import("node:readline")>();
    return {
        ...readline,
        createInterface: () => {
            input = new PassThrough();
            return readline.createInterface({ input, output: new PassThrough() });
        },
    };
});

import { ConsoleRepl } from "../src/console/repl";

it.each(["exit", "quit"])("closes cleanly and emits one shutdown for %s", (command) => {
    const repl = new ConsoleRepl();
    const onExit = vi.fn();
    repl.on("exit", onExit);

    expect(() => input.end(`${command}\nstatus\n`)).not.toThrow();
    expect(onExit).toHaveBeenCalledTimes(1);
});

it("passes the opening and choice from a resume command", () => {
    const repl = new ConsoleRepl();
    const onChoice = vi.fn();
    repl.on("resumeChoice", onChoice);
    input.end("resume 17 local\n");
    expect(onChoice).toHaveBeenCalledWith(17, "local");
});
