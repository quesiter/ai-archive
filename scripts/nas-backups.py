"""Move verified PostgreSQL dumps from the cloud outbox to the private NAS."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


PERIODS = {"daily": 7, "weekly": 4, "monthly": 12, "pre-upgrade": None}
DUMP = re.compile(r"chatarchive_\d{4}-\d{2}-\d{2}_\d{6}\.dump")
DAILY_DUMP = re.compile(r"chatarchive_\d{4}-\d{2}-\d{2}_\d{6}(?:-facts)?\.dump")
RELEASE_DUMP = re.compile(r"\d{8}-[a-zA-Z0-9_-]{1,80}\.dump")


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def valid_name(period, filename):
    return DUMP.fullmatch(filename) or (period == "daily" and DAILY_DUMP.fullmatch(filename)) or (
        period == "pre-upgrade" and RELEASE_DUMP.fullmatch(filename))


def dump_path(root, name):
    parts = name.split("/")
    if len(parts) != 2 or parts[0] not in PERIODS or not valid_name(*parts):
        raise ValueError("Invalid backup name")
    path = root.joinpath(*parts)
    if path.parent.is_symlink() or path.is_symlink():
        raise ValueError("Invalid backup path")
    return path


def serve(root, command):
    if command == "list":
        entries = []
        for period in PERIODS:
            for candidate in sorted((root / period).glob("*.dump")):
                name = period + "/" + candidate.name
                path = dump_path(root, name)
                entries.append([name, path.stat().st_size, digest(path)])
        print(json.dumps(entries))
        return
    args = command.split()
    if len(args) == 2 and args[0] == "get":
        with dump_path(root, args[1]).open("rb") as stream:
            shutil.copyfileobj(stream, sys.stdout.buffer, 1024 * 1024)
        return
    if len(args) == 3 and args[0] == "ack" and re.fullmatch("[0-9a-f]{64}", args[2]):
        path = dump_path(root, args[1])
        if digest(path) != args[2]:
            raise ValueError("Source changed before acknowledgement")
        path.unlink()
        return
    raise ValueError("Unknown backup command")


def record_checksum(path, expected):
    # Acknowledge the cloud copy only after the dump name and the checksum
    # have reached stable storage. A retry can safely complete either step.
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".checksum-", delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write((expected + "  " + path.name + "\n").encode("ascii"))
            output.flush()
            os.fsync(output.fileno())
        except BaseException:
            temporary.unlink()
            raise
    try:
        temporary.replace(path.with_suffix(".dump.sha256"))
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if temporary.exists():
            temporary.unlink()


def pull(root, ssh_host):
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"]
    if os.environ.get("BACKUP_SSH_CONFIG"):
        ssh.extend(["-F", os.environ["BACKUP_SSH_CONFIG"]])
    ssh.append(ssh_host)
    entries = json.loads(subprocess.check_output(ssh + ["list"]))
    for name, size, expected in entries:
        path = dump_path(root, name)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not path.exists() and DUMP.fullmatch(path.name):
            # Daily, weekly and monthly retention can reference the same dump.
            for other in PERIODS:
                peer = dump_path(root, other + "/" + path.name)
                if peer.is_file() and peer.stat().st_size == size and digest(peer) == expected:
                    try:
                        os.link(peer, path)
                    except OSError:
                        continue  # A separate volume can require a separate copy.
                    break
        if not path.exists():
            with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".incoming-", delete=False) as output:
                temporary = Path(output.name)
            try:
                with temporary.open("wb") as output:
                    subprocess.run(ssh + ["get " + name], stdout=output, check=True)
                    output.flush()
                    os.fsync(output.fileno())
                if temporary.stat().st_size != size or digest(temporary) != expected:
                    raise ValueError("Incomplete transfer of " + name)
                temporary.replace(path)
            finally:
                if temporary.exists():
                    temporary.unlink()
        elif path.stat().st_size != size or digest(path) != expected:
            raise ValueError("Existing backup differs: " + name)
        record_checksum(path, expected)
        subprocess.run(ssh + ["ack " + name + " " + expected], check=True)
        print("Verified " + name, flush=True)
    # Expire only our own verified copies under this archive's dedicated root.
    for period, keep in PERIODS.items():
        if keep is None:
            continue
        dumps = sorted(p for p in (root / period).glob("*.dump")
                       if valid_name(period, p.name) and p.with_suffix(".dump.sha256").is_file())
        for path in dumps[:-keep]:
            path.unlink()
            path.with_suffix(".dump.sha256").unlink()


if __name__ == "__main__":
    os.umask(0o077)
    mode, directory, argument = sys.argv[1:]
    if mode == "serve":
        serve(Path(directory), argument)
    elif mode == "pull":
        pull(Path(directory), argument)
    else:
        raise SystemExit("Expected serve or pull")
