import json
import os
import signal
import socket
import sys

path, desktop_uid = sys.argv[1:]
desktop_uid = int(desktop_uid)
signal.alarm(20)


def await_desktop():
    return bool(sys.stdin.buffer.read(1))


def send_status(phase, **fields):
    print(json.dumps({"phase": phase, **fields}), flush=True)


def queue_is_empty(listener):
    listener.setblocking(False)
    try:
        connection, _ = listener.accept()
    except BlockingIOError:
        return True
    with connection:
        return False


with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
    os.umask(0o177)
    listener.bind(path)
    listener.listen()
    send_status("ready", listener_uid=os.geteuid(), owner_uid=os.stat(path).st_uid)
    if not await_desktop():
        sys.exit(0)
    owner_refused_before_connect = queue_is_empty(listener)
    os.chown(path, desktop_uid, -1)
    send_status(
        "owner_changed",
        owner_uid=os.stat(path).st_uid,
        owner_refused_before_connect=owner_refused_before_connect,
    )
    if not await_desktop():
        sys.exit(0)
    listener.settimeout(3)
    connection, _ = listener.accept()
    with connection:
        connection.settimeout(3)
        eof = connection.recv(1) == b""
    send_status("observed", eof=eof, queue_empty=queue_is_empty(listener))
