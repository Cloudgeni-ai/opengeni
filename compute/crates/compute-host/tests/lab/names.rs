//! Name lookups in a running sandbox while its host's agent, which answers
//! them, is away.

use rustix::process::{Pid, Signal, kill_process};

use super::*;

/// How long the agent stays away: about what an upgrade takes.
const AWAY: Duration = Duration::from_millis(1500);

/// Looks the name up every 200 ms, with the guest's own resolver (UDP) and
/// over TCP, until told to stop, and prints `kind milliseconds outcome` for
/// each. A TCP lookup whose connection ends under it connects once more, as
/// the C library's does. It also holds one connection to the name server
/// open, `open`, which must end when the agent does.
const LOOK_UP: &str = r#"
import os, socket, struct, sys, threading, time
name = sys.argv[1]
done = []
def libc():
    return socket.gethostbyname(name)
def tcp(again=True):
    q = struct.pack(">HHHHHH", 0x1234, 0x0100, 1, 0, 0, 0)
    for label in name.split("."):
        q += bytes([len(label)]) + label.encode()
    q += b"\0" + struct.pack(">HH", 1, 1)
    t = socket.create_connection(("169.254.0.22", 53), 30)
    data = b""
    try:
        t.sendall(struct.pack(">H", len(q)) + q)
        while len(data) < 2 or len(data) < 2 + struct.unpack(">H", data[:2])[0]:
            chunk = t.recv(4096)
            if not chunk:
                raise ConnectionResetError("closed")
            data += chunk
    except ConnectionError:
        if again:
            return tcp(False)
        raise
    return socket.inet_ntoa(data[-4:])
kept = socket.create_connection(("169.254.0.22", 53), 30)
def still_open():
    try:
        kept.recv(1)
        for _ in range(10):
            kept.sendall(b"x")
            time.sleep(0.1)
    except ConnectionError:
        return "ended"
    return "hangs"
def one(kind, ask):
    began = time.monotonic()
    try:
        found = ask()
    except OSError as error:
        found = "failed:" + repr(error).replace(" ", "_")
    done.append("%s %d %s" % (kind, (time.monotonic() - began) * 1000, found))
asked = [threading.Thread(target=one, args=("open", still_open))]
asked[0].start()
open("/dev/shm/names.started", "w").close()
while not os.path.exists("/dev/shm/names.stop"):
    for lookup in (("libc", libc), ("tcp", tcp)):
        asked.append(threading.Thread(target=one, args=lookup))
        asked[-1].start()
    time.sleep(0.2)
for thread in asked:
    thread.join()
print("\n".join(done), flush=True)
"#;

/// A lookup a sandbox makes while its host's agent is away is answered by
/// the next agent rather than failed at once, whether the agent was asked
/// to stop, as an upgrade does, or was killed. The agent's name server is
/// the guest's only one, and a resolver takes a refusal as its answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lookups_made_while_the_agent_restarts_are_answered() {
    let Some(lab) = lab() else { return };
    let _public_names = PublicNames::start();
    let host = Host::new(
        &lab,
        "names-restart",
        &["--network", "--dns", PUBLIC_NAME_SERVER],
    );
    let mut agent = host.start().await;
    agent.create(id(0), NEVER).await;
    let public = std::net::Ipv4Addr::from(PUBLIC_ADDRESS).to_string();
    let mut slowest_ms = BTreeMap::new();
    for (how, signal) in [("stopped", Signal::TERM), ("killed", Signal::KILL)] {
        exec(
            &agent.client,
            id(0),
            &format!(
                "cd /dev/shm; rm -f names.*
setsid python3 -c '{LOOK_UP}' {PUBLIC_NAME} >names.out 2>&1 </dev/null &
echo $! >names.pid
until [ -e names.started ]; do sleep 0.05; done; sleep 1"
            ),
        )
        .await;
        end(agent, signal);
        sleep(AWAY).await;
        agent = host.start().await;
        let (output, _) = exec(
            &agent.client,
            id(0),
            "cd /dev/shm; sleep 1; touch names.stop
while kill -0 $(cat names.pid) 2>/dev/null; do sleep 0.1; done; cat names.out",
        )
        .await;
        let mut slowest: BTreeMap<&str, u64> = BTreeMap::new();
        for line in output.lines() {
            let fields: Vec<&str> = line.split_whitespace().collect();
            let [kind, ms, found] = fields[..] else {
                panic!("{how}: {output}");
            };
            let expected = if kind == "open" { "ended" } else { &public };
            assert_eq!(found, expected, "the agent was {how}: {line}\n{output}");
            let ms: u64 = ms.parse().unwrap();
            let slowest = slowest.entry(kind).or_default();
            *slowest = ms.max(*slowest);
        }
        // Some of each were asked while no agent was there to answer.
        for kind in ["libc", "tcp"] {
            assert!(
                slowest.get(kind).is_some_and(|ms| *ms >= 500),
                "{how}: no {kind} lookup met the restart: {output}"
            );
            slowest_ms.insert(format!("{how}_{kind}"), slowest[kind]);
        }
    }
    save_results("names-restart", &serde_json::json!(slowest_ms));
    agent.remove_all().await;
    agent.kill();
    host.finish("names-restart");
}

/// Ends `agent` with `signal` and waits until it is gone.
fn end(mut agent: Agent, signal: Signal) {
    kill_process(Pid::from_child(&agent.child), signal).unwrap();
    agent.child.wait().unwrap();
}
