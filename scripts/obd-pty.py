#!/usr/bin/env python3
"""Expose the OBD shim's TCP port as a pseudo-terminal, for tools that open a
serial DEVICE PATH and not a URL (elm_probe.py calls serial.Serial(port),
which does not understand socket://).

    python3 scripts/obd-pty.py [--tcp 127.0.0.1:35000] [--link /tmp/obdlink]
    .venv/bin/python tools/elm_probe.py /tmp/obdlink

Stdlib only (the same as `socat pty,link=/tmp/obdlink,raw,echo=0
tcp:127.0.0.1:35000`, for a box without socat). Bytes are relayed verbatim
both ways; the allowlist lives on the server and the phone, not here. Exits
when either side closes. Prints "obd-pty: <link>" once the link exists.
"""
import argparse, os, select, socket, sys, termios, tty


def main():
    a = argparse.ArgumentParser()
    a.add_argument("--tcp", default="127.0.0.1:35000")
    a.add_argument("--link", default="/tmp/obdlink")
    o = a.parse_args()
    host, port = o.tcp.rsplit(":", 1)
    sock = socket.create_connection((host, int(port)))
    master, slave = os.openpty()
    tty.setraw(slave)  # raw: no echo, no CR/LF translation, like a real serial port
    attrs = termios.tcgetattr(slave)
    attrs[3] &= ~termios.ECHO
    termios.tcsetattr(slave, termios.TCSANOW, attrs)
    name = os.ttyname(slave)
    try:
        if os.path.islink(o.link):
            os.unlink(o.link)
        os.symlink(name, o.link)
    except OSError as e:
        print("obd-pty: cannot create %s: %s" % (o.link, e), file=sys.stderr)
        return 1
    print("obd-pty: %s -> %s" % (o.link, name), flush=True)
    try:
        while True:
            r, _, _ = select.select([master, sock], [], [])
            if master in r:
                try:
                    d = os.read(master, 4096)
                except OSError:
                    d = b""
                if d:
                    sock.sendall(d)
            if sock in r:
                d = sock.recv(4096)
                if not d:
                    break
                os.write(master, d)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            if os.path.islink(o.link) and os.readlink(o.link) == name:
                os.unlink(o.link)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
