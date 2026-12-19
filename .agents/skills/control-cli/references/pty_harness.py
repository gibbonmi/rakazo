"""Drive one interactive command through a pseudo-terminal and report what happened.

Copy this file into a private temporary directory, then run

    python3 pty_harness.py --steps steps.json [--timeout 30] [--size 80x24] -- <command> [args...]

steps.json is a list of steps, each run only after the previous one succeeded:

    {"expect": "Name: "}          wait until this text appears after the last match
    {"expect_re": "v[0-9]+"}      the same with a regular expression
    {"send": "Ada\\n"}            write text to the terminal within the step timeout
    {"key": "ctrl-c"}             send enter, tab, escape, up, down, left, right or ctrl-<letter>
    {"resize": "100x30"}          resize the terminal and notify the program
    {"exit": 0}                   wait for the program to exit with this status

A step may set its own "timeout" in seconds. The report is one JSON object on stdout with the
status (passed, timeout, eof, exited, missing or error), the failing step, the exit status or
signal, the elapsed time and the transcript. The harness exits 0 only when every step passed.
"""

import argparse
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import sys
import termios
import time

KEYS = {
    "enter": b"\r",
    "tab": b"\t",
    "escape": b"\x1b",
    "up": b"\x1b[A",
    "down": b"\x1b[B",
    "right": b"\x1b[C",
    "left": b"\x1b[D",
}


def key_bytes(name):
    if name in KEYS:
        return KEYS[name]
    if name.startswith("ctrl-") and len(name) == 6 and name[5].isalpha():
        return bytes([ord(name[5].lower()) - ord("a") + 1])
    raise ValueError(f"unknown key {name!r}")


def parse_size(text):
    cols, rows = (int(part) for part in text.lower().split("x"))
    return cols, rows


def set_size(fd, size):
    cols, rows = size
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


class Session:
    def __init__(self, command, size):
        self.buffer = b""
        self.matched = 0
        self.exit_code = None
        self.signal = None
        self.eof = False
        pid, fd = pty.fork()
        if pid == 0:
            try:
                os.execvp(command[0], command)
            except OSError as error:
                os.write(2, f"{command[0]}: {error.strerror}\n".encode())
            os._exit(127)
        self.pid, self.fd = pid, fd
        # Every read and write waits in select, so a program that stops reading cannot hold a step past its deadline.
        os.set_blocking(fd, False)
        set_size(fd, size)

    def reap(self):
        if self.finished():
            return True
        try:
            pid, status = os.waitpid(self.pid, os.WNOHANG)
        except ChildProcessError:
            return True
        if pid == 0:
            return False
        if os.WIFEXITED(status):
            self.exit_code = os.WEXITSTATUS(status)
        elif os.WIFSIGNALED(status):
            self.signal = os.WTERMSIG(status)
        return True

    def read(self, deadline):
        """Read what is available until the deadline. Returns False once output has ended."""
        remaining = max(0.0, deadline - time.monotonic())
        ready, _, _ = select.select([self.fd], [], [], min(remaining, 0.1))
        if not ready:
            return True
        try:
            chunk = os.read(self.fd, 4096)
        except BlockingIOError:
            return True
        except OSError:
            chunk = b""
        if not chunk:
            self.eof = True
            return False
        self.buffer += chunk
        return True

    def write(self, data, deadline):
        """Send data, keeping output flowing meanwhile. Returns False if the deadline passes first."""
        pending = memoryview(data)
        while pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            readable, writable, _ = select.select([self.fd], [self.fd], [], min(remaining, 0.1))
            if readable and not self.read(deadline):
                raise OSError("the program closed its terminal")
            if writable:
                try:
                    pending = pending[os.write(self.fd, pending[:4096]) :]
                except BlockingIOError:
                    pass
        return True

    def wait_for(self, pattern, deadline):
        while True:
            match = pattern.search(self.buffer, self.matched)
            if match:
                self.matched = match.end()
                return "matched"
            if self.eof:
                while not self.reap() and time.monotonic() < deadline:
                    time.sleep(0.02)
                return "exited" if self.finished() else "eof"
            if time.monotonic() >= deadline:
                return "timeout"
            self.read(deadline)

    def finished(self):
        return self.exit_code is not None or self.signal is not None

    def wait_exit(self, deadline):
        while time.monotonic() < deadline:
            if self.reap():
                # Keep what the program wrote just before it exited.
                drain = min(deadline, time.monotonic() + 1.0)
                while not self.eof and time.monotonic() < drain and self.read(drain):
                    pass
                return True
            if self.eof:
                time.sleep(0.02)
            else:
                self.read(deadline)
        return self.reap()

    def close(self):
        """Stop the program if it is still running, then reap it and close the terminal."""
        if not self.reap():
            for sig, grace in ((signal.SIGHUP, 1.0), (signal.SIGTERM, 1.0), (signal.SIGKILL, 5.0)):
                try:
                    os.killpg(self.pid, sig)
                except ProcessLookupError:
                    break
                end = time.monotonic() + grace
                while time.monotonic() < end and not self.reap():
                    time.sleep(0.02)
                if self.reap():
                    break
        try:
            os.close(self.fd)
        except OSError:
            pass


def run(command, steps, timeout, size):
    started = time.monotonic()
    report = {"command": command, "status": "passed", "step": None}
    if shutil.which(command[0]) is None:
        report.update(status="missing", error=f"command not found or not executable: {command[0]}")
        return report
    session = Session(command, size)
    try:
        for index, step in enumerate(steps):
            report["step"] = index
            deadline = time.monotonic() + float(step.get("timeout", timeout))
            if "expect" in step or "expect_re" in step:
                text = step.get("expect_re") or re.escape(step["expect"])
                outcome = session.wait_for(re.compile(text.encode()), deadline)
                if outcome != "matched":
                    report["status"] = outcome
                    break
            elif "send" in step or "key" in step:
                data = step["send"].encode() if "send" in step else key_bytes(step["key"])
                try:
                    sent = session.write(data, deadline)
                except OSError:
                    report["status"] = "eof"
                    break
                if not sent:
                    report["status"] = "timeout"
                    break
            elif "resize" in step:
                size = parse_size(step["resize"])
                set_size(session.fd, size)
                os.killpg(session.pid, signal.SIGWINCH)
            elif "exit" in step:
                if not session.wait_exit(deadline):
                    report["status"] = "timeout"
                    break
                if session.exit_code != step["exit"]:
                    report["status"] = "exited"
                    break
            else:
                raise ValueError(f"unknown step {step!r}")
        else:
            report["step"] = None
    except (OSError, ValueError, re.error) as error:
        report.update(status="error", error=str(error))
    finally:
        session.close()
    report.update(
        exit_code=session.exit_code,
        signal=session.signal,
        elapsed=round(time.monotonic() - started, 3),
        transcript=session.buffer.decode("utf-8", errors="replace"),
    )
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--steps", required=True, help="JSON file with the steps to run")
    parser.add_argument("--timeout", type=float, default=30.0, help="seconds allowed per step")
    parser.add_argument("--size", type=parse_size, default=(80, 24), help="columns x rows")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        parser.error("give the command after --")
    with open(args.steps, encoding="utf-8") as handle:
        steps = json.load(handle)
    report = run(command, steps, args.timeout, args.size)
    json.dump(report, sys.stdout, indent=2)
    sys.stdout.write("\n")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
