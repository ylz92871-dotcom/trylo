"""Per-client loopback relay. Forward only between the owned MCP and app PIDs."""
from contextlib import suppress
from dataclasses import dataclass, field
import select
import socket
from socketserver import BaseRequestHandler, ThreadingTCPServer
import threading
from typing import Callable

import psutil
import pywintypes
import win32job

@dataclass(frozen=True)
class BridgeEndpoint:
    pid: int
    port: int
    authenticate: Callable[[socket.socket], bool] | None = field(default=None, repr=False)


def current_job_members():
    # The worker is assigned to the workspace Job before it starts. A null
    # handle queries its innermost Job without extending the Job's lifetime.
    return set(win32job.QueryInformationJobObject(None, win32job.JobObjectBasicProcessIdList))


def connections(pid, descendants, job_pids):
    if pid not in job_pids:
        return
    try:
        process = psutil.Process(pid)
        processes = [process, *(process.children(recursive=True) if descendants else [])]
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        return
    for process in processes:
        if process.pid not in job_pids:
            continue
        try:
            yield from process.net_connections(kind="tcp4")
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue  # A connection with unverified ownership cannot be relayed.


def owns_peer(peer, pid, job_pids, descendants=True):
    local, remote = peer.getsockname(), peer.getpeername()
    return any(row.laddr == remote and row.raddr == local and row.status == psutil.CONN_ESTABLISHED
               for row in connections(pid, descendants, job_pids))


class RelayRequest(BaseRequestHandler):
    def handle(self):
        relay = self.server
        try:
            if not relay.client or not owns_peer(self.request, relay.client.pid, relay.job_members()):
                return
            application = relay.application()
            if application is None:
                return
            if application.pid not in relay.job_members():
                return
            with socket.create_connection(("127.0.0.1", application.port), timeout=2) as backend:
                descendants = not relay.direct_owner and application.authenticate is None
                if not owns_peer(backend, application.pid, relay.job_members(), descendants):
                    return
                if application.authenticate is not None and not application.authenticate(backend):
                    return
                backend.settimeout(None)
                relay.forward(self.request, backend)
        except (OSError, pywintypes.error):
            # The pinned MCP receives its normal I/O error. Never retry a relay
            # that may already have sent a mutating request.
            return


class OwnedRelay(ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, application, direct_owner=False, *, job_members=current_job_members):
        super().__init__(("127.0.0.1", 0), RelayRequest)
        self.application = application
        self.direct_owner = direct_owner
        self.job_members = job_members
        self.client = None
        self.closed = threading.Event()
        self.lock = threading.Lock()
        self.sockets = set()

    @property
    def port(self):
        return self.server_address[1]

    def start(self, client):
        self.client = client
        threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()

    def forward(self, source, backend):
        peers = {source: backend, backend: source}
        with self.lock:
            if self.closed.is_set():
                return
            self.sockets.update(peers)
        try:
            reading = set(peers)
            while reading and not self.closed.is_set():
                ready, _, _ = select.select(list(reading), [], [])
                for connection in ready:
                    data = connection.recv(65536)
                    if data:
                        peers[connection].sendall(data)
                    else:
                        reading.remove(connection)
                        with suppress(OSError):
                            peers[connection].shutdown(socket.SHUT_WR)
        finally:
            with self.lock:
                self.sockets.difference_update(peers)

    def close(self):
        with self.lock:
            if self.closed.is_set():
                return
            self.closed.set()
            for connection in self.sockets:
                with suppress(OSError):
                    connection.shutdown(socket.SHUT_RDWR)
        if self.client is not None:
            self.shutdown()
        self.server_close()


def listening_endpoint(pid, start, end, direct_owner=False):
    ports = {row.laddr.port for row in connections(pid, not direct_owner, current_job_members())
             if row.status == psutil.CONN_LISTEN and row.laddr.ip == "127.0.0.1" and start <= row.laddr.port <= end}
    if len(ports) != 1:
        return None
    return BridgeEndpoint(pid, ports.pop())
