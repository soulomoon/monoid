# host_runtime

## Windows

On Windows (each package's `[link.windows]` and its native files' `_WIN32` halves, linking Windows' system libraries
alone) every descriptor the runtime polls or closes is a Winsock SOCKET (pion_rt.c: WSAPoll, closesocket), never a CRT
descriptor or a HANDLE. What Unix waits on as a descriptor (a process's exit, a directory's changes, console events,
the run directory's lock, held by a file of its own, `host.lock`) is one end of `host_socketpair` (a loopback TCP pair
whose accepted end is checked to be the one dialed), its other end kept by a thread that writes a byte when that
happens and lets go of what it holds once the poller's end is closed; the launcher's control pipe (`--launcher-pipe`,
host_main `host_launcher_pipe`) is carried both ways to such a pair the same way. Every runtime socket is inheritable
there and std/proc starts children inheriting, so each one the station keeps is kept from children; what may be
made while another thread starts a child (`host_socketpair`, so the wakes: `host_wake_open`) is made uninheritable
as it is made (WSA_FLAG_NO_HANDLE_INHERIT, AcceptEx into such a socket), never cleared after. A
command (`sh -c`) runs under Git's sh, found as Node's `posixShell` finds it (`posix_shell`). The shell adopts no listening descriptor there
(host_native `sock_listen_local`); an SSH grant's agent is a named pipe carried to an AF_UNIX listener in its private
directory (host_vault `run_socket.c`). Private files, directories, pipes and sockets take
`host_owner_only_security`'s DACL in place of 0600 and 0700. A child's tree ended from a thread other than its owner's (proc::Child is not
Send) is a `ChildTree`: std/proc's handle of it, whose Job Object the child was put in before it ran (its process group on
Unix), since a kill by the exited child's id reaches nothing of what it left running.
